import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tipFilterChoices } from "../constants/tip.js";
import type { TipBalances, TipRecord, TipUser } from "../types/tip.js";
import { resolveProjectPath } from "../utils/project-root.js";
import { formatTipTimestamp, getTipDateMilliseconds } from "../utils/tip.js";
import { transferPayoutTip } from "./payout-sheet-export.service.js";
import { updatePayoutIdentities } from "./payout-identity.service.js";
import { logger } from "../utils/logger.js";

export type { TipRecord, TipStatus, TipUser } from "../types/tip.js";
export { tipFilterChoices } from "../constants/tip.js";
export { getTipClaimableBalance } from "./payout-sheet-export.service.js";

/**
 * Resolves a guild's ledger beneath the bot's private storage directory.
 * @param guildId Numeric Discord guild ID used as the ledger filename.
 * @returns Absolute ledger path relative to the bot's working directory.
 * @throws When the guild ID is not numeric.
 */
const getTipLedgerPath = (guildId: string): string => {
  if (!/^\d+$/.test(guildId)) throw new Error("Invalid guild ID.");
  return resolveProjectPath("private", "tip-ledgers", `${guildId}.json`);
};

/**
 * Reads and validates the audit records owned by one guild.
 * @param guildId Guild whose private ledger should be read.
 * @returns Stored records, including incomplete attempts; an absent file returns an empty array.
 * @throws When the ledger is malformed, belongs to another guild or cannot be read.
 */
export const readTipLedger = async (guildId: string): Promise<TipRecord[]> => {
  try {
    const data: unknown = JSON.parse(
      await readFile(getTipLedgerPath(guildId), "utf8"),
    );
    if (
      !Array.isArray(data) ||
      data.some(
        (record: TipRecord) =>
          record?.guildId !== guildId ||
          !record.id ||
          !record.fromUser?.id ||
          !record.toUser?.id ||
          !Number.isSafeInteger(record.amount) ||
          record.amount <= 0 ||
          !Number.isFinite(getTipDateMilliseconds(record.tipDate)) ||
          !["pending", "confirmed", "rejected", "uncertain"].includes(
            record.status,
          ),
      )
    )
      throw new Error(
        "Tip ledger is invalid; ask an administrator to repair it.",
      );
    return data as TipRecord[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

/**
 * Atomically replaces a guild ledger using a temporary file in the same directory.
 * @param guildId Guild whose ledger is being persisted.
 * @param records Complete audit history, mutated only under the shared spreadsheet queue.
 * @returns Resolves once the temporary file has replaced the ledger.
 * @throws When directory creation, writing or atomic replacement fails.
 */
const writeTipLedger = async (
  guildId: string,
  records: TipRecord[],
): Promise<void> => {
  const path = getTipLedgerPath(guildId);
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(records, null, 2), "utf8");
  await rename(temporaryPath, path);
};

/**
 * Transfers shares and persists each durable outcome under the shared spreadsheet queue.
 * @param guildId Guild whose worksheet and ledger own the transfer.
 * @param id Originating interaction ID, used to reject duplicate processing.
 * @param fromUser Sender's current Discord and guild identity snapshot.
 * @param toUser Recipient's current Discord and guild identity snapshot.
 * @param amount Positive whole zeny amount to transfer from available shares.
 * @returns Verified Combined balances after confirming the ledger; stale or missing balances are null.
 * @throws For self-tips, duplicate interactions, unresolved prior tips, invalid sheet data,
 * insufficient shares, persistence failures or unconfirmed Sheets writes.
 * Pending or uncertain ledger entries require administrator reconciliation before another tip.
 * The sender must have a payout row; missing recipient rows are created in the guild and Combined sheets.
 */
export const giveTip = async (
  guildId: string,
  id: string,
  fromUser: TipUser,
  toUser: TipUser,
  amount: number,
): Promise<TipBalances> => {
  if (fromUser.id === toUser.id) throw new Error("You cannot tip yourself.");
  const recordIdentities = async (): Promise<void> => {
    try {
      await updatePayoutIdentities(guildId, [
        { userId: fromUser.id, discordTag: fromUser.discordTag },
        { userId: toUser.id, discordTag: toUser.discordTag },
      ]);
    } catch (error) {
      logger.warn("Could not record payout identities:", error);
    }
  };
  let records: TipRecord[] = [];
  const entry: TipRecord = {
    id,
    guildId,
    fromUser,
    toUser,
    amount,
    tipDate: formatTipTimestamp(Date.now()),
    status: "pending",
  };
  return transferPayoutTip(
    guildId,
    fromUser.discordTag,
    toUser.discordTag,
    amount,
    id,
    async (status) => {
      if (status === "pending") {
        records = await readTipLedger(guildId);
        if (
          records.some(
            (record) =>
              record.status === "pending" || record.status === "uncertain",
          )
        )
          throw new Error(
            "An earlier tip is unconfirmed. Ask an administrator to resolve the ledger before giving another tip.",
          );
        if (records.some((record) => record.id === id))
          throw new Error(
            "This tip has already been processed; it will not be repeated.",
          );
        entry.tipDate = formatTipTimestamp(Date.now());
        records.push(entry);
      }
      entry.status = status;
      await writeTipLedger(guildId, records);
      if (status === "pending") await recordIdentities();
    },
    {
      userId: toUser.id,
      displayName: toUser.displayName,
      discordTag: toUser.discordTag,
    },
  );
};

/**
 * Selects confirmed sent and received tips without mutating the original history.
 * @param records Validated audit records from one guild ledger.
 * @param userId Discord user ID matched against both sender and recipient.
 * @param filter Supported day range or all; defaults to the last 30 days.
 * @param sort Date direction; asc is oldest first, otherwise newest first.
 * @param now Current Unix timestamp in milliseconds, used for the inclusive date window.
 * @returns Filtered copy sorted by UTC tip date, excluding future and unconfirmed records.
 * @throws When the requested filter is unsupported.
 */
export const selectTips = (
  records: readonly TipRecord[],
  userId: string,
  filter = "30",
  sort = "desc",
  now = Date.now(),
): TipRecord[] => {
  const days = tipFilterChoices.find(
    (choice) => choice.value === filter,
  )?.value;
  if (!days) throw new Error("Invalid tip filter.");
  const cutoff = days === "all" ? -Infinity : now - Number(days) * 86_400_000;
  return records
    .filter(
      (record) =>
        record.status === "confirmed" &&
        (record.fromUser.id === userId || record.toUser.id === userId) &&
        getTipDateMilliseconds(record.tipDate) >= cutoff &&
        getTipDateMilliseconds(record.tipDate) <= now,
    )
    .sort(
      (first, second) =>
        (getTipDateMilliseconds(first.tipDate) -
          getTipDateMilliseconds(second.tipDate)) *
        (sort === "asc" ? 1 : -1),
    );
};
