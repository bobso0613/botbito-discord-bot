import { escapeMarkdown, type Client, type Guild } from "discord.js";
import { randomUUID } from "node:crypto";
import type { sheets_v4 } from "googleapis";
import { TIP_METADATA_KEY } from "../constants/tip.js";
import type { TipBalances, TipStatus } from "../types/tip.js";
import type {
  ExportHistory,
  SignupExportHistoryEntry,
  SignupExportPart,
} from "../types/signup-export.js";
import type {
  PayoutSheetFinalizationResult,
  PayoutSheetMember,
  PayoutSheetSnapshot,
  PayoutSheetEdit,
} from "../types/payout-sheet-export.js";
import {
  assertPayoutFinalizationShareColors,
  assertCompletedPayoutHeaders,
  assertPayoutReleaseChanges,
  assertPayoutTipRecipientRows,
  assertPayoutExportPending,
  assertPayoutFinalizationColumnRemoved,
  getPayoutFinalizationColumnName,
  hasPayoutExportMarker,
  hasPayoutReleaseTemporaryColumn,
  hasPayoutReleaseDeletionMarker,
  PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY,
  PAYOUT_RELEASE_DELETION_KEY,
  isPayoutSnapshotApplied,
  PayoutFinalizationAmountsNotReadyError,
  readPayoutFinalizationShareAmounts,
  readPayoutFinalizationTotals,
  readPayoutCombinedShareReadyAmounts,
  readPayoutReleaseCombinedBalances,
  readPayoutWorksheetClaimable,
  planPayoutSheetFinalization,
  planCompletedPayoutColumns,
  planPayoutShareRelease,
  planPayoutTip,
  planPayoutSheetExport,
  planPayoutColumnLink,
  payoutColumnLabel,
  requiresPayoutIdentityMigration,
} from "../utils/payout-sheet-export.js";
import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import {
  buildPayoutSheetFailureNotice,
  buildPayoutSheetStarterContent,
  buildPayoutSheetSuccessNotice,
} from "../templates/signup-export.template.js";
import {
  getExportDate,
  getExportInstanceTypes,
} from "../utils/signup-export.js";
import { getExportRosterUserIds } from "../utils/signup-export-roster.js";
import { logger } from "../utils/logger.js";
import {
  backfillPayoutIdentities,
  updatePayoutIdentities,
} from "./payout-identity.service.js";
import {
  readPayoutSpreadsheet,
  writePayoutSpreadsheet,
} from "./google-sheets.service.js";
import * as historyService from "./signup-export.service.js";
import type { PayoutDetails } from "../types/payout.js";
import {
  assertNativePayoutSummaries,
  hasNativePayoutSummaries,
  NATIVE_PAYOUT_READ_INTERVAL_MS,
  withNativePayoutSummaries,
} from "../utils/payout-native-summaries.js";

const spreadsheetQueues = new Map<string, Promise<void>>();
interface UncertainWrite {
  threadId: string;
  snapshot: PayoutSheetSnapshot;
  operation: "export" | "finalization" | "link";
  column?: string;
}

const uncertainWrites = new Map<string, UncertainWrite>();
const uncertainRemovals = new Set<string>();
const READY_AMOUNT_READ_ATTEMPTS = 8;
const READY_AMOUNT_READ_INTERVAL_MS = 2_000;
const RELEASE_COLUMN_TIMEOUT_MS = 60_000;

/** A finalization preflight failed before the Sheets API was asked to write. */
export class PayoutSheetNoWriteAttemptError extends Error {
  constructor(originalError: unknown) {
    super(
      originalError instanceof Error
        ? originalError.message
        : String(originalError),
    );
    this.name = "PayoutSheetNoWriteAttemptError";
  }
}

const spreadsheetQueueKey = (): string =>
  process.env.GOOGLE_SHEETS_ID ?? "unconfigured";

const recordedMembers = (
  snapshot?: PayoutSheetSnapshot,
): PayoutSheetMember[] => [
  ...(snapshot?.syncedMembers ?? []),
  ...(snapshot?.members ?? []),
  ...(snapshot?.previousPendingRoster?.members ?? []),
  ...(snapshot?.pendingRosters ?? []).flatMap((roster) => roster.members ?? []),
];

const historicalMembers = (
  history: ExportHistory,
  currentEntry: SignupExportHistoryEntry,
  userIds: readonly string[],
): PayoutSheetMember[] => {
  const wantedUserIds = new Set(userIds);
  const identities = new Map<string, PayoutSheetMember>();
  for (const savedEntry of Object.values(history)) {
    if (savedEntry === currentEntry) continue;
    for (const member of recordedMembers(savedEntry.sheetsSync)) {
      if (!wantedUserIds.has(member.userId)) continue;
      const tag = member.discordTag.trim().replace(/^@/, "").toLowerCase();
      identities.set(`${member.userId}\u0000${tag}`, member);
    }
  }
  return [...identities.values()];
};

const isDefinitiveSheetsRejection = (error: unknown): boolean => {
  const code = (error as { code?: string | number })?.code;
  return typeof code === "number" && code >= 400 && code < 500 && code !== 408;
};

/**
 * Captures the exact exported roster, vendor, instance initials, and timezone-aware run date.
 * @param part Confirmed combined or split post, after absent/TBC exclusions.
 * @returns Durable retry input, or undefined when the guild has no configured worksheet.
 */
export const buildPayoutSheetSnapshot = (
  part: SignupExportPart,
): PayoutSheetSnapshot | undefined => {
  if (!DISCORD_SETTINGS.payoutWorksheets?.[part.sheet.guildId])
    return undefined;
  const date = getExportDate(part.sheet);
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const initials = getExportInstanceTypes(part.sheet)
    .map((type) => type.initials)
    .join("+");
  return {
    identifier: part.identifier,
    title: `${initials || part.sheet.title} ${day}/${month}`,
    vendor: part.vendor,
    userIds: [...new Set(part.slots.map((slot) => slot.signupUserId!))],
    mode: "create",
    status: "pending",
    createIfMissing: true,
  };
};

/**
 * Serializes Discord export/edit actions and their Sheets attempts across a shared spreadsheet.
 * @param action Operation that must finish before the next operation may start.
 * @returns The action's result; rejection does not prevent subsequent queued actions.
 */
export const queuePayoutSheetOperation = <Result>(
  action: () => Promise<Result>,
): Promise<Result> => {
  const key = spreadsheetQueueKey();
  const previous = spreadsheetQueues.get(key) ?? Promise.resolve();
  const operation = previous.then(() => {
    if (uncertainRemovals.has(key)) {
      throw new Error(
        "A payout operation has an uncertain Sheets outcome; inspect the spreadsheet and restart the bot after resolving it.",
      );
    }
    return action();
  });
  spreadsheetQueues.set(
    key,
    operation.then(
      () => undefined,
      () => undefined,
    ),
  );
  return operation;
};

