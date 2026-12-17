import type { SheetRow } from "../types/google-sheets.js";
import type { sheets_v4 } from "googleapis";
import type { PayoutSheetGrid } from "../types/payout-sheet-export.js";

/** Converts a zero-based column index to an A1 column label. */
export const payoutColumnLabel = (index: number): string => {
  let number = index + 1;
  let label = "";
  while (number > 0) {
    number -= 1;
    label = String.fromCodePoint(65 + (number % 26)) + label;
    number = Math.floor(number / 26);
  }
  return label;
};

/** Reads evaluated or literal text without treating numeric financial cells as identities. */
export const payoutCellText = (cell?: sheets_v4.Schema$CellData): string =>
  String(cell?.effectiveValue?.stringValue ?? cell?.userEnteredValue?.stringValue ?? "");

/** Locates the unique row-5 Unclaimed boundary after the run area beginning at F. */
export const findUnclaimedColumn = (cells: sheets_v4.Schema$CellData[]): number => {
  const matches = cells.flatMap((cell, index) =>
    payoutCellText(cell).trim().toLowerCase() === "unclaimed" ? [index] : [],
  );
  if (matches.length !== 1 || matches[0]! <= 5) {
    throw new Error("Expected exactly one Unclaimed header after column F in row 5.");
  }
  return matches[0]!;
};

/** Assembles absolute cell coordinates from Sheets API grid-data blocks. */
export const sheetGrid = (sheet: sheets_v4.Schema$Sheet): PayoutSheetGrid => {
  const rows: PayoutSheetGrid = [];
  for (const data of sheet.data ?? []) {
    for (const [offset, row] of (data.rowData ?? []).entries()) {
      const index = (data.startRow ?? 0) + offset;
      rows[index] ??= [];
      for (const [column, cell] of (row.values ?? []).entries()) {
        rows[index]![(data.startColumn ?? 0) + column] = cell ?? {};
      }
    }
  }
  return rows;
};

export const parseZeny = (value: string | undefined): number => {
  if (!value) return 0;

  const amount = Number(value.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(amount) ? amount : 0;
};

export const findGuildStartColumn = (
  headerRow: SheetRow,
  guildId: string,
): number => headerRow.findIndex((value) => value.trim() === guildId);

export const findPayoutRow = (
  rows: SheetRow[],
  discordTag: string,
): SheetRow | undefined => {
  const playerTags = new Set([
    discordTag.toLocaleLowerCase(),
    `@${discordTag}`.toLocaleLowerCase(),
  ]);

  return rows.find((row) => playerTags.has(row[0]?.trim().toLocaleLowerCase()));
};
