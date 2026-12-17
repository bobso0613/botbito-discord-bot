import { describe, expect, it } from "@jest/globals";
import type { sheets_v4 } from "googleapis";
import {
  assertNativePayoutSummaries,
  hasNativePayoutSummaries,
  nativePayoutFormula,
  NATIVE_PAYOUT_METADATA_KEY,
  NATIVE_PAYOUT_SOURCE_METADATA_KEY,
  withNativePayoutSummaries,
} from "./payout-native-summaries.js";
import {
  planPayoutSheetExport,
  planPayoutSheetFinalization,
  planPayoutShareRelease,
  planPayoutTip,
  PENDING_SHARE_COLOR,
  READY_SHARE_COLOR,
  PAYOUT_EXPORT_METADATA_KEY,
} from "./payout-sheet-export.js";

const text = (value: string): sheets_v4.Schema$CellData => ({
  userEnteredValue: { stringValue: value },
});
const formula = (value: string): sheets_v4.Schema$CellData => ({
  userEnteredValue: { formulaValue: value },
});
const fixture = (): sheets_v4.Schema$Spreadsheet => {
  const rows: sheets_v4.Schema$RowData[] = Array.from({ length: 10 }, () => ({ values: [] }));
  rows[4]!.values![6] = { ...text("ET 12/08"), note: "run-one" };
  rows[4]!.values![7] = text("Unclaimed");
  rows[8]!.values = [
    text("Name"), {}, text("Discord"), {}, {}, {}, {}, {}, {},
    text("Share Total"), text("Pending"), text("Share Ready"), text("Distributed"),
  ];
  rows[9]!.values = [
    text("Alice"), text("Y"), text("@alice"), {}, {},
    { userEnteredValue: { numberValue: 100 }, effectiveValue: { numberValue: 100 }, userEnteredFormat: { backgroundColor: READY_SHARE_COLOR } },
    { ...formula("=(G$6-G$8)/1"), effectiveValue: { numberValue: 200 }, userEnteredFormat: { backgroundColor: PENDING_SHARE_COLOR } },
    {}, {}, formula("=SUM(F10:H10)"), formula("=SUM(G10)"),
    formula("=SUM(F10)"), formula("=0-H10"),
  ];
  return {
    sheets: [{
      properties: { title: "Guild", sheetId: 1, gridProperties: { rowCount: 20, columnCount: 15 } },
      data: [{ rowData: rows }],
      developerMetadata: [
        { metadataKey: NATIVE_PAYOUT_METADATA_KEY, metadataValue: '{"startColumn":4,"endOffset":1}', location: { sheetId: 1 } },
        { metadataKey: NATIVE_PAYOUT_SOURCE_METADATA_KEY, metadataValue: "start",
          location: { dimensionRange: { sheetId: 1, dimension: "COLUMNS", startIndex: 4, endIndex: 5 } } },
        { metadataKey: PAYOUT_EXPORT_METADATA_KEY, metadataValue: "run-one", location: { dimensionRange: { sheetId: 1, dimension: "COLUMNS", startIndex: 6, endIndex: 7 } } },
      ],
    }, {
      properties: { title: "Combined", sheetId: 2, gridProperties: { rowCount: 20, columnCount: 4 } },
      data: [{ rowData: [
        { values: [] }, { values: [text("Discord")] },
        { values: [text("@alice"), formula("=VLOOKUP(A3,'Guild'!$C$10:$M$20,9,FALSE)")] },
      ] }],
    }],
  };
};
const formulas = (requests: sheets_v4.Schema$Request[]) =>
  requests.flatMap((request) => {
    const update = request.updateCells;
    const value = update?.rows?.[0]?.values?.[0]?.userEnteredValue?.formulaValue;
    return value ? [{ row: update!.start!.rowIndex, column: update!.start!.columnIndex, value }] : [];
  });