/**
 * Polls Combined balances until they reflect the release, allowing one zeny of rounding.
 * @param guildId Guild whose payout balances are being checked.
 * @param discordTag Member's Discord tag.
 * @param before Evaluated balances recorded before the release.
 * @param released Exact amount released before display truncation.
 * @param attempts Maximum remaining balance reads.
 * @param interval Delay between verification reads in milliseconds.
 * @returns Confirmed payout details for the member.
 * @throws When reads fail or the balances do not converge within the retry limit.
 */
const readReleasedPayout = async (
  guildId: string,
  discordTag: string,
  before: { ready: number; distributed: number },
  released: number,
  attempts = READY_AMOUNT_READ_ATTEMPTS,
  interval = READY_AMOUNT_READ_INTERVAL_MS,
): Promise<PayoutDetails> => {
  const { getPayoutDetails } = await import("./payout.service.js");
  let after: PayoutDetails | undefined;
  try {
    after = await getPayoutDetails({ guildId, discordTag });
  } catch (error) {
    if (!(error instanceof PayoutFinalizationAmountsNotReadyError) || attempts <= 1)
      throw error;
  }
  if (
    after &&
    Math.abs(after.shareReady - (before.ready - released)) <= 1 &&
    Math.abs(after.distributed - (before.distributed + released)) <= 1
  )
    return after;
  if (attempts <= 1)
    throw new Error("Updated payout balances did not recalculate as expected.");
  await new Promise((resolve) =>
    setTimeout(resolve, interval),
  );
  return readReleasedPayout(
    guildId,
    discordTag,
    before,
    released,
    attempts - 1,
    interval,
  );
};

/**
 * Reads back release updates and retries while the Unclaimed formula recalculates.
 * @param worksheet Configured guild worksheet name.
 * @param updates Planned cell updates to verify.
 * @param remainingUnclaimed Expected evaluated Unclaimed balance.
 * @param attempts Maximum remaining verification reads.
 * @param interval Delay between verification reads in milliseconds.
 * @returns Fresh worksheet snapshot whose planned cells and evaluated remainder were verified.
 * @throws When the sheet cannot be read, cells mismatch, or recalculation remains unconfirmed.
 */
const verifyReleaseChanges = async (
  worksheet: string,
  updates: Parameters<typeof assertPayoutReleaseChanges>[2],
  remainingUnclaimed: number,
  attempts = READY_AMOUNT_READ_ATTEMPTS,
  interval = READY_AMOUNT_READ_INTERVAL_MS,
): Promise<sheets_v4.Schema$Spreadsheet> => {
  const spreadsheet = await readPayoutSpreadsheet(worksheet, true);
  try {
    assertPayoutReleaseChanges(
      spreadsheet,
      worksheet,
      updates,
      remainingUnclaimed,
    );
    assertNativePayoutSummaries(spreadsheet, worksheet);
    return spreadsheet;
  } catch (error) {
    if (
      !(error instanceof PayoutFinalizationAmountsNotReadyError) ||
      attempts <= 1
    )
      throw error;
    await new Promise((resolve) =>
      setTimeout(resolve, interval),
    );
    return verifyReleaseChanges(
      worksheet,
      updates,
      remainingUnclaimed,
      attempts - 1,
      interval,
    );
  }
};

/**
 * Polls for a marker after an uncertain structural write without repeating that write.
 * @param worksheet Worksheet containing the temporary column.
 * @param confirmed Predicate validating the marker and worksheet state.
 * @param operation Structural operation being reconciled.
 * @param attempts Maximum remaining spreadsheet reads.
 * @throws When reads fail, the marker is unsafe, or the operation remains unconfirmed.
 */
const waitForReleaseMarker = async (
  worksheet: string,
  confirmed: (spreadsheet: sheets_v4.Schema$Spreadsheet) => boolean,
  operation: "insertion" | "deletion",
  attempts = READY_AMOUNT_READ_ATTEMPTS,
): Promise<void> => {
  let spreadsheet: sheets_v4.Schema$Spreadsheet;
  try {
    spreadsheet = await readPayoutSpreadsheet(worksheet, true);
  } catch (error) {
    if (attempts <= 1) throw error;
    logger.warn(
      "Could not read the temporary release column; retrying.",
      error,
    );
    await new Promise((resolve) =>
      setTimeout(resolve, READY_AMOUNT_READ_INTERVAL_MS),
    );
    return waitForReleaseMarker(worksheet, confirmed, operation, attempts - 1);
  }
  if (confirmed(spreadsheet)) return;
  if (attempts <= 1)
    throw new Error(
      `Temporary column ${operation} could not be confirmed; it may still be processing.`,
    );
  await new Promise((resolve) =>
    setTimeout(resolve, READY_AMOUNT_READ_INTERVAL_MS),
  );
  return waitForReleaseMarker(worksheet, confirmed, operation, attempts - 1);
};

/**
 * Checks whether a Sheets error explicitly reports HTTP 429.
 * @param error Error returned by the Sheets client.
 * @returns Whether the write was rejected by a rate limit.
 */
const isSheetsRateLimit = (error: unknown): boolean => {
  const response = error as {
    code?: string | number;
    status?: number;
    response?: { status?: number };
  };
  return (
    response?.code === 429 ||
    response?.status === 429 ||
    response?.response?.status === 429
  );
};

/**
 * Writes a release batch once, retrying one explicit rate-limit rejection.
 * @param requests Atomic Sheets requests to submit.
 * @param timeout Optional request timeout in milliseconds.
 * @throws When the write fails or its single rate-limit retry fails.
 */
const writeReleaseBatch = async (
  requests: sheets_v4.Schema$Request[],
  timeout?: number,
): Promise<void> => {
  try {
    await writePayoutSpreadsheet(requests, timeout);
  } catch (error) {
    if (!isSheetsRateLimit(error)) throw error;
    logger.warn("Payout release write was rate-limited; retrying once.");
    await new Promise((resolve) =>
      setTimeout(resolve, READY_AMOUNT_READ_INTERVAL_MS),
    );
    await writePayoutSpreadsheet(requests, timeout);
  }
};

/**
 * Checks whether a Sheets response definitively rejected a release write.
 * @param error Error returned by the Sheets client.
 * @returns Whether the response confirms rejection rather than an uncertain outcome.
 */
const isDefinitiveReleaseFailure = (error: unknown): boolean => {
  const response = error as { status?: number; response?: { status?: number } };
  const status = response?.status ?? response?.response?.status;
  return (
    isSheetsRateLimit(error) ||
    isDefinitiveSheetsRejection(error) ||
    (status != null && status >= 400 && status < 500 && status !== 408)
  );
};

/**
 * Inserts a uniquely marked recalculation column and reconciles uncertain responses.
 * @param worksheet Configured guild worksheet name.
 * @param insert Planned temporary-column insertion request.
 * @param marker Unique identifier shared with the deletion operation.
 * @throws When the insertion is rejected or cannot be safely confirmed.
 */
