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
import { sortPayouts } from "../utils/payout-summary.js";
import { readCombinedPayoutSheetRows } from "./google-sheets.service.js";

export type {
  PayoutAmount,
  PayoutDetails,
  PayoutLookup,
  PayoutSummary,
  PayoutSort,
  PayoutSortDirection,
  ShareReadyPayout,
} from "../types/payout.js";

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
  const payoutRow = findPayoutRow(playerRows, lookup.discordTag);

  const payoutValues = PAYOUT_HEADERS.map((header) => {
    if (guildStartColumn === -1 || !payoutRow) return 0;

    const statusColumn = statusRow.findIndex(
      (value, index) => index >= guildStartColumn && value.trim() === header,
    );
    return parseZeny(payoutRow[statusColumn]);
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
 * @returns Recalculated balance, or null when reads fail or remain stale after eight attempts.
 */
export const getVerifiedClaimablePayout = async (
  lookup: PayoutLookup,
  expected: number,
  attempts = TIP_BALANCE_READ_ATTEMPTS,
): Promise<number | null> => {
  const amount = await getClaimablePayoutBalance(lookup).catch(() => null);
  if (amount != null && Math.abs(amount - expected) <= 1) return amount;
  if (attempts <= 1) return null;
  await new Promise((resolve) =>
    setTimeout(resolve, TIP_BALANCE_READ_INTERVAL_MS),
  );
  return getVerifiedClaimablePayout(lookup, expected, attempts - 1);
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
          .map((row) => ({
            displayName: row[0]?.trim(),
            discordTag: row[0]?.trim(),
            amount: parseZeny(row[payoutColumn]),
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