describe("native payout summaries", () => {
  it("validates and maintains a Revolving Fund row without a Discord identity", () => {
    const spreadsheet = fixture();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows.push({ values: [
      text("Revolving Fund"), {}, {}, {}, {},
      { userEnteredValue: { numberValue: 25 }, effectiveValue: { numberValue: 25 }, userEnteredFormat: { backgroundColor: READY_SHARE_COLOR } },
      {}, {}, {}, {}, formula("=0"), formula("=SUM(F11)"), formula("=0-H11"),
    ] });
    expect(() => assertNativePayoutSummaries(spreadsheet)).not.toThrow();
    const requests = withNativePayoutSummaries(spreadsheet, [{
      repeatCell: {
        range: { sheetId: 1, startRowIndex: 10, endRowIndex: 11, startColumnIndex: 5, endColumnIndex: 6 },
        cell: { userEnteredFormat: { backgroundColor: PENDING_SHARE_COLOR } },
        fields: "userEnteredFormat",
      },
    }]);
    expect(formulas(requests)).toEqual(expect.arrayContaining([
      { row: 10, column: 10, value: "=SUM(F11)" },
      { row: 10, column: 11, value: "=0" },
    ]));
    rows[10]!.values![11] = formula("=sumByColor(...)");
    expect(() => assertNativePayoutSummaries(spreadsheet)).toThrow("stale");
    rows[10]!.values![2] = text("@fund");
    expect(() => assertNativePayoutSummaries(spreadsheet)).toThrow("blank Discord");
  });

  it("compresses disjoint ranges and retains zero-minus-Unclaimed", () => {
    expect(nativePayoutFormula([4, 5, 6, 10], 10)).toBe("=SUM(E11:G11,K11)");
    expect(nativePayoutFormula([], 10, 127)).toBe("=0-DX11");
  });
  it("requires explicit migration and refuses stale membership or numeric text", () => {
    const spreadsheet = fixture();
    expect(hasNativePayoutSummaries(spreadsheet, "Guild")).toBe(true);
    expect(() => assertNativePayoutSummaries(spreadsheet)).not.toThrow();
    const row = spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    row[10] = formula("=0");
    expect(() => assertNativePayoutSummaries(spreadsheet)).toThrow("stale");
    row[10] = formula("=SUM(G10)");
    row[5]!.effectiveValue = { stringValue: "100" };
    expect(() => assertNativePayoutSummaries(spreadsheet)).toThrow("not an evaluated number");
    spreadsheet.sheets![0]!.developerMetadata = [];
    expect(withNativePayoutSummaries(spreadsheet, [])).toEqual([]);
  });
  it("updates native totals atomically with partial releases including negative remainders", () => {
    const spreadsheet = fixture();
    const plan = planPayoutShareRelease(spreadsheet, "Guild", "alice", 40);
    const updates = withNativePayoutSummaries(spreadsheet, plan.updates);
    expect(updates.some((request) => request.insertDimension || request.deleteDimension)).toBe(false);
    expect(formulas(updates)).toEqual(expect.arrayContaining([
      { row: 9, column: 10, value: "=SUM(G10)" },
      { row: 9, column: 11, value: "=SUM(H10)" },
      { row: 9, column: 12, value: "=SUM(F10)-H10" },
    ]));
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![5]!.effectiveValue = { numberValue: -100 };
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![5]!.userEnteredValue = { numberValue: -100 };
    const negative = planPayoutShareRelease(spreadsheet, "Guild", "alice", -40);
    expect(negative.remainingUnclaimed).toBe(-60);
    expect(formulas(withNativePayoutSummaries(spreadsheet, negative.updates)))
      .toContainEqual({ row: 9, column: 12, value: "=SUM(F10)-H10" });
  });
  it("finalizes without artificial columns and regenerates shifted cancellation totals", () => {
    const ready = planPayoutSheetFinalization(fixture(), "Guild", "run-one", "ready");
    expect(ready.some((request) => request.insertDimension || request.deleteDimension)).toBe(false);
    expect(formulas(ready)).toContainEqual({ row: 9, column: 11, value: "=SUM(F10:G10)" });
    const cancelled = planPayoutSheetFinalization(fixture(), "Guild", "run-one", "cancelled");
    expect(cancelled.filter((request) => request.deleteDimension)).toHaveLength(1);
    expect(formulas(cancelled)).toEqual(expect.arrayContaining([
      { row: 9, column: 9, value: "=0" },
      { row: 9, column: 10, value: "=SUM(F10)" },
      { row: 9, column: 11, value: "=0-G10" },
    ]));
  });
  it("creates participant summaries after real run/spacer insertion", () => {
    const requests = planPayoutSheetExport(fixture(), "Guild", {
      identifier: "run-two", title: "ET 12/09", vendor: "Vendor",
      mode: "create", status: "pending", createIfMissing: true,
      userIds: ["alice-id", "bob-id"],
      members: [
        { userId: "alice-id", displayName: "Alice", discordTag: "alice" },
        { userId: "bob-id", displayName: "Bob", discordTag: "bob" },
      ],
    });
    expect(formulas(requests)).toEqual(expect.arrayContaining([
      { row: 9, column: 12, value: "=SUM(G10:H10)" },
      { row: 10, column: 12, value: "=SUM(H11)" },
      { row: 10, column: 13, value: "=0" },
      { row: 10, column: 14, value: "=0-J11" },
    ]));
  });
  it("plans tips to new rows without copying the sender's colored memberships", () => {
    const spreadsheet = fixture();
    const plan = planPayoutTip(spreadsheet, "Guild", "alice", "bob", 40,
      { userId: "bob-id", displayName: "Bob", discordTag: "bob" });
    const requests = withNativePayoutSummaries(spreadsheet, [
      ...plan.rowUpdates, ...plan.sender.updates, ...plan.recipientUpdates,
    ]);
    expect(formulas(requests)).toEqual(expect.arrayContaining([
      { row: 10, column: 10, value: "=0" },
      { row: 10, column: 11, value: "=SUM(H11)" },
      { row: 10, column: 12, value: "=0-H11" },
    ]));
  });
  it.each([
    "=SUM(F10,,G10)",
    "=SUM(F10:G11)",
    `=SUM(${"F".repeat(20_000)}!)`,
  ])("rejects malformed native formula templates before adding a tip recipient", (value) => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![9] = formula(value);
    expect(() => planPayoutTip(
      spreadsheet, "Guild", "alice", "bob", 40,
      { userId: "bob-id", displayName: "Bob", discordTag: "bob" },
    )).toThrow("Guild template");
  });
  it("rejects conditional status colors instead of generating inconsistent totals", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![5]!.effectiveFormat = {
      backgroundColor: PENDING_SHARE_COLOR,
    };
    expect(() => assertNativePayoutSummaries(spreadsheet)).toThrow("Conditional fills");
  });
  it("refuses a source anchor shifted by a manual insertion before the source block", () => {
    const spreadsheet = fixture();
    const anchor = spreadsheet.sheets![0]!.developerMetadata![1]!.location!.dimensionRange!;
    anchor.startIndex = 5;
    anchor.endIndex = 6;
    expect(() => assertNativePayoutSummaries(spreadsheet)).toThrow("anchor moved");
  });
  it("rejects dormant conditional rules before they can change status membership", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.conditionalFormats = [{
      ranges: [{ sheetId: 1, startRowIndex: 9, endRowIndex: 10, startColumnIndex: 5, endColumnIndex: 6 }],
    }];
    expect(() => assertNativePayoutSummaries(spreadsheet)).toThrow("Conditional formatting");
  });
  it("reanchors a bot-controlled deletion at the first source column atomically", () => {
    const spreadsheet = fixture();
    const requests = withNativePayoutSummaries(spreadsheet, [{
      deleteDimension: {
        range: { sheetId: 1, dimension: "COLUMNS", startIndex: 4, endIndex: 5 },
      },
    }]);
    expect(requests[0]!.deleteDeveloperMetadata).toBeDefined();
    expect(requests[1]!.deleteDimension).toBeDefined();
    expect(requests.at(-1)!.createDeveloperMetadata!.developerMetadata!.location!.dimensionRange)
      .toMatchObject({ startIndex: 4, endIndex: 5 });
    expect(formulas(requests)).toContainEqual({ row: 9, column: 11, value: "=0-G10" });
  });
});