const insertReleaseTemporaryColumn = async (
  worksheet: string,
  insert: sheets_v4.Schema$Request,
  marker: string,
): Promise<void> => {
  const range = insert.insertDimension!.range!;
  const requests: sheets_v4.Schema$Request[] = [
    insert,
    {
      createDeveloperMetadata: {
        developerMetadata: {
          metadataKey: PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY,
          metadataValue: marker,
          visibility: "DOCUMENT",
          location: { dimensionRange: range },
        },
      },
    },
  ];
  try {
    await writeReleaseBatch(requests, RELEASE_COLUMN_TIMEOUT_MS);
  } catch (error) {
    if (isDefinitiveReleaseFailure(error)) throw error;
    logger.warn(
      "Payout release column insertion was unconfirmed; checking its marker.",
    );
    await waitForReleaseMarker(
      worksheet,
      (spreadsheet) =>
        hasPayoutReleaseTemporaryColumn(
          spreadsheet,
          worksheet,
          marker,
          range.startIndex!,
        ),
      "insertion",
    );
  }
};

/**
 * Deletes the temporary column and atomically records a marker for timeout recovery.
 * @param worksheet Configured guild worksheet name.
 * @param remove Planned temporary-column deletion request.
 * @param marker Unique identifier shared with the insertion operation.
 * @throws When deletion is rejected or its completion cannot be confirmed.
 */
const deleteReleaseTemporaryColumn = async (
  worksheet: string,
  remove: sheets_v4.Schema$Request,
  marker: string,
): Promise<void> => {
  const range = remove.deleteDimension!.range!;
  const requests: sheets_v4.Schema$Request[] = [
    remove,
    {
      createDeveloperMetadata: {
        developerMetadata: {
          metadataKey: PAYOUT_RELEASE_DELETION_KEY,
          metadataValue: marker,
          visibility: "DOCUMENT",
          location: { sheetId: range.sheetId },
        },
      },
    },
  ];
  try {
    await writeReleaseBatch(requests, RELEASE_COLUMN_TIMEOUT_MS);
  } catch (error) {
    if (isDefinitiveReleaseFailure(error)) throw error;
    logger.warn(
      "Payout release column deletion was unconfirmed; checking its marker.",
    );
    await waitForReleaseMarker(
      worksheet,
      (spreadsheet) =>
        hasPayoutReleaseDeletionMarker(
          spreadsheet,
          worksheet,
          marker,
          range.startIndex!,
          range.sheetId!,
        ),
      "deletion",
    );
  }
};

/**
 * Removes a confirmed deletion marker; cleanup failures are logged and suppressed.
 * @param marker Unique identifier for the completed release operation.
 */
const cleanupReleaseDeletionMarker = async (marker: string): Promise<void> => {
  try {
    await writePayoutSpreadsheet([
      {
        deleteDeveloperMetadata: {
          dataFilter: {
            developerMetadataLookup: {
              metadataKey: PAYOUT_RELEASE_DELETION_KEY,
              metadataValue: marker,
              visibility: "DOCUMENT",
            },
          },
        },
      },
    ]);
  } catch (error) {
    logger.warn("Could not remove the completed payout release marker:", error);
  }
};

const throwPayoutReleaseFailure = (
  error: unknown,
  state: {
    releaseWritten: boolean;
    key: string;
    worksheet: string;
    temporaryColumn: number | undefined;
  },
): never => {
  const detail = error instanceof Error ? error.message : String(error);
  if (!state.releaseWritten && isDefinitiveReleaseFailure(error)) {
    throw new Error(
      `Google Sheets rejected the release; no changes were made. ${detail}`,
    );
  }
  logger.error("Payout share release failed after a Sheets write:", error);
  uncertainRemovals.add(state.key);
  const columnNotice = state.temporaryColumn == null
    ? ""
    : " and temporary column " + payoutColumnLabel(state.temporaryColumn);
  throw new Error(
    `The release may have changed the sheet. Do not retry; inspect ${state.worksheet}${columnNotice}, resolve the outcome, and restart the bot. ${detail}`,
  );
};

/**
 * Releases a member's ready shares and verifies their updated payout under the spreadsheet queue.
 * @param guildId Guild whose configured worksheet contains the shares.
 * @param discordTag Member identity in the payout worksheet and Combined sheet.
 * @param amount Whole zeny to release, or all ready run and Unclaimed shares.
 * Numeric releases use nonzero Unclaimed first; when empty, ready runs fund the release and the remainder is consolidated.
 * @returns Confirmed payout details and the exact released amount before display truncation.
 * @throws When preflight fails, or when an attempted write or its verification is unconfirmed.
 * An unconfirmed write blocks further queued operations until the sheet is inspected and the bot restarts.
 */
export const releasePayoutShares = async (
  guildId: string,
  discordTag: string,
  amount: number | "all",
): Promise<{ details: PayoutDetails; released: number }> =>
  queuePayoutSheetOperation(async () => {
    const key = spreadsheetQueueKey();
    if (uncertainWrites.has(key)) {
      throw new Error(
        "A previous Sheets write has an uncertain outcome; resolve it before releasing shares.",
      );
    }
    const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
    if (!worksheet)
      throw new Error("No payout worksheet is configured for this server.");
    const spreadsheet = await readPayoutSpreadsheet(worksheet, true);
    const plan = planPayoutShareRelease(
      spreadsheet,
      worksheet,
      discordTag,
      amount,
    );
    if (!plan.updates.length)
      throw new Error("There are no ready shares to release.");
    const before = readPayoutReleaseCombinedBalances(
      spreadsheet,
      guildId,
      discordTag,
    );
    const native = hasNativePayoutSummaries(spreadsheet, worksheet);
    const interval = native ? NATIVE_PAYOUT_READ_INTERVAL_MS : READY_AMOUNT_READ_INTERVAL_MS;
    const updates = withNativePayoutSummaries(spreadsheet, plan.updates);
    let temporaryColumn = false;
    let releaseWritten = false;
    const marker = randomUUID();
    try {
      await writeReleaseBatch(updates);
      releaseWritten = true;
      if (!native) {
        temporaryColumn = true;
        await insertReleaseTemporaryColumn(worksheet, plan.insert, marker);
        await deleteReleaseTemporaryColumn(worksheet, plan.remove, marker);
        temporaryColumn = false;
      }
      await verifyReleaseChanges(
        worksheet,
        plan.updates,
        plan.remainingUnclaimed,
        READY_AMOUNT_READ_ATTEMPTS,
        interval,
      );
      const details = await readReleasedPayout(
        guildId,
        discordTag,
        before,
        plan.released,
        READY_AMOUNT_READ_ATTEMPTS,
        interval,
      );
      if (!native) await cleanupReleaseDeletionMarker(marker);
      return { details, released: plan.released };
    } catch (error) {
      return throwPayoutReleaseFailure(error, {
        releaseWritten,
        key,
        worksheet,
        temporaryColumn: temporaryColumn
          ? plan.insert.insertDimension!.range!.startIndex!
          : undefined,
      });
    }
  });

