import { PAYOUT_HEADERS } from "../constants/index.js";
import {
  TIP_BALANCE_READ_ATTEMPTS,
  TIP_BALANCE_READ_INTERVAL_MS,
} from "../constants/tip.js";
import type {
  PayoutAmount,
  PayoutDetails,
  PayoutLookup,
  PayoutSort,
  PayoutSortDirection,
  PayoutSummary,
} from "../types/payout.js";
import {
  findGuildStartColumn,
  findPayoutRow,
  parseZeny,
} from "../utils/payout-sheet.js";
import { PayoutFinalizationAmountsNotReadyError } from "../utils/payout-sheet-export.js";
import { sortPayouts } from "../utils/payout-summary.js";
import { readCombinedPayoutSheetRows } from "./google-sheets.service.js";
import { normalizePayoutTag } from "../utils/payout-identity.js";

export type {
  PayoutAmount,
  PayoutDetails,
  PayoutLookup,
  PayoutSummary,
  PayoutSort,
  PayoutSortDirection,
  ShareReadyPayout,
} from "../types/payout.js";

const parseAvailablePayout = (value: string | undefined): number => {
  if (/^(?:#|loading\b)/i.test(value?.trim() ?? ""))
    throw new PayoutFinalizationAmountsNotReadyError(
      "Payout totals are unavailable while Google Sheets recalculates or reports an error.",
    );
  return parseZeny(value);
};

/**
 * Gets a member's payout balances for the guild where they invoked the command.
 * @param lookup - The calling guild and Discord tag used to find the sheet row.
 */
export const getPayoutDetails = async (
  lookup: PayoutLookup,
): Promise<PayoutDetails> => {
  const rows = await readCombinedPayoutSheetRows();
  const [guildRow = [], statusRow = [], ...playerRows] = rows;
  const guildStartColumn = findGuildStartColumn(guildRow, lookup.guildId);
  const tags = [
    ...(lookup.discordTag ? [lookup.discordTag] : []),
    ...(lookup.discordTags ?? []),
  ].map(normalizePayoutTag).filter(Boolean);
  if (!tags.length) throw new Error("At least one payout Discord tag is required.");
  const normalizedTags = new Set(tags);
  const matchingRows = playerRows.filter((row) =>
    normalizedTags.has(normalizePayoutTag(row[0] ?? "")),
  );
  const payoutRows =
    lookup.discordTags === undefined
      ? matchingRows.slice(0, 1)
      : matchingRows.filter(
          (row, index, rows) =>
            rows.findIndex(
              (candidate) =>
                normalizePayoutTag(candidate[0] ?? "") ===
                normalizePayoutTag(row[0] ?? ""),
            ) === index,
        );

  const payoutValues = PAYOUT_HEADERS.map((header) => {
    if (guildStartColumn === -1 || !payoutRows.length) return 0;
    const statusColumn = statusRow.findIndex(
      (value, index) => index >= guildStartColumn && value.trim() === header,
    );
    return payoutRows.reduce(
      (total, payoutRow) => total + parseAvailablePayout(payoutRow[statusColumn]),
      0,
    );
  });

  return {
    pending: payoutValues[0],
    shareReady: payoutValues[1],
    distributed: payoutValues[2],
    currency: "z",
  };
};

/**
 * Reads a verified numeric Share Ready cell without treating missing data as zero.
 * @param lookup Guild and Discord tag whose Combined balance is required.
 * @returns Evaluated Share Ready amount, including a genuine zero balance.
 * @throws When the guild, member, header or numeric cell is missing or invalid.
 */
export const getClaimablePayoutBalance = async (
  lookup: PayoutLookup,
): Promise<number> => {
  if (!lookup.discordTag) {
    throw new Error("A single payout Discord tag is required.");
  }
  const [guildRow = [], statusRow = [], ...playerRows] =
    await readCombinedPayoutSheetRows();
  const start = findGuildStartColumn(guildRow, lookup.guildId);
  const next = guildRow.findIndex(
    (value, index) => index > start && value.trim() !== "",
  );
  const end = next < 0 ? statusRow.length : next;
  const column = statusRow.findIndex(
    (value, index) =>
      index >= start && index < end && value.trim() === "Share Ready",
  );
  const row = findPayoutRow(playerRows, lookup.discordTag);
  const value = row?.[column]
    ?.trim()
    .replaceAll(",", "")
    .replace(/z$/i, "")
    .trim();
  const amount = Number(value);
  if (start < 0 || column < 0 || !row || !value || !Number.isFinite(amount))
    throw new Error(
      "The Combined claimable balance is missing or not an evaluated number.",
    );
  return amount;
};

/**
 * Polls Combined until it matches a verified guild worksheet balance.
 * @param lookup Guild and member whose Combined balance should be checked.
 * @param expected Verified worksheet Share Ready total, allowing one zeny of rounding.
 * @param attempts Remaining balance reads, defaulting to eight.
 * @param interval Delay between reads; migrated native worksheets use a shorter interval.
 * @returns Recalculated balance, or null when reads fail or remain stale after eight attempts.
 */
export const getVerifiedClaimablePayout = async (
  lookup: PayoutLookup,
  expected: number,
  attempts = TIP_BALANCE_READ_ATTEMPTS,
  interval = TIP_BALANCE_READ_INTERVAL_MS,
): Promise<number | null> => {
  const amount = await getClaimablePayoutBalance(lookup).catch(() => null);
  if (amount != null && Math.abs(amount - expected) <= 1) return amount;
  if (attempts <= 1) return null;
  await new Promise((resolve) =>
    setTimeout(resolve, interval),
  );
  return getVerifiedClaimablePayout(lookup, expected, attempts - 1, interval);
};

/**
 * Lists all non-zero payouts for a guild for the selected amount and calculates their total.
 * @param guildId - The Discord guild ID that identifies the payout column group.
 * @param amount - The payout amount to list.
 * @param sortBy - The field used to sort payouts.
 * @param direction - The sort direction.
 */
export const getPayoutSummary = async (
  guildId: string,
  amount: PayoutAmount = "shareReady",
  sortBy: PayoutSort = "amount",
  direction: PayoutSortDirection = "desc",
): Promise<PayoutSummary> => {
  const rows = await readCombinedPayoutSheetRows();
  const [guildRow = [], statusRow = [], ...playerRows] = rows;
  const guildStartColumn = findGuildStartColumn(guildRow, guildId);
  const payoutColumn = statusRow.findIndex(
    (value, index) =>
      index >= guildStartColumn &&
      value.trim() ===
        (
          {
            pending: "Pending",
            shareReady: "Share Ready",
            distributed: "Distributed",
          } satisfies Record<PayoutAmount, string>
        )[amount],
  );
  const payouts =
    payoutColumn === -1
      ? []
      : playerRows
          .filter((row) => Boolean(row[0]?.trim()))
          .map((row) => ({
            displayName: row[0]?.trim(),
            discordTag: row[0]?.trim(),
            amount: parseAvailablePayout(row[payoutColumn]),
          }))
          .filter(
            (
              payout,
            ): payout is {
              displayName: string;
              discordTag: string;
              amount: number;
            } => Boolean(payout.discordTag) && payout.amount !== 0,
          );

  const sortedPayouts = sortPayouts(payouts, sortBy, direction);

  return {
    amount,
    payouts: sortedPayouts,
    total: payouts.reduce((total, payout) => total + payout.amount, 0),
    currency: "z",
  };
};
