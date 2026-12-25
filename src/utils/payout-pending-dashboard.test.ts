import { describe, expect, it } from "@jest/globals";
import type { sheets_v4 } from "googleapis";
import {
  PENDING_SHARE_COLOR,
  PAYOUT_EXPORT_METADATA_KEY,
} from "../constants/payout-sheet-export.js";
import { readPendingPayoutShareAmount } from "./payout-sheet-export.js";

const cell = (value: string): sheets_v4.Schema$CellData => ({
  effectiveValue: { stringValue: value },
});

const spreadsheet = (amountColor = PENDING_SHARE_COLOR) => {
  const rows: sheets_v4.Schema$CellData[][] = Array.from(
    { length: 10 },
    () => [],
  );
  rows[4]![5] = cell("Run");
  rows[4]![6] = cell("Unclaimed");
  rows[8]![0] = cell("Name");
  rows[8]![2] = cell("Discord");
  rows[9]![2] = cell("@alice");
  rows[9]![5] = {
    userEnteredValue: { formulaValue: "=1+2" },
    effectiveValue: { numberValue: 125_000 },
    effectiveFormat: { backgroundColor: amountColor },
  };
  return {
    sheets: [
      {
        properties: { title: "Guild 2026", sheetId: 12 },
        developerMetadata: [
          {
            metadataKey: PAYOUT_EXPORT_METADATA_KEY,
            metadataValue: "export-1",
            location: {
              dimensionRange: {
                sheetId: 12,
                dimension: "COLUMNS",
                startIndex: 5,
                endIndex: 6,
              },
            },
          },
        ],
        data: [
          {
            startRow: 0,
            startColumn: 0,
            rowData: rows.map((values) => ({ values })),
          },
        ],
      },
    ],
  } satisfies sheets_v4.Schema$Spreadsheet;
};

describe("dashboard pending shares", () => {
  it("reads the evaluated amount from the exact linked pending column", () => {
    expect(
      readPendingPayoutShareAmount(
        spreadsheet(),
        "Guild 2026",
        "export-1",
        "alice",
      ),
    ).toBe(125_000);
  });

  it("does not report a share for a finalized cell or another member", () => {
    const ready = spreadsheet({ red: 1, green: 217 / 255, blue: 102 / 255 });
    expect(
      readPendingPayoutShareAmount(ready, "Guild 2026", "export-1", "alice"),
    ).toBeNull();
    expect(
      readPendingPayoutShareAmount(
        spreadsheet(),
        "Guild 2026",
        "export-1",
        "bob",
      ),
    ).toBeNull();
  });
});