/**
 * Polls Combined against the claimable total in a verified worksheet snapshot.
 * @param spreadsheet Verified guild worksheet values and formatting.
 * @param worksheet Configured guild worksheet name.
 * @param guildId Guild whose Combined column group must converge.
 * @param discordTag Member tag used for both worksheet and Combined lookups.
 * @returns Recalculated balance or null without invalidating a confirmed transfer.
 */
const readVerifiedTipClaimable = async (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  guildId: string,
  discordTag: string,
): Promise<number | null> => {
  try {
    assertNativePayoutSummaries(spreadsheet, worksheet);
    const expected = readPayoutWorksheetClaimable(
      spreadsheet,
      worksheet,
      discordTag,
    );
    const { getVerifiedClaimablePayout } = await import("./payout.service.js");
    return hasNativePayoutSummaries(spreadsheet, worksheet)
      ? await getVerifiedClaimablePayout(
          { guildId, discordTag }, expected, READY_AMOUNT_READ_ATTEMPTS,
          NATIVE_PAYOUT_READ_INTERVAL_MS,
        )
      : await getVerifiedClaimablePayout({ guildId, discordTag }, expected);
  } catch (error) {
    logger.warn("Could not verify tip claimable balance:", error);
    return null;
  }
};

/**
 * Reads a current worksheet total and waits for the guild's Combined balance to match.
 * @param guildId Guild whose configured worksheet and Combined balances should be read.
 * @param discordTag Selected member's current Discord tag.
 * @returns Verified claimable balance, or null for missing, invalid or stale data.
 */
export const getTipClaimableBalance = async (
  guildId: string,
  discordTag: string,
): Promise<number | null> =>
  queuePayoutSheetOperation(async () => {
    const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
    if (!worksheet) return null;
    return readVerifiedTipClaimable(
      await readPayoutSpreadsheet(worksheet),
      worksheet,
      guildId,
      discordTag,
    );
  }).catch((error: unknown) => {
    logger.warn("Could not read tip claimable balance:", error);
    return null;
  });

/**
 * Removes only this confirmed tip's recovery marker; cleanup failures do not undo success.
 * @param tipId Ledger identifier whose spreadsheet-scoped metadata can be removed.
 * @returns Resolves after deletion or logging a best-effort cleanup failure.
 */
const cleanupTipMetadata = async (tipId: string): Promise<void> => {
  try {
    await writeReleaseBatch([
      {
        deleteDeveloperMetadata: {
          dataFilter: {
            developerMetadataLookup: {
              metadataKey: TIP_METADATA_KEY,
              metadataValue: tipId,
              visibility: "DOCUMENT",
            },
          },
        },
      },
    ]);
  } catch (error) {
    logger.warn("Could not remove confirmed tip metadata:", error);
  }
};

/**
 * Transfers shares atomically, confirms worksheet changes and polls Combined under the shared queue.
 * @param guildId Guild whose configured worksheet contains the sender's payout row.
 * @param fromTag Sender's current Discord tag used for worksheet identity matching.
 * @param toTag Recipient's current Discord tag used for worksheet identity matching.
 * @param amount Positive whole zeny amount covered by the sender's available shares.
 * @param tipId Durable ledger identifier written as spreadsheet metadata in the same batch.
 * @param persist Callback that saves pending intent before writing and the final outcome afterward.
 * @param recipient Optional resolved identity used to create missing guild and Combined payout rows in the transfer batch.
 * @returns Confirmed Combined balances; stale or missing balances are null without undoing the tip.
 * @throws For preflight or persistence failures, definitive Sheets rejection, or uncertain writes.
 * Newly added rows and their Combined lookup are verified before confirming the ledger.
 * Explicit rate limits retry once. Uncertain writes retain their marker and block the shared queue.
 */
export const transferPayoutTip = async (
  guildId: string,
  fromTag: string,
  toTag: string,
  amount: number,
  tipId: string,
  persist: (status: TipStatus) => Promise<void>,
  recipient?: PayoutSheetMember,
): Promise<TipBalances> =>
  queuePayoutSheetOperation(async () => {
    const key = spreadsheetQueueKey();
    if (uncertainWrites.has(key))
      throw new Error(
        "A previous Sheets write is unconfirmed; resolve it before tipping.",
      );
    const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
    if (!worksheet)
      throw new Error("No payout worksheet is configured for this server.");
    const spreadsheet = await readPayoutSpreadsheet(worksheet);
    const plan = planPayoutTip(
      spreadsheet,
      worksheet,
      fromTag,
      toTag,
      amount,
      recipient,
    );
    const native = hasNativePayoutSummaries(spreadsheet, worksheet);
    const interval = native ? NATIVE_PAYOUT_READ_INTERVAL_MS : READY_AMOUNT_READ_INTERVAL_MS;
    const updates = withNativePayoutSummaries(spreadsheet, [
      ...plan.rowUpdates,
      ...plan.sender.updates,
      ...plan.recipientUpdates,
      {
        createDeveloperMetadata: {
          developerMetadata: {
            metadataKey: TIP_METADATA_KEY,
            metadataValue: tipId,
            visibility: "DOCUMENT",
            location: { spreadsheet: true },
          },
        },
      },
    ]);
    await persist("pending");
    let written = false;
    try {
      await writeReleaseBatch(updates);
      written = true;
      const marker = randomUUID();
      if (!native) {
        await insertReleaseTemporaryColumn(worksheet, plan.sender.insert, marker);
        await deleteReleaseTemporaryColumn(worksheet, plan.sender.remove, marker);
      }
      await verifyReleaseChanges(
        worksheet,
        plan.sender.updates,
        plan.sender.remainingUnclaimed,
        READY_AMOUNT_READ_ATTEMPTS,
        interval,
      );
      const verified = await verifyReleaseChanges(
        worksheet,
        plan.recipientUpdates,
        plan.recipientUnclaimed,
        READY_AMOUNT_READ_ATTEMPTS,
        interval,
      );
      if (recipient && plan.rowUpdates.length)
        assertPayoutTipRecipientRows(verified, worksheet, recipient);
      await persist("confirmed");
      if (!native) await cleanupReleaseDeletionMarker(marker);
      await cleanupTipMetadata(tipId);
      const [fromUser, toUser] = await Promise.all([
        readVerifiedTipClaimable(verified, worksheet, guildId, fromTag),
        readVerifiedTipClaimable(verified, worksheet, guildId, toTag),
      ]);
      return { fromUser, toUser };
    } catch (error) {
      if (!written && isDefinitiveReleaseFailure(error)) {
        await persist("rejected");
        throw new Error(
          "Google Sheets rejected the tip; no shares were transferred.",
        );
      }
      uncertainRemovals.add(key);
      await persist("uncertain").catch((saveError: unknown) =>
        logger.error("Could not save uncertain tip:", saveError),
      );
      logger.error("Tip transfer is unconfirmed:", error);
      throw new Error(
        `Tip outcome is unconfirmed. Do not retry. Ask an administrator to inspect ${worksheet}, any temporary column before Unclaimed, and ledger entry ${tipId}, then resolve the ledger and restart the bot.`,
      );
    }
  });

