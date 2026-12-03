import type { Guild } from "discord.js";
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
  assertPayoutExportPending,
  assertPayoutFinalizationColumnRemoved,
  getPayoutFinalizationColumnName,
  hasPayoutExportMarker,
  isPayoutSnapshotApplied,
  PayoutFinalizationAmountsNotReadyError,
  readPayoutFinalizationShareAmounts,
  readPayoutFinalizationTotals,
  readPayoutCombinedShareReadyAmounts,
  planPayoutSheetFinalization,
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
  readPayoutSpreadsheet,
  writePayoutSpreadsheet,
} from "./google-sheets.service.js";
import * as historyService from "./signup-export.service.js";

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
        "A payout removal has an uncertain Sheets outcome; inspect the spreadsheet and restart the bot after resolving it.",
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

/** Polls evaluated Ready balances and run totals without repeating finalization writes. */
const readReadyFinalizationPayout = async (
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
      setTimeout(resolve, READY_AMOUNT_READ_INTERVAL_MS),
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
    const formattingRequests = requests.filter(
      (request) => request.updateCells,
    );
    const insertionRequests = requests.filter(
      (request) => request.insertDimension,
    );
    const deletionRequests = requests.filter(
      (request) => request.deleteDimension,
    );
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
    await writeFinalizationBatch(formattingRequests);
    const temporaryColumnIndex =
      insertionRequests[0]?.insertDimension?.range?.startIndex;
    if (temporaryColumnIndex != null) {
      possibleTemporaryColumn = payoutColumnLabel(temporaryColumnIndex);
    }
    await writeFinalizationBatch(insertionRequests);
    if (insertionRequests.length) {
      const insertedSpreadsheet = await readPayoutSpreadsheet(worksheet, true);
      getPayoutFinalizationColumnName(
        insertedSpreadsheet,
        worksheet,
        snapshot.identifier,
      );
    }
    await writeFinalizationBatch(deletionRequests);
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
  if (snapshot.status === "synced" && !recovery?.column)
    return updatePayoutSheetStarter(
      guild,
      worksheet,
      entry,
      save,
      "Google Sheets is already synchronized.",
    );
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