/**
 * Marks and hides completed run columns after notifying the configured payout contact.
 * @param client Discord client used to deliver the payout contact's DM.
 * @param guildId Guild whose worksheet should be scanned.
 * @throws When the scan cannot start; individual column failures are logged and reported by DM.
 */
export const hideCompletedPayoutColumns = async (
  client: Client,
  guildId: string,
): Promise<void> =>
  queuePayoutSheetOperation(async () => {
    if (uncertainWrites.has(spreadsheetQueueKey())) {
      throw new Error(
        "A previous Sheets write has an uncertain outcome; completed columns were not checked.",
      );
    }
    const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
    if (!worksheet)
      throw new Error("No payout worksheet is configured for this server.");
    const candidates = planCompletedPayoutColumns(
      await readPayoutSpreadsheet(worksheet),
      worksheet,
    );
    if (!candidates.length) return;
    const contact = await client.users.fetch(DISCORD_SETTINGS.payoutToPingId);
    for (const candidate of candidates) {
      const sheetName = escapeMarkdown(worksheet.replace(/[\r\n]/g, " "));
      const runName = escapeMarkdown(
        candidate.title.replace(/[\r\n]/g, " ").slice(0, 300),
      );
      const label = `__${sheetName}__ - **${runName}** (column ${candidate.column})`;
      try {
        const current = planCompletedPayoutColumns(
          await readPayoutSpreadsheet(worksheet),
          worksheet,
        ).find(
          (plan) =>
            plan.column === candidate.column && plan.title === candidate.title,
        );
        if (!current)
          throw new Error(
            "The run is no longer confirmed fully released at the same column.",
          );
        await writePayoutSpreadsheet(current.requests.slice(0, 2));
        const formatted = await readPayoutSpreadsheet(worksheet);
        const checked = planCompletedPayoutColumns(formatted, worksheet).some(
          (plan) =>
            plan.column === candidate.column && plan.title === candidate.title,
        );
        if (!checked)
          throw new Error("The run changed while marking its headers.");
        assertCompletedPayoutHeaders(
          formatted,
          worksheet,
          current.requests[0]!.updateCells!.start!.columnIndex!,
        );
        try {
          await contact.send({
            content: `📝 ${label} is fully released and will be hidden in the sheet.`,
            allowedMentions: { parse: [] },
          });
        } catch (error) {
          logger.warn(
            "Could not notify the payout contact about a completed column:",
            error,
          );
          continue;
        }
        const refreshed = await readPayoutSpreadsheet(worksheet);
        const finalPlan = planCompletedPayoutColumns(refreshed, worksheet).find(
          (plan) =>
            plan.column === candidate.column && plan.title === candidate.title,
        );
        if (!finalPlan)
          throw new Error("The run changed before its column could be hidden.");
        assertCompletedPayoutHeaders(
          refreshed,
          worksheet,
          finalPlan.requests[0]!.updateCells!.start!.columnIndex!,
        );
        await writePayoutSpreadsheet([finalPlan.requests[2]!]);
        assertCompletedPayoutHeaders(
          await readPayoutSpreadsheet(worksheet),
          worksheet,
          finalPlan.requests[0]!.updateCells!.start!.columnIndex!,
          true,
        );
      } catch (error) {
        logger.error("Could not hide a completed payout column:", error);
        await contact
          .send({
            content: `Could not confirm hiding ${label}; inspect the sheet.`,
            allowedMentions: { parse: [] },
          })
          .catch((notificationError: unknown) => {
            logger.warn(
              "Could not notify the payout contact about a column failure:",
              notificationError,
            );
          });
        break;
      }
    }
  });

const failureNotice = (error: unknown): string => {
  const code = (error as { code?: string | number })?.code;
  const fallback =
    error instanceof Error
      ? error.message.slice(0, 250)
      : "Unknown synchronization error";
  const detail = code ? `Sheets API error ${code}` : fallback;
  return buildPayoutSheetFailureNotice(detail);
};

const historyFailureNotice = (
  error: unknown,
  operation: "saved" | "resolved" = "saved",
): string => {
  const detail =
    error instanceof Error
      ? error.message.slice(0, 250)
      : "Unknown history error";
  return `Payout export history could not be ${operation}: ${detail}. The Currently Vending list may be stale; contact an administrator.`;
};

class HistoryPersistenceError extends Error {
  constructor(readonly originalError: unknown) {
    super(
      originalError instanceof Error
        ? originalError.message
        : String(originalError),
    );
    this.name = "HistoryPersistenceError";
  }
}

const persistHistory = async (save: () => Promise<void>): Promise<void> => {
  try {
    await save();
  } catch (error) {
    throw new HistoryPersistenceError(error);
  }
};

const recordPayoutIdentities = async (
  guildId: string,
  members: readonly PayoutSheetMember[] | undefined,
  backfill = false,
): Promise<void> => {
  if (!members?.length) return;
  try {
    const record = backfill
      ? backfillPayoutIdentities
      : updatePayoutIdentities;
    await record(guildId, members);
  } catch (error) {
    logger.warn("Could not record payout identities:", error);
  }
};

const applyExportEdit = (
  entry: SignupExportHistoryEntry,
  edit: PayoutSheetEdit,
): void => {
  entry.participantUserIds = edit.userIds
    ? [...new Set(edit.userIds)]
    : (entry.participantUserIds ??
      entry.sheetsSync?.userIds ??
      getExportRosterUserIds(entry.contents ?? []));
  if (edit.contents) entry.contents = edit.contents;
  if (edit.starterContent)
    entry.contents = [edit.starterContent, ...(entry.contents?.slice(1) ?? [])];
  const snapshot = entry.sheetsSync;
  if (!snapshot) return;
  if (edit.vendor !== undefined) snapshot.vendor = edit.vendor;
  if (edit.userIds) {
    if (snapshot.status === "synced") {
      snapshot.syncedParticipantCount ??= snapshot.userIds.length;
      snapshot.syncedMembers ??= snapshot.members;
    } else {
      snapshot.pendingRosters ??= [];
      snapshot.pendingRosters.push({
        userIds: [...snapshot.userIds],
        ...(snapshot.members && { members: [...snapshot.members] }),
      });
    }
    snapshot.userIds = [...new Set(edit.userIds)];
    snapshot.members = undefined;
    snapshot.deliveryIncomplete = false;
  }
  if (snapshot.status === "synced") {
    snapshot.mode = edit.userIds ? "roster" : "vendor";
  } else if (snapshot.mode === "create" || edit.userIds) {
    snapshot.mode = "roster";
  }
  snapshot.status = "pending";
};

const updatePayoutSheetStarter = async (
  guild: Guild,
  worksheet: string,
  entry: SignupExportHistoryEntry,
  save: () => Promise<void>,
  notice: string,
): Promise<string> => {
  try {
    if (!entry.threadId || !entry.sheetsSync)
      throw new Error("The payout thread reference is missing");
    const thread = await guild.channels.fetch(entry.threadId);
    if (!thread?.isThread())
      throw new Error("The payout thread is unavailable");
    const starter = await thread.fetchStarterMessage();
    if (!starter) throw new Error("The payout starter post is unavailable");
    const content = buildPayoutSheetStarterContent(
      starter.content,
      worksheet,
      entry.sheetsSync.title,
    );
    if (content !== starter.content) {
      await starter.edit({ content, allowedMentions: { parse: [] } });
    }
    if (entry.contents?.[0] !== content) {
      entry.contents = [content, ...(entry.contents?.slice(1) ?? [])];
      await persistHistory(save);
    }
    return notice;
  } catch (error) {
    if (error instanceof HistoryPersistenceError) throw error;
    logger.error("Could not update payout thread starter:", error);
    const detail =
      error instanceof Error
        ? error.message.slice(0, 250)
        : "Unknown Discord error";
    return `${notice}\nThe payout thread's first post could not be updated: ${detail}. Retry the same export to add the Sheets destination.`;
  }
};

const retainHistoricalIdentities = async (
  entry: SignupExportHistoryEntry,
  snapshot: PayoutSheetSnapshot,
  history: ExportHistory,
  persist: () => Promise<void>,
): Promise<void> => {
  if (snapshot.members) {
    const knownIdentities = new Set(
      (snapshot.syncedMembers ?? []).map(
        (member) =>
          `${member.userId}\u0000${member.discordTag.trim().replace(/^@/, "").toLowerCase()}`,
      ),
    );
    const additions = historicalMembers(
      history,
      entry,
      snapshot.userIds,
    ).filter((member) => {
      const tag = member.discordTag.trim().replace(/^@/, "").toLowerCase();
      const key = `${member.userId}\u0000${tag}`;
      if (knownIdentities.has(key)) return false;
      knownIdentities.add(key);
      return true;
    });
    if (additions.length) {
      snapshot.syncedMembers = [
        ...(snapshot.syncedMembers ?? []),
        ...additions,
      ];
      await persist();
    }
  }
};

const synchronizeSpreadsheet = async (
  worksheet: string,
  entry: SignupExportHistoryEntry,
  snapshot: PayoutSheetSnapshot,
): Promise<void> => {
  const spreadsheetId = spreadsheetQueueKey();
  const uncertainWrite = uncertainWrites.get(spreadsheetId);
  if (uncertainWrite?.operation === "finalization") {
    throw new Error(
      "A previous share-status Sheets write has an uncertain outcome; update Google Sheets manually before syncing another payout.",
    );
  }
  if (uncertainWrite && uncertainWrite.threadId !== entry.threadId) {
    throw new Error(
      "A previous Google Sheets write has an uncertain outcome; retry that payout before syncing another export.",
    );
  }
  const spreadsheet =
    requiresPayoutIdentityMigration(snapshot) ||
    (uncertainWrite && requiresPayoutIdentityMigration(uncertainWrite.snapshot))
      ? await readPayoutSpreadsheet(worksheet, true)
      : await readPayoutSpreadsheet(worksheet);
  if (uncertainWrite) {
    if (
      !isPayoutSnapshotApplied(spreadsheet, worksheet, uncertainWrite.snapshot)
    ) {
      throw new Error(
        "A previous Google Sheets write is not safely reconciled; no newer batch was sent.",
      );
    }
    uncertainWrites.delete(spreadsheetId);
  }
  const requests = planPayoutSheetExport(spreadsheet, worksheet, snapshot);
  if (requests.length) {
    try {
      await writePayoutSpreadsheet(requests);
    } catch (error) {
      if (!isDefinitiveSheetsRejection(error) && entry.threadId) {
        uncertainWrites.set(spreadsheetId, {
          threadId: entry.threadId,
          snapshot: structuredClone(snapshot),
          operation: "export",
        });
      }
      throw error;
    }
  }
};

/** Polls evaluated Ready balances and run totals without writing to Sheets.
 * @param worksheet Configured worksheet containing the exact exported run.
 * @param identifier Saved Export ID used to locate the run column.
 * @param guildId Guild used to locate the Combined Share Ready balance.
 * @param members Saved participant identities used to resolve payout rows.
 * @param previousTotals Balances before finalization, or undefined when unavailable; without them recalculation freshness cannot be verified.
 * @param attemptsRemaining Maximum remaining reads for amounts that are not yet evaluated.
 * @returns Evaluated participant amounts and run totals.
 * @throws When the run, participant rows, colors, or evaluated amounts cannot be verified.
 */
export const readReadyFinalizationPayout = async (
  worksheet: string,
  identifier: string,
  guildId: string,
  members: readonly PayoutSheetMember[],
  previousTotals: ReadonlyMap<string, number> | undefined,
  attemptsRemaining = READY_AMOUNT_READ_ATTEMPTS,
): Promise<
  Pick<PayoutSheetFinalizationResult, "shareAmounts" | "payoutTotals">
> => {
  const spreadsheet = await readPayoutSpreadsheet(worksheet, true);
  try {
    assertNativePayoutSummaries(spreadsheet, worksheet);
    const shareAmounts = readPayoutFinalizationShareAmounts(
      spreadsheet,
      worksheet,
      identifier,
      guildId,
      members,
      previousTotals,
    );
    const payoutTotals = readPayoutFinalizationTotals(
      spreadsheet,
      worksheet,
      identifier,
    );
    return { shareAmounts, payoutTotals };
  } catch (error) {
    if (
      !(error instanceof PayoutFinalizationAmountsNotReadyError) ||
      attemptsRemaining <= 1
    ) {
      throw error;
    }
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        hasNativePayoutSummaries(spreadsheet, worksheet)
          ? NATIVE_PAYOUT_READ_INTERVAL_MS : READY_AMOUNT_READ_INTERVAL_MS,
      ),
    );
    return readReadyFinalizationPayout(
      worksheet,
      identifier,
      guildId,
      members,
      previousTotals,
      attemptsRemaining - 1,
    );
  }
};

const readFinalizationSpreadsheet = async (
  worksheet: string,
  threadId: string,
  snapshot: PayoutSheetSnapshot,
) => {
  if (snapshot.status !== "synced" || snapshot.deliveryIncomplete) {
    throw new Error("The managed payout export is not ready for finalization.");
  }
  const spreadsheetId = spreadsheetQueueKey();
  const uncertainWrite = uncertainWrites.get(spreadsheetId);
  if (uncertainWrite?.operation === "finalization") {
    throw new Error(
      "A previous share-status Sheets write has an uncertain outcome; update Google Sheets manually.",
    );
  }
  if (uncertainWrite && uncertainWrite.threadId !== threadId) {
    throw new Error(
      "A previous Google Sheets write has an uncertain outcome; retry that payout before finalizing another export.",
    );
  }
  const spreadsheet = await readPayoutSpreadsheet(worksheet, true);
  if (uncertainWrite) {
    if (
      !isPayoutSnapshotApplied(spreadsheet, worksheet, uncertainWrite.snapshot)
    ) {
      throw new Error(
        "A previous Google Sheets write is not safely reconciled; no newer batch was sent.",
      );
    }
    uncertainWrites.delete(spreadsheetId);
  }
  return spreadsheet;
};

const writeLegacyPayoutFinalization = async (
  worksheet: string,
  identifier: string,
  requests: sheets_v4.Schema$Request[],
  writeBatch: (batch: sheets_v4.Schema$Request[]) => Promise<void>,
  setTemporaryColumn: (column: string | undefined) => void,
): Promise<void> => {
  const formatting = requests.filter((request) => request.updateCells);
  const insertions = requests.filter((request) => request.insertDimension);
  const deletions = requests.filter((request) => request.deleteDimension);
  await writeBatch(formatting);
  const temporaryColumnIndex = insertions[0]?.insertDimension?.range?.startIndex;
  if (temporaryColumnIndex != null)
    setTemporaryColumn(payoutColumnLabel(temporaryColumnIndex));
  await writeBatch(insertions);
  if (insertions.length) {
    const insertedSpreadsheet = await readPayoutSpreadsheet(worksheet, true);
    getPayoutFinalizationColumnName(insertedSpreadsheet, worksheet, identifier);
  }
  await writeBatch(deletions);
  setTemporaryColumn(undefined);
};

/** Reconciles prior writes, finalizes one exact column, and reads back confirmed Ready balances.
 * @param worksheet Configured guild worksheet containing the run.
 * @param guildId Guild used to locate the Combined Share Ready balance.
 * @param threadId Export thread used to scope uncertain-write protection.
 * @param snapshot Successfully synced export metadata and saved participant identities.
 * @param status Final status to apply to the run column.
 * @returns Confirmed sheet/column labels and evaluated participant balances for Ready.
 * @throws PayoutSheetNoWriteAttemptError when preflight fails before a write; other errors can follow a write attempt.
 */
export const finalizePayoutExport = async (
  worksheet: string,
  guildId: string,
  threadId: string,
  snapshot: PayoutSheetSnapshot,
  status: "ready" | "done-no-share" | "cancelled",
): Promise<PayoutSheetFinalizationResult> => {
  let writeAttempted = false;
  let possibleTemporaryColumn: string | undefined;
  try {
    const spreadsheetId = spreadsheetQueueKey();
    const spreadsheet = await readFinalizationSpreadsheet(
      worksheet,
      threadId,
      snapshot,
    );
    const columnName = getPayoutFinalizationColumnName(
      spreadsheet,
      worksheet,
      snapshot.identifier,
    );
    const requests = planPayoutSheetFinalization(
      spreadsheet,
      worksheet,
      snapshot.identifier,
      status,
    );
    if (!requests.length) {
      return { sheetName: worksheet, columnName, shareAmounts: [] };
    }
    const members = snapshot.members ?? snapshot.syncedMembers ?? [];
    const previousTotals =
      status === "ready"
        ? readPayoutCombinedShareReadyAmounts(spreadsheet, guildId, members)
        : undefined;
    const writeFinalizationBatch = async (
      batch: typeof requests,
    ): Promise<void> => {
      if (!batch.length) return;
      writeAttempted = true;
      try {
        await writePayoutSpreadsheet(batch);
      } catch (error) {
        if (!isDefinitiveSheetsRejection(error)) {
          uncertainWrites.set(spreadsheetId, {
            threadId,
            snapshot: structuredClone(snapshot),
            operation: "finalization",
          });
        }
        throw error;
      }
    };
    if (hasNativePayoutSummaries(spreadsheet, worksheet)) {
      await writeFinalizationBatch(requests);
    } else {
      await writeLegacyPayoutFinalization(
        worksheet,
        snapshot.identifier,
        requests,
        writeFinalizationBatch,
        (column) => { possibleTemporaryColumn = column; },
      );
    }
    possibleTemporaryColumn = undefined;
    if (status === "cancelled") {
      const updatedSpreadsheet = await readPayoutSpreadsheet(worksheet, true);
      assertPayoutFinalizationColumnRemoved(
        updatedSpreadsheet,
        worksheet,
        snapshot.identifier,
      );
      return { sheetName: worksheet, columnName, shareAmounts: [] };
    }

    if (status === "ready") {
      const payout = await readReadyFinalizationPayout(
        worksheet,
        snapshot.identifier,
        guildId,
        members,
        previousTotals,
      );
      return { sheetName: worksheet, columnName, ...payout };
    }

    const updatedSpreadsheet = await readPayoutSpreadsheet(worksheet, true);
    assertPayoutFinalizationShareColors(
      updatedSpreadsheet,
      worksheet,
      snapshot.identifier,
      members,
      status,
    );
    return { sheetName: worksheet, columnName, shareAmounts: [] };
  } catch (error) {
    if (!writeAttempted) {
      logger.warn("Payout finalization preflight failed:", error);
      throw new PayoutSheetNoWriteAttemptError(error);
    }
    if (possibleTemporaryColumn) {
      logger.error(
        "Payout finalization failed with a temporary column:",
        error,
      );
      throw new Error(
        `Temporary column ${possibleTemporaryColumn} may remain beside the run in "${worksheet}"; inspect and remove it manually. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw error;
  }
};

export const removePayoutExportColumn = async (
  worksheet: string,
  identifier: string,
): Promise<void> => {
  let writeAttempted = false;
  try {
    if (uncertainWrites.has(spreadsheetQueueKey())) {
      throw new Error(
        "A previous Google Sheets write has an uncertain outcome; resolve it before removing this export.",
      );
    }
    const spreadsheet = await readPayoutSpreadsheet(worksheet, true);
    if (!hasPayoutExportMarker(spreadsheet, identifier)) {
      throw new Error(
        "The Export ID column is missing; its pending status cannot be verified.",
      );
    }
    assertPayoutExportPending(spreadsheet, worksheet, identifier);
    const requests = planPayoutSheetFinalization(
      spreadsheet,
      worksheet,
      identifier,
      "cancelled",
    );
    writeAttempted = true;
    await writePayoutSpreadsheet(requests);
    assertPayoutFinalizationColumnRemoved(
      await readPayoutSpreadsheet(worksheet, true),
      worksheet,
      identifier,
    );
  } catch (error) {
    if (!writeAttempted) {
      logger.warn("Payout removal preflight failed:", error);
      throw new PayoutSheetNoWriteAttemptError(error);
    }
    uncertainRemovals.add(spreadsheetQueueKey());
    throw error;
  }
};

const recoverPayoutColumn = async (
  worksheet: string,
  snapshot: PayoutSheetSnapshot,
  column: string,
  threadId: string,
): Promise<void> => {
  const key = spreadsheetQueueKey();
  const uncertain = uncertainWrites.get(key);
  if (
    uncertain &&
    (uncertain.operation !== "link" ||
      uncertain.threadId !== threadId ||
      uncertain.column !== column.toUpperCase())
  ) {
    throw new Error(
      "A previous Sheets write has an uncertain outcome; resolve it before linking a column.",
    );
  }
  const spreadsheet = await readPayoutSpreadsheet(worksheet, true);
  const requests = planPayoutColumnLink(
    spreadsheet,
    worksheet,
    snapshot,
    column,
  );
  if (uncertain && requests.length) {
    throw new Error(
      "The previous column link is not confirmed; inspect Google Sheets before retrying.",
    );
  }
  if (uncertain) uncertainWrites.delete(key);
  const rememberUncertain = () => {
    uncertainWrites.set(key, {
      threadId,
      snapshot: structuredClone(snapshot),
      operation: "link",
      column: column.toUpperCase(),
    });
  };
  if (requests.length) {
    try {
      await writePayoutSpreadsheet(requests);
    } catch (error) {
      if (!isDefinitiveSheetsRejection(error)) rememberUncertain();
      throw error;
    }
    rememberUncertain();
  }
  const confirmed = await readPayoutSpreadsheet(worksheet, true);
  if (planPayoutColumnLink(confirmed, worksheet, snapshot, column).length) {
    rememberUncertain();
    throw new Error(
      "The column link was not confirmed; retry with the same column.",
    );
  }
  uncertainWrites.delete(key);
};

const synchronizeEntry = async (
  guild: Guild,
  worksheet: string,
  entry: SignupExportHistoryEntry,
  save: () => Promise<void>,
  history: ExportHistory,
  edit?: PayoutSheetEdit,
  recovery?: { identifier: string; column?: string },
): Promise<string> => {
  if (entry.shareFinalization || entry.removal) {
    throw new Error(
      "This payout is being finalized or has already been finalized; Sheets sync is disabled.",
    );
  }
  const persist = () => persistHistory(save);
  if (edit) {
    applyExportEdit(entry, edit);
    await persist();
  }
  const snapshot = entry.sheetsSync;
  if (!snapshot)
    throw new Error("This older export has no managed Sheets record");
  if (recovery && snapshot.identifier !== recovery.identifier) {
    throw new Error(
      "The starter post Export ID does not match saved Sheets history.",
    );
  }
  if (snapshot.deliveryIncomplete)
    throw new Error(
      "Discord roster delivery was incomplete; repair the roster before syncing",
    );
  if (snapshot.status === "synced" && !recovery?.column) {
    const savedMembers = snapshot.members ?? snapshot.syncedMembers;
    await recordPayoutIdentities(guild.id, savedMembers, true);
    return updatePayoutSheetStarter(
      guild,
      worksheet,
      entry,
      save,
      "Google Sheets is already synchronized.",
    );
  }
  let fetchedCurrentMembers = false;
  if (!snapshot.members && (snapshot.mode !== "vendor" || recovery?.column)) {
    snapshot.members = await Promise.all(
      snapshot.userIds.map(async (userId) => {
        const member = await guild.members.fetch({
          user: userId,
          force: true,
        });
        return {
          userId,
          displayName: member.displayName,
          discordTag: member.user.tag,
        };
      }),
    );
    fetchedCurrentMembers = true;
    await persist();
  }
  await retainHistoricalIdentities(entry, snapshot, history, persist);
  if (recovery?.column) {
    await recoverPayoutColumn(
      worksheet,
      snapshot,
      recovery.column,
      entry.threadId!,
    );
  } else {
    await synchronizeSpreadsheet(worksheet, entry, snapshot);
  }
  snapshot.status = "synced";
  snapshot.createIfMissing = false;
  snapshot.syncedParticipantCount = snapshot.userIds.length;
  if (snapshot.members) snapshot.syncedMembers = [...snapshot.members];
  snapshot.previousPendingRoster = undefined;
  snapshot.pendingRosters = undefined;
  await persist();
  await recordPayoutIdentities(
    guild.id,
    snapshot.members,
    !fetchedCurrentMembers,
  );
  return updatePayoutSheetStarter(
    guild,
    worksheet,
    entry,
    persist,
    buildPayoutSheetSuccessNotice(worksheet, snapshot.title),
  );
};

/**
 * Attempts a bounded Sheets sync after Discord succeeds, returning a public notice instead of throwing.
 * Unmapped guilds are skipped. Older exports never acquire columns by guessing title/date matches.
 * Callers serialize their Discord mutation and this attempt through queuePayoutSheetOperation.
 * @param guild Guild used to resolve current participant tags and display names.
 * @param threadId Confirmed Discord export thread.
 * @param edit Optional authoritative metadata/roster from a completed Discord edit.
 * @param recovery Starter identifier and optional explicitly selected existing run column.
 * @returns Success with a default-formula reminder, a manual-update warning, or empty text for unmapped guilds.
 */
export const syncPayoutExport = async (
  guild: Guild,
  threadId: string,
  edit?: PayoutSheetEdit,
  recovery?: { identifier: string; column?: string },
): Promise<string> => {
  const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guild.id];
  if (!worksheet) {
    if (!edit) return "";
    try {
      await historyService.withSignupExportHistory(
        guild.id,
        threadId,
        async (entry, save) => {
          if (entry.shareFinalization) {
            throw new Error(
              "This payout is being finalized or has already been finalized; edits are disabled.",
            );
          }
          applyExportEdit(entry, edit);
          await save();
          return "";
        },
      );
      return "";
    } catch (error) {
      logger.error("Could not update payout export history:", error);
      return historyFailureNotice(error);
    }
  }
  let historyResolved = false;
  try {
    return await historyService.withSignupExportHistory(
      guild.id,
      threadId,
      (entry, save, history) => {
        historyResolved = true;
        return synchronizeEntry(
          guild,
          worksheet,
          entry,
          save,
          history,
          edit,
          recovery,
        );
      },
    );
  } catch (error) {
    logger.error(
      "Could not synchronize payout export:",
      error instanceof HistoryPersistenceError ? error.originalError : error,
    );
    if (!historyResolved) {
      return `${historyFailureNotice(error, "resolved")}\n${failureNotice(error)}`;
    }
    if (error instanceof HistoryPersistenceError) {
      return `${historyFailureNotice(error.originalError)}\n${failureNotice(error.originalError)}`;
    }
    return failureNotice(error);
  }
};
