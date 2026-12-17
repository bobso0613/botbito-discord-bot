import { describe, expect, it } from "@jest/globals";
import type { sheets_v4 } from "googleapis";
import type {
  PayoutSheetMember,
  PayoutSheetSnapshot,
} from "../types/payout-sheet-export.js";
import {
  buildPendingShareCell,
  findUnclaimedColumn,
  hasPendingColor,
  payoutCellText,
  payoutColumnLabel,
  validatePendingShareCell,
  assertPayoutFinalizationColumnRemoved,
  planPayoutSheetFinalization,
  planPayoutShareRelease,
  planPayoutTip,
  assertPayoutTipRecipientRows,
  getPayoutFinalizationColumnName,
  readPayoutFinalizationShareAmounts,
  readPayoutFinalizationTotals,
  readPayoutCombinedShareReadyAmounts,
  readPayoutReleaseCombinedBalances,
  readPayoutWorksheetClaimable,
  planPayoutColumnLink,
  isPayoutSnapshotApplied,
  requiresPayoutIdentityMigration,
  planPayoutSheetExport,
  PAYOUT_EXPORT_METADATA_KEY,
  PENDING_SHARE_COLOR,
  READY_SHARE_COLOR,
  NO_SHARE_COLOR,
  assertPayoutFinalizationShareColors,
  assertPayoutReleaseChanges,
  hasPayoutReleaseTemporaryColumn,
  PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY,
  PAYOUT_RELEASE_DELETION_KEY,
  hasPayoutReleaseDeletionMarker,
  planCompletedPayoutColumns,
} from "./payout-sheet-export.js";

const text = (value: string): sheets_v4.Schema$CellData => ({
  userEnteredValue: { stringValue: value },
});
const formula = (value: string): sheets_v4.Schema$CellData => ({
  userEnteredValue: { formulaValue: value },
});

describe("payout share release", () => {
  const ready = (amount: number): sheets_v4.Schema$CellData => ({
    userEnteredValue: { numberValue: amount },
    effectiveValue: { numberValue: amount },
    userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
  });
  const fixture = () => {
    const sheet = buildSpreadsheet();
    const cells = sheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[5] = ready(100);
    cells[6] = ready(200);
    cells[7] = ready(300);
    return sheet;
  };
  it("marks runs green and clears unclaimed for all", () => {
    const plan = planPayoutShareRelease(fixture(), "FSN 2026", "alice", "all");
    expect(plan.updates).toHaveLength(3);
    expect(
      plan.updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredFormat!
        .backgroundColor,
    ).toEqual(NO_SHARE_COLOR);
    expect(
      plan.updates[2]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toBeUndefined();
    expect(plan.insert.insertDimension!.range!.startIndex).toBe(7);
  });
  it("deducts a numeric amount from unclaimed without touching run shares", () => {
    const plan = planPayoutShareRelease(fixture(), "FSN 2026", "alice", 100);
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]!.updateCells!.start!.columnIndex).toBe(7);
    expect(
      plan.updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ numberValue: 200 });
    expect(() =>
      planPayoutShareRelease(fixture(), "FSN 2026", "alice", 301),
    ).toThrow("Unclaimed is insufficient");
  });
  it("releases 300,000 from unclaimed while leaving Bonnie's run shares yellow", () => {
    const sheet = fixture();
    const rows = sheet.sheets![0]!.data![0]!.rowData!;
    rows[4]!.values![7] = {};
    rows[4]!.values![8] = text("Unclaimed");
    const cells = rows[9]!.values!;
    cells[5] = ready(300_000);
    cells[6] = ready(16_024_389);
    cells[7] = ready(-6_666_667);
    cells[8] = {
      ...ready(55_000_000),
      userEnteredValue: { formulaValue: "=55000000" },
    };
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", 300_000);
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]!.updateCells!.start!.columnIndex).toBe(8);
    expect(
      plan.updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(55000000)-300000" });
    expect(plan.remainingUnclaimed).toBe(54_700_000);
    expect(plan.released).toBe(300_000);
  });
  it("clears unclaimed when the numeric payment exhausts it", () => {
    const cleared = planPayoutShareRelease(fixture(), "FSN 2026", "alice", 300);
    expect(cleared.updates).toHaveLength(1);
    expect(
      cleared.updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toBeUndefined();
  });
  it("consolidates ready runs into Unclaimed for a partial numeric release", () => {
    const sheet = fixture();
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = {
      effectiveFormat: { backgroundColor: { red: 1, green: 1, blue: 1 } },
    };
    const partial = planPayoutShareRelease(sheet, "FSN 2026", "alice", 100);
    expect(
      partial.updates.map((request) => request.updateCells!.start!.columnIndex),
    ).toEqual([5, 6, 7]);
    expect(
      partial.updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredFormat!
        .backgroundColor,
    ).toEqual(NO_SHARE_COLOR);
    expect(partial.updates[2]!.updateCells!.rows![0]!.values![0]).toMatchObject(
      {
        userEnteredValue: { formulaValue: "=(F10+G10)-100" },
        userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
      },
    );
    expect(partial.remainingUnclaimed).toBe(200);
    expect(partial.released).toBe(100);
    expect(
      planPayoutShareRelease(sheet, "FSN 2026", "alice", 300).updates,
    ).toHaveLength(2);
    expect(() =>
      planPayoutShareRelease(sheet, "FSN 2026", "alice", 301),
    ).toThrow("insufficient");
  });
  it("replaces a zero-valued Unclaimed formula when consolidating runs", () => {
    const sheet = fixture();
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = {
      userEnteredValue: { formulaValue: "=0" },
      effectiveValue: { numberValue: 0 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", 100);
    expect(
      plan.updates[2]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(F10+G10)-100" });
  });
  it("includes negative yellow adjustments and excludes other colors from the formula", () => {
    const sheet = fixture();
    const rows = sheet.sheets![0]!.data![0]!.rowData!;
    rows[4]!.values![7] = {};
    rows[4]!.values![8] = text("Unclaimed");
    rows[9]!.values![5] = ready(300);
    rows[9]!.values![6] = ready(-100);
    rows[9]!.values![7] = {
      ...ready(500),
      userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
    };
    rows[9]!.values![8] = {};
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", 50);
    expect(
      plan.updates.map((request) => request.updateCells!.start!.columnIndex),
    ).toEqual([5, 6, 8]);
    expect(
      plan.updates[2]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(F10+G10)-50" });
    expect(plan.remainingUnclaimed).toBe(150);
  });
  it("clears a zero unclaimed value when releasing the ready runs", () => {
    const sheet = fixture();
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = ready(0);
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", 300);
    expect(
      plan.updates.map((request) => request.updateCells!.start!.columnIndex),
    ).toEqual([5, 6, 7]);
    expect(
      plan.updates[2]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toBeUndefined();
  });
  it("rejects numeric releases against a negative unclaimed balance", () => {
    const sheet = fixture();
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = ready(-100);
    expect(() =>
      planPayoutShareRelease(sheet, "FSN 2026", "alice", 100),
    ).toThrow("Unclaimed is insufficient");
  });
  it("rejects zero releases even when Unclaimed is empty", () => {
    const sheet = fixture();
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = {};
    expect(() => planPayoutShareRelease(sheet, "FSN 2026", "alice", 0)).toThrow(
      "nonzero whole zeny",
    );
  });
  it("releases negative Unclaimed only within its balance", () => {
    const sheet = fixture();
    const cell = (sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] =
      ready(-100));
    cell.userEnteredValue = { formulaValue: "=-100" };
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", -40);
    expect(plan.remainingUnclaimed).toBe(-60);
    expect(
      plan.updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(-100)-(-40)" });
    expect(() =>
      planPayoutShareRelease(sheet, "FSN 2026", "alice", -101),
    ).toThrow("insufficient");
    expect(() =>
      planPayoutShareRelease(fixture(), "FSN 2026", "alice", -1),
    ).toThrow("insufficient");
  });
  it("consolidates negative ready runs for a partial negative release", () => {
    const sheet = fixture();
    const cells = sheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[5] = ready(-100);
    cells[6] = ready(-200);
    cells[7] = {};
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", -100);
    expect(plan.remainingUnclaimed).toBe(-200);
    expect(
      plan.updates[2]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(F10+G10)-(-100)" });
    expect(() =>
      planPayoutShareRelease(sheet, "FSN 2026", "alice", -301),
    ).toThrow("insufficient");
    expect(() => planPayoutShareRelease(sheet, "FSN 2026", "alice", 1)).toThrow(
      "insufficient",
    );
  });
  it("does not validate untouched run cells when unclaimed covers the payment", () => {
    const sheet = fixture();
    const cell = sheet.sheets![0]!.data![0]!.rowData![9]!.values![5]!;
    cell.effectiveFormat = { backgroundColor: READY_SHARE_COLOR };
    cell.userEnteredFormat = { backgroundColor: NO_SHARE_COLOR };
    expect(
      planPayoutShareRelease(sheet, "FSN 2026", "alice", 100).updates,
    ).toHaveLength(1);
    expect(() =>
      planPayoutShareRelease(sheet, "FSN 2026", "alice", "all"),
    ).toThrow("formatting");
  });
  it.each([
    ["empty", {}],
    [
      "text",
      {
        userEnteredValue: { stringValue: "not a number" },
        effectiveValue: { stringValue: "not a number" },
      },
    ],
    [
      "formula error",
      {
        userEnteredValue: { formulaValue: "=1/0" },
        effectiveValue: { errorValue: { type: "DIVIDE_BY_ZERO" } },
      },
    ],
  ])(
    "identifies a %s yellow run cell during release preflight",
    (_state, value) => {
      const sheet = fixture();
      sheet.sheets![0]!.data![0]!.rowData![9]!.values![5] = {
        ...value,
        userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
      };
      expect(() =>
        planPayoutShareRelease(sheet, "FSN 2026", "alice", "all"),
      ).toThrow("Ready share F10 has no evaluated numeric amount");
    },
  );
  it("clears a green zero unclaimed cell and leaves pending cells alone", () => {
    const sheet = fixture();
    const cells = sheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[5] = buildPendingShareCell(5, 1);
    cells[7] = {
      userEnteredValue: { numberValue: 0 },
      effectiveValue: { numberValue: 0 },
      userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
    };
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", "all");
    expect(
      plan.updates.map((request) => request.updateCells!.start!.columnIndex),
    ).toEqual([6, 7]);
    expect(plan.released).toBe(200);
  });
  it("supports formula-backed unclaimed balances for partial and full releases", () => {
    const sheet = fixture();
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7]!.userEnteredValue = {
      formulaValue: "=100+200",
    };
    const partial = planPayoutShareRelease(sheet, "FSN 2026", "alice", 100);
    expect(
      partial.updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(100+200)-100" });
    expect(partial.remainingUnclaimed).toBe(200);
    for (const amount of [300, "all"] as const) {
      const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", amount);
      expect(
        plan.updates.at(-1)!.updateCells!.rows![0]!.values![0]!
          .userEnteredValue,
      ).toBeUndefined();
    }
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7]!.effectiveValue = {
      errorValue: { type: "ERROR" },
    };
    expect(() =>
      planPayoutShareRelease(sheet, "FSN 2026", "alice", "all"),
    ).toThrow("not an evaluated number");
  });
  it("verifies both the saved Unclaimed formula and its recalculated amount", () => {
    const sheet = fixture();
    const cells = sheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[7]!.userEnteredValue = { formulaValue: "=100+200" };
    const plan = planPayoutShareRelease(sheet, "FSN 2026", "alice", 100);
    cells[7]!.userEnteredValue = { formulaValue: "=(100+200)-100" };
    expect(() =>
      assertPayoutReleaseChanges(
        sheet,
        "FSN 2026",
        plan.updates,
        plan.remainingUnclaimed,
      ),
    ).toThrow("not recalculated");
    cells[7]!.effectiveValue = { numberValue: 200 };
    expect(() =>
      assertPayoutReleaseChanges(
        sheet,
        "FSN 2026",
        plan.updates,
        plan.remainingUnclaimed,
      ),
    ).not.toThrow();
    cells[7]!.userEnteredValue = { formulaValue: "=200" };
    expect(() =>
      assertPayoutReleaseChanges(
        sheet,
        "FSN 2026",
        plan.updates,
        plan.remainingUnclaimed,
      ),
    ).toThrow("formula could not be confirmed");
  });
  it("rejects unsafe colors and missing identities", () => {
    const conditional = fixture();
    conditional.sheets![0]!.data![0]!.rowData![9]!.values![5]!.effectiveFormat =
      { backgroundColor: READY_SHARE_COLOR };
    conditional.sheets![0]!.data![0]!.rowData![9]!.values![5]!.userEnteredFormat =
      { backgroundColor: NO_SHARE_COLOR };
    expect(() =>
      planPayoutShareRelease(conditional, "FSN 2026", "alice", "all"),
    ).toThrow("formatting");
    const conditionalUnclaimed = fixture();
    const unclaimed =
      conditionalUnclaimed.sheets![0]!.data![0]!.rowData![9]!.values![7]!;
    unclaimed.effectiveFormat = { backgroundColor: READY_SHARE_COLOR };
    unclaimed.userEnteredFormat = { backgroundColor: NO_SHARE_COLOR };
    expect(() =>
      planPayoutShareRelease(conditionalUnclaimed, "FSN 2026", "alice", "all"),
    ).toThrow("Unclaimed color is controlled by formatting");
    expect(() =>
      planPayoutShareRelease(fixture(), "FSN 2026", "missing", "all"),
    ).toThrow("no payout row");
  });
});

describe("completed payout columns", () => {
  it("marks rows 6 and 8 green and hides a fully green run only", () => {
    const sheet = buildSpreadsheet();
    const rows = sheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = {
      userEnteredValue: { numberValue: 100 },
      userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
    };
    rows[10]!.values![6] = {
      userEnteredValue: { numberValue: 200 },
      userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
    };
    rows[7]!.values![6] = {
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    const plans = planCompletedPayoutColumns(sheet, "FSN 2026");
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ title: "Previous run", column: "G" });
    expect(
      plans[0]!.requests.map((request) => request.updateCells?.start?.rowIndex),
    ).toEqual([5, 7, undefined]);
    expect(plans[0]!.requests[2]!.updateDimensionProperties).toMatchObject({
      properties: { hiddenByUser: true },
      range: { startIndex: 6, endIndex: 7 },
    });
  });
  it("skips unfinished, empty, and already hidden columns", () => {
    const sheet = buildSpreadsheet();
    const rows = sheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = {
      userEnteredValue: { numberValue: 100 },
      userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
    };
    rows[10]!.values![6] = {
      userEnteredValue: { numberValue: 200 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    expect(planCompletedPayoutColumns(sheet, "FSN 2026")).toEqual([]);
    rows[10]!.values![6] = {};
    sheet.sheets![0]!.data![0]!.columnMetadata = Array.from(
      { length: 7 },
      (_, index) => (index === 6 ? { hiddenByUser: true } : {}),
    );
    expect(planCompletedPayoutColumns(sheet, "FSN 2026")).toEqual([]);
  });
  it("ignores Unclaimed, skips empty runs and blocks non-green empty participant cells", () => {
    const sheet = buildSpreadsheet();
    const rows = sheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![5] = {};
    rows[9]!.values![7] = {
      userEnteredValue: { numberValue: 1 },
      userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
    };
    expect(planCompletedPayoutColumns(sheet, "FSN 2026")).toEqual([]);
    rows[9]!.values![6] = {
      userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
    };
    rows[10]!.values![6] = {
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    expect(planCompletedPayoutColumns(sheet, "FSN 2026")).toEqual([]);
    rows[10]!.values![6] = {};
    expect(
      planCompletedPayoutColumns(sheet, "FSN 2026").map((plan) => plan.column),
    ).toEqual(["G"]);
  });
});

describe("temporary release column", () => {
  it.each([
    { sheetId: 2, dimension: "COLUMNS", startIndex: 7, endIndex: 8 },
    { sheetId: 1, dimension: "ROWS", startIndex: 7, endIndex: 8 },
    { sheetId: 1, dimension: "COLUMNS", startIndex: 7, endIndex: 9 },
  ])("rejects temporary markers with an unsafe range: %j", (range) => {
    const spreadsheet = buildSpreadsheet();
    for (const row of spreadsheet.sheets![0]!.data![0]!.rowData!)
      row.values!.splice(7, 0, {});
    spreadsheet.sheets![0]!.developerMetadata = [
      {
        metadataKey: PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY,
        metadataValue: "marker",
        location: { dimensionRange: range },
      },
    ];
    expect(() =>
      hasPayoutReleaseTemporaryColumn(spreadsheet, "FSN 2026", "marker", 7),
    ).toThrow("unexpected location");
  });

  it("rejects deletion markers attached to the wrong sheet or a dimension", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.developerMetadata = [
      {
        metadataKey: PAYOUT_RELEASE_DELETION_KEY,
        metadataValue: "marker",
        location: { sheetId: 2 },
      },
    ];
    expect(() =>
      hasPayoutReleaseDeletionMarker(spreadsheet, "FSN 2026", "marker", 7, 1),
    ).toThrow("not confirmed");
    spreadsheet.sheets![0]!.developerMetadata![0]!.location = {
      sheetId: 1,
      dimensionRange: {
        sheetId: 1,
        dimension: "COLUMNS",
        startIndex: 7,
        endIndex: 8,
      },
    };
    expect(() =>
      hasPayoutReleaseDeletionMarker(spreadsheet, "FSN 2026", "marker", 7, 1),
    ).toThrow("not confirmed");
  });

  it("confirms only the exact empty marked column before Unclaimed", () => {
    const sheet = buildSpreadsheet();
    for (const row of sheet.sheets![0]!.data![0]!.rowData!)
      row.values!.splice(7, 0, {});
    const marker = {
      metadataKey: PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY,
      metadataValue: "marker",
      location: {
        dimensionRange: {
          sheetId: 1,
          dimension: "COLUMNS",
          startIndex: 7,
          endIndex: 8,
        },
      },
    };
    expect(
      hasPayoutReleaseTemporaryColumn(sheet, "FSN 2026", "marker", 7),
    ).toBe(false);
    sheet.sheets![0]!.developerMetadata = [marker];
    expect(
      hasPayoutReleaseTemporaryColumn(sheet, "FSN 2026", "marker", 7),
    ).toBe(true);
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = text("occupied");
    expect(() =>
      hasPayoutReleaseTemporaryColumn(sheet, "FSN 2026", "marker", 7),
    ).toThrow("not empty");
    sheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = {};
    expect(() =>
      hasPayoutReleaseTemporaryColumn(sheet, "FSN 2026", "marker", 6),
    ).toThrow("unexpected location");
    sheet.sheets![0]!.developerMetadata!.push({
      ...marker,
      metadataKey: "another-marker",
    });
    expect(() =>
      hasPayoutReleaseTemporaryColumn(sheet, "FSN 2026", "marker", 7),
    ).toThrow("unexpected metadata");
    sheet.sheets![0]!.developerMetadata!.pop();
    sheet.sheets![0]!.developerMetadata!.push(structuredClone(marker));
    expect(() =>
      hasPayoutReleaseTemporaryColumn(sheet, "FSN 2026", "marker", 7),
    ).toThrow("ambiguous");
  });
  it("confirms deletion only with the matching sheet marker and original boundary", () => {
    const sheet = buildSpreadsheet();
    const marker = {
      metadataKey: PAYOUT_RELEASE_DELETION_KEY,
      metadataValue: "marker",
      location: { sheetId: 1 },
    };
    expect(
      hasPayoutReleaseDeletionMarker(sheet, "FSN 2026", "marker", 7, 1),
    ).toBe(false);
    sheet.sheets![0]!.developerMetadata = [marker];
    expect(
      hasPayoutReleaseDeletionMarker(sheet, "FSN 2026", "marker", 7, 1),
    ).toBe(true);
    expect(() =>
      hasPayoutReleaseDeletionMarker(sheet, "FSN 2026", "marker", 6, 1),
    ).toThrow("boundary");
    expect(() =>
      hasPayoutReleaseDeletionMarker(sheet, "FSN 2026", "marker", 7, 2),
    ).toThrow("boundary");
    sheet.sheets![0]!.developerMetadata!.push(structuredClone(marker));
    expect(() =>
      hasPayoutReleaseDeletionMarker(sheet, "FSN 2026", "marker", 7, 1),
    ).toThrow("ambiguous");
  });
});

export const buildSpreadsheet = (): sheets_v4.Schema$Spreadsheet => {
  const rows = Array.from(
    { length: 14 },
    (): sheets_v4.Schema$RowData => ({ values: [] }),
  );
  rows[4]!.values![7] = text("Unclaimed");
  rows[4]!.values![6] = text("Previous run");
  rows[8]!.values = [text("Name"), text("Active?"), text("Discord")];
  rows[9]!.values![0] = text("Alice");
  rows[9]!.values![2] = text("@alice");
  rows[9]!.values![5] = buildPendingShareCell(5, 3);
  rows[9]!.values![9] = formula("=SUM(F10:G10)");
  return {
    sheets: [
      {
        properties: {
          sheetId: 1,
          title: "FSN 2026",
          gridProperties: { rowCount: 14, columnCount: 12 },
        },
        data: [{ rowData: rows }],
      },
      {
        properties: {
          sheetId: 2,
          title: "Combined",
          gridProperties: { rowCount: 10, columnCount: 5 },
        },
        data: [
          {
            rowData: [
              {
                values: [text(""), text("499171225046876170")],
              },
              {
                values: [
                  text("Discord"),
                  text("Pending"),
                  text("Share Ready"),
                  text("Distributed"),
                ],
              },
              {
                values: [
                  text("@alice"),
                  formula(
                    "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$100,8,FALSE),0)",
                  ),
                ],
              },
            ],
          },
        ],
      },
    ],
  };
};

describe("payout tip planning", () => {
  const ready = (amount: number): sheets_v4.Schema$CellData => ({
    userEnteredValue: { numberValue: amount },
    effectiveValue: { numberValue: amount },
    userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
  });
  const fixture = () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![5] = ready(100);
    rows[9]!.values![6] = ready(200);
    rows[10]!.values![2] = text("@bob");
    rows[10]!.values![5] = ready(50);
    rows[10]!.values![6] = buildPendingShareCell(6, 1);
    return spreadsheet;
  };
  it("consolidates both users without including pending recipient shares", () => {
    const plan = planPayoutTip(fixture(), "FSN 2026", "alice", "bob", 100);
    expect(plan.sender.remainingUnclaimed).toBe(200);
    expect(plan.recipientUnclaimed).toBe(150);
    expect(
      plan.recipientUpdates.map(
        (request) => request.updateCells!.start!.columnIndex,
      ),
    ).toEqual([5, 7]);
    expect(
      plan.recipientUpdates[1]!.updateCells!.rows![0]!.values![0]!
        .userEnteredValue,
    ).toEqual({ formulaValue: "=0+F11+100" });
    expect(plan.sender.remainingUnclaimed + plan.recipientUnclaimed).toBe(350);
  });
  it("adds a missing recipient to both sheets before crediting Unclaimed", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![10]!.values = [];
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100, {
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    expect(plan.rowUpdates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 1, rowIndex: 10, columnIndex: 0 },
            rows: [{ values: [text("Bob")] }],
          }),
        }),
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 1, rowIndex: 10, columnIndex: 2 },
            rows: [{ values: [text("@bob")] }],
          }),
        }),
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 2, rowIndex: 3, columnIndex: 0 },
            rows: [{ values: [text("@bob")] }],
          }),
        }),
      ]),
    );
    expect(plan.recipientUnclaimed).toBe(100);
    expect(plan.recipientUpdates[0]!.updateCells).toMatchObject({
      start: { sheetId: 1, rowIndex: 10, columnIndex: 7 },
      rows: [{ values: [{ userEnteredValue: { formulaValue: "=0+100" } }] }],
    });
  });
  it.each([
    [
      "VLOOKUP",
      "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$10,8,FALSE),0)",
      "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$11,8,FALSE),0)",
    ],
    [
      "XLOOKUP",
      "=XLOOKUP(A3,'FSN 2026'!$C$10:$C$10,'FSN 2026'!$J$10:$J$10,0)",
      "=XLOOKUP(A3,'FSN 2026'!$C$10:$C$11,'FSN 2026'!$J$10:$J$11,0)",
    ],
  ])(
    "extends Combined %s ranges before copying the template",
    (_kind, oldFormula, newFormula) => {
      const spreadsheet = fixture();
      spreadsheet.sheets![0]!.data![0]!.rowData![10]!.values = [];
      spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] =
        formula(oldFormula);
      const original = structuredClone(spreadsheet);
      const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100, {
        userId: "222",
        displayName: "Bob",
        discordTag: "bob",
      });
      const rewrite = plan.rowUpdates.findIndex(
        (request) =>
          request.updateCells?.start?.sheetId === 2 &&
          request.updateCells.start.rowIndex === 2 &&
          request.updateCells.start.columnIndex === 1 &&
          request.updateCells.rows?.[0]?.values?.[0]?.userEnteredValue
            ?.formulaValue === newFormula,
      );
      const copy = plan.rowUpdates.findIndex(
        (request) =>
          request.copyPaste?.destination?.sheetId === 2 &&
          request.copyPaste.pasteType === "PASTE_FORMULA",
      );
      expect(rewrite).toBeGreaterThanOrEqual(0);
      expect(copy).toBeGreaterThan(rewrite);
      expect(spreadsheet).toEqual(original);
    },
  );
  it("extends all bounded Combined lookups for an existing Combined recipient", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![10]!.values = [];
    const rows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    rows[2]!.values![1] = formula(
      "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$10,8,FALSE),0)",
    );
    rows[2]!.values![2] = formula(
      "=XLOOKUP(A3,'FSN 2026'!C:C,'FSN 2026'!J:J,0)",
    );
    rows.push({
      values: [
        text("@bob"),
        formula(
          "=IFERROR(XLOOKUP($A4,'FSN 2026'!$C$10:$C$10,'FSN 2026'!$J$10:$J$10,0),0)",
        ),
      ],
    });
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100, {
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    const updates = plan.rowUpdates.filter(
      (request) => request.updateCells?.start?.sheetId === 2,
    );
    expect(updates).toHaveLength(2);
    expect(
      updates[0]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({
      formulaValue: "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$11,8,FALSE),0)",
    });
    expect(
      updates[1]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({
      formulaValue:
        "=IFERROR(XLOOKUP($A4,'FSN 2026'!$C$10:$C$11,'FSN 2026'!$J$10:$J$11,0),0)",
    });
  });
  it("rejects Combined ranges that already miss an existing participant", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(
      "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$10,8,FALSE),0)",
    );
    expect(() =>
      planPayoutTip(spreadsheet, "FSN 2026", "alice", "charlie", 100, {
        userId: "333",
        displayName: "Charlie",
        discordTag: "charlie",
      }),
    ).toThrow("does not cover the participant rows");
  });
  it("adds only the missing Combined row for an existing guild recipient", () => {
    const plan = planPayoutTip(fixture(), "FSN 2026", "alice", "bob", 100, {
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    expect(plan.rowUpdates.length).toBeGreaterThan(0);
    expect(
      plan.rowUpdates.every(
        (request) =>
          (request.updateCells?.start?.sheetId ??
            request.copyPaste?.destination?.sheetId ??
            request.appendDimension?.sheetId) === 2,
      ),
    ).toBe(true);
    expect(plan.recipientUnclaimed).toBe(150);
  });
  it("adds only the missing guild row for an existing Combined recipient", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![10]!.values = [];
    spreadsheet.sheets![1]!.data![0]!.rowData!.push({
      values: [
        text("@bob"),
        formula("=IFERROR(VLOOKUP($A4,'FSN 2026'!$C$10:$Z$100,8,FALSE),0)"),
      ],
    });
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100, {
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    expect(plan.rowUpdates.length).toBeGreaterThan(0);
    expect(
      plan.rowUpdates.every(
        (request) =>
          (request.updateCells?.start?.sheetId ??
            request.copyPaste?.destination?.sheetId ??
            request.appendDimension?.sheetId ??
            request.repeatCell?.range?.sheetId) === 1,
      ),
    ).toBe(true);
    expect(plan.recipientUnclaimed).toBe(100);
  });
  it("refuses to overwrite a populated recipient row", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![10]!.values = [text("occupied")];
    expect(() =>
      planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100, {
        userId: "222",
        displayName: "Bob",
        discordTag: "bob",
      }),
    ).toThrow("next participant row contains existing data");
  });
  it("rejects mismatched recipient identities and missing Combined sheets", () => {
    const recipient = { userId: "222", displayName: "Bob", discordTag: "bob" };
    expect(() =>
      planPayoutTip(fixture(), "FSN 2026", "alice", "bob", 100, {
        ...recipient,
        discordTag: "other",
      }),
    ).toThrow("Recipient identity does not match");
    const spreadsheet = fixture();
    spreadsheet.sheets = [spreadsheet.sheets![0]!];
    expect(() =>
      planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100, recipient),
    ).toThrow("Combined worksheet not found");
  });
  it("creates a recipient row beyond the existing grid capacity", () => {
    const spreadsheet = fixture();
    const sheet = spreadsheet.sheets![0]!;
    sheet.data![0]!.rowData = sheet.data![0]!.rowData!.slice(0, 10);
    sheet.properties!.gridProperties!.rowCount = 10;
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100, {
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    expect(plan.rowUpdates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          appendDimension: { sheetId: 1, dimension: "ROWS", length: 1 },
        }),
      ]),
    );
    expect(plan.recipientUnclaimed).toBe(100);
  });

  it("rejects missing worksheets and invalid or oversized sender balances", () => {
    const spreadsheet = fixture();
    expect(() =>
      planPayoutTip(spreadsheet, "Missing", "alice", "bob", 1),
    ).toThrow("Payout worksheet not found");
    expect(() =>
      readPayoutWorksheetClaimable(spreadsheet, "FSN 2026", "missing"),
    ).toThrow("selected user has no payout row");
    const cells = spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[7] = formula("=1");
    expect(() =>
      readPayoutWorksheetClaimable(spreadsheet, "FSN 2026", "alice"),
    ).toThrow("not a verified claimable number");
    cells[7] = ready(Number.MAX_SAFE_INTEGER);
    expect(() =>
      readPayoutWorksheetClaimable(spreadsheet, "FSN 2026", "alice"),
    ).toThrow("not a safe number");
  });
  it.each([
    [formula("=1"), "not an evaluated number"],
    [
      {
        userEnteredValue: { numberValue: 25 },
        effectiveValue: { numberValue: 25 },
      },
      "must be yellow",
    ],
    [ready(Number.MAX_SAFE_INTEGER), "balance is too large"],
  ])("rejects unsafe recipient Unclaimed values", (cell, message) => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![10]!.values![7] = cell;
    expect(() =>
      planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100),
    ).toThrow(message);
  });
  it("verifies recipient rows and rejects missing worksheets or identities", () => {
    const recipient = { userId: "222", displayName: "Bob", discordTag: "bob" };
    const spreadsheet = fixture();
    const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    combinedRows.push({
      values: [
        text("@bob"),
        formula("=IFERROR(VLOOKUP($A4,'FSN 2026'!$C$10:$Z$100,8,FALSE),0)"),
      ],
    });
    expect(() =>
      assertPayoutTipRecipientRows(spreadsheet, "FSN 2026", recipient),
    ).not.toThrow();
    const missingGuild = structuredClone(spreadsheet);
    missingGuild.sheets![0]!.data![0]!.rowData![10]!.values![2] = {};
    expect(() =>
      assertPayoutTipRecipientRows(missingGuild, "FSN 2026", recipient),
    ).toThrow("payout rows could not be confirmed");
    spreadsheet.sheets = [spreadsheet.sheets![0]!];
    expect(() =>
      assertPayoutTipRecipientRows(spreadsheet, "FSN 2026", recipient),
    ).toThrow("Payout worksheets not found");
  });
  it("uses sender Unclaimed first and preserves recipient formula references", () => {
    const spreadsheet = fixture();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![7] = ready(500);
    rows[10]!.values![7] = {
      ...ready(200),
      userEnteredValue: { formulaValue: "=200" },
    };
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100);
    expect(plan.sender.updates).toHaveLength(1);
    expect(plan.sender.remainingUnclaimed).toBe(400);
    expect(plan.recipientUnclaimed).toBe(350);
    expect(
      plan.recipientUpdates[1]!.updateCells!.rows![0]!.values![0]!
        .userEnteredValue,
    ).toEqual({ formulaValue: "=(200)+F11+100" });
  });
  it("combines a negative fractional Unclaimed formula with ready runs for a tip", () => {
    const spreadsheet = fixture();
    const cells = spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[5] = ready(43_931_536);
    cells[6] = buildPendingShareCell(6, 1);
    cells[7] = {
      ...ready(-0.333),
      userEnteredValue: { formulaValue: "=1/3-2/3" },
    };
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 1_000);
    expect(plan.sender.updates.map((update) => update.updateCells!.start!.columnIndex))
      .toEqual([5, 7]);
    expect(plan.sender.updates[0]!.updateCells!.rows![0]!.values![0]!
      .userEnteredFormat!.backgroundColor).toEqual(NO_SHARE_COLOR);
    expect(plan.sender.updates[1]!.updateCells!.rows![0]!.values![0]!
      .userEnteredValue).toEqual({ formulaValue: "=((1/3-2/3)+F10)-1000" });
    expect(plan.sender.remainingUnclaimed).toBeCloseTo(43_930_535.667);
  });
  it("combines insufficient positive Unclaimed with ready runs, including negative adjustments", () => {
    const spreadsheet = fixture();
    const cells = spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[5] = ready(400);
    cells[6] = ready(-100);
    cells[7] = ready(1_500);
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 1_600);
    expect(plan.sender.remainingUnclaimed).toBe(200);
    expect(plan.sender.updates[2]!.updateCells!.rows![0]!.values![0]!
      .userEnteredValue).toEqual({ formulaValue: "=(1500+F10+G10)-1600" });
    const exhausted = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 1_800);
    expect(exhausted.sender.remainingUnclaimed).toBe(0);
    expect(exhausted.sender.updates[2]!.updateCells!.rows![0]!.values![0]!
      .userEnteredValue).toBeUndefined();
  });
  it("consolidates negative recipient adjustments even when the net credit is zero", () => {
    const spreadsheet = fixture();
    const cells = spreadsheet.sheets![0]!.data![0]!.rowData![10]!.values!;
    cells[5] = ready(-100);
    cells[7] = ready(200);
    const plan = planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 100);
    expect(plan.recipientUnclaimed).toBe(200);
    expect(plan.recipientUpdates).toHaveLength(2);
    expect(
      plan.recipientUpdates[1]!.updateCells!.rows![0]!.values![0]!
        .userEnteredValue,
    ).toEqual({ formulaValue: "=200+F11+100" });
  });
  it.each([0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid tip amount %s",
    (amount) => {
      expect(() =>
        planPayoutTip(fixture(), "FSN 2026", "alice", "bob", amount),
      ).toThrow("positive whole");
    },
  );
  it("rejects self-tips, missing recipients, and insufficient balances", () => {
    expect(() =>
      planPayoutTip(fixture(), "FSN 2026", "alice", "@ALICE", 1),
    ).toThrow("yourself");
    expect(() =>
      planPayoutTip(fixture(), "FSN 2026", "missing", "bob", 1),
    ).toThrow("I cannot find your details in the payout sheet.");
    expect(() =>
      planPayoutTip(fixture(), "FSN 2026", "alice", "missing", 1),
    ).toThrow("no payout row");
    expect(() =>
      planPayoutTip(fixture(), "FSN 2026", "alice", "bob", 301),
    ).toThrow("Insufficient claimable shares");
  });
  it("reports insufficient combined yellow shares and Unclaimed", () => {
    const spreadsheet = fixture();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![7] = ready(1_500);
    expect(() =>
      planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 1_801),
    ).toThrow(
      "Insufficient claimable shares: your requested tip exceeds your balance of `1,800 z`.",
    );
    expect(
      planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 1_600).sender
        .remainingUnclaimed,
    ).toBe(200);
    expect(
      planPayoutTip(spreadsheet, "FSN 2026", "alice", "bob", 1_500).sender
        .remainingUnclaimed,
    ).toBe(0);
  });
});

export const buildSnapshot = (): PayoutSheetSnapshot & {
  members: PayoutSheetMember[];
} => ({
  identifier: "export-one",
  title: "Wolfchev 29/10",
  vendor: "Sadboys 2013",
  userIds: ["111"],
  members: [{ userId: "111", displayName: "Alice", discordTag: "alice" }],
  mode: "create",
  status: "pending",
  createIfMissing: true,
});

const linkColumn = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  snapshot: PayoutSheetSnapshot,
) => {
  spreadsheet.sheets![0]!.developerMetadata = [
    {
      metadataKey: PAYOUT_EXPORT_METADATA_KEY,
      metadataValue: snapshot.identifier,
      location: {
        dimensionRange: {
          sheetId: 1,
          dimension: "COLUMNS",
          startIndex: 6,
          endIndex: 7,
        },
      },
    },
  ];
};

describe("payout sheet export planning", () => {
  it("rejects unsafe explicit export-column links", () => {
    const snapshot = buildSnapshot();
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[4]!.values![6] = text(snapshot.title);
    rows[6]!.values![6] = text(snapshot.vendor);
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "bad!"),
    ).toThrow("valid Google Sheets column");
    expect(() =>
      planPayoutColumnLink(spreadsheet, "Missing", snapshot, "G"),
    ).toThrow("payout worksheet is missing");
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "A"),
    ).toThrow("outside the payout run area");
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "F"),
    ).toThrow("title does not match");
    rows[4]!.values![6]!.note = "different-export";
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "G"),
    ).toThrow("different export note");
    rows[4]!.values![6]!.note = undefined;
    rows[4]!.values![5] = { ...text("Other"), note: snapshot.identifier };
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "G"),
    ).toThrow("note on a different column");
  });

  it("rejects links already recorded on another worksheet or column", () => {
    const snapshot = buildSnapshot();
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[4]!.values![6] = text(snapshot.title);
    linkColumn(spreadsheet, snapshot);
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "F"),
    ).toThrow("already linked to a different column");
    const marker = spreadsheet.sheets![0]!.developerMetadata![0]!;
    spreadsheet.sheets![0]!.developerMetadata = [];
    spreadsheet.sheets![1]!.developerMetadata = [marker];
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "G"),
    ).toThrow("already linked in another worksheet");
  });

  it("rejects an explicit link when another export owns the selected column", () => {
    const snapshot = buildSnapshot();
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.data![0]!.rowData![4]!.values![6] = text(
      snapshot.title,
    );
    const otherMarker = {
      metadataKey: PAYOUT_EXPORT_METADATA_KEY,
      metadataValue: "other-export",
      location: {
        dimensionRange: {
          sheetId: 1,
          dimension: "COLUMNS",
          startIndex: 6,
          endIndex: 7,
        },
      },
    };
    spreadsheet.sheets![0]!.developerMetadata = [otherMarker];
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "G"),
    ).toThrow("already has column metadata");
    linkColumn(spreadsheet, snapshot);
    spreadsheet.sheets![0]!.developerMetadata!.push(otherMarker);
    expect(() =>
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "G"),
    ).toThrow("linked to another export");
  });

  it("links an exact pending export column without changing its cells", () => {
    const snapshot = buildSnapshot();
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[4]!.values![6] = text(snapshot.title);
    rows[6]!.values![6] = text(snapshot.vendor);
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    expect(
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "G"),
    ).toEqual([
      expect.objectContaining({ createDeveloperMetadata: expect.anything() }),
    ]);
    linkColumn(spreadsheet, snapshot);
    expect(
      planPayoutColumnLink(spreadsheet, "FSN 2026", snapshot, "G"),
    ).toEqual([]);
  });

  it("reads Combined release balances only from the requested guild group", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    rows[2]!.values![2] = { effectiveValue: { numberValue: 200 } };
    rows[2]!.values![3] = { effectiveValue: { numberValue: 50 } };
    expect(
      readPayoutReleaseCombinedBalances(
        spreadsheet,
        "499171225046876170",
        "alice",
      ),
    ).toEqual({ ready: 200, distributed: 50 });
    expect(() =>
      readPayoutReleaseCombinedBalances(
        spreadsheet,
        "499171225046876170",
        "missing",
      ),
    ).toThrow("payout row or guild columns could not be located");
    rows[2]!.values![3] = text("loading");
    expect(() =>
      readPayoutReleaseCombinedBalances(
        spreadsheet,
        "499171225046876170",
        "alice",
      ),
    ).toThrow("balances are not evaluated numbers");
    rows[0]!.values![3] = text("other guild");
    expect(() =>
      readPayoutReleaseCombinedBalances(
        spreadsheet,
        "499171225046876170",
        "alice",
      ),
    ).toThrow("payout row or guild columns could not be located");
  });
  it.each([
    undefined,
    "=123",
    "=IFERROR(VLOOKUP($A3,'Other'!$C$10:$Z$100,8,FALSE),0)",
  ])(
    "rejects an existing Combined member without a valid mapped lookup: %s",
    (lookup) => {
      const spreadsheet = buildSpreadsheet();
      spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = lookup
        ? formula(lookup)
        : {};
      expect(() =>
        planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()),
      ).toThrow("Combined template formulas");
    },
  );

  it.each([{}, { userEnteredValue: { numberValue: 0 } }])(
    "rejects an append with no Share Total formula template: %j",
    (cell) => {
      const spreadsheet = buildSpreadsheet();
      const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      rows[8]!.values![9] = text("Share Total");
      rows[9]!.values![9] = cell;
      const snapshot = buildSnapshot();
      snapshot.userIds.push("222");
      snapshot.members.push({
        userId: "222",
        displayName: "Bob",
        discordTag: "bob",
      });
      expect(() =>
        planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
      ).toThrow("Share Total formula template is missing");
    },
  );

  it("refuses to erase an extra purple share outside every known roster", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    rows[10]!.values![2] = text("@bob");
    rows[10]!.values![6] = buildPendingShareCell(6, 1);
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    linkColumn(spreadsheet, snapshot);
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("manually changed shares");
  });

  it("migrates retained tags in place across guild, mirror, and Combined identities", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    rows[8]!.values![10] = text("Discord");
    rows[9]!.values![10] = text("@alice");
    const otherSheet = structuredClone(spreadsheet.sheets![0]!);
    otherSheet.properties!.sheetId = 3;
    otherSheet.properties!.title = "Ghostz 2026";
    spreadsheet.sheets!.push(otherSheet);
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);

    const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
    const renames = requests.filter(
      (request) =>
        request.updateCells?.rows?.[0]?.values?.[0]?.userEnteredValue
          ?.stringValue === "@renamed",
    );
    expect(renames.map((request) => request.updateCells?.start)).toEqual([
      { sheetId: 1, rowIndex: 9, columnIndex: 2 },
      { sheetId: 1, rowIndex: 9, columnIndex: 10 },
      { sheetId: 2, rowIndex: 2, columnIndex: 0 },
      { sheetId: 3, rowIndex: 9, columnIndex: 2 },
      { sheetId: 3, rowIndex: 9, columnIndex: 10 },
    ]);
    expect(requests.some((request) => request.copyPaste)).toBe(false);
    expect(
      requests.filter((request) => request.updateCells?.start?.sheetId === 3),
    ).toHaveLength(2);
    expect(rows[9]!.values![2]).toEqual(text("@alice"));
    expect(rows[9]!.values![5]).toEqual(buildPendingShareCell(5, 3));
  });

  it("rejects a rename when the destination tag already has financial history", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    rows[10]!.values![2] = text("@renamed");
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("split across rows");
  });

  it("rejects a destination-only identity on another worksheet before migrating Combined", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    const other = structuredClone(spreadsheet.sheets![0]!);
    other.properties!.sheetId = 3;
    other.properties!.title = "Ghostz 2026";
    other.data![0]!.rowData![9]!.values![2] = text("@renamed");
    spreadsheet.sheets!.push(other);
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("another worksheet identity");
  });

  it("reconciles a committed tag migration without adding new lifetime rows", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![2] = text("@renamed");
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![0] =
      text("@renamed");
    const other = structuredClone(spreadsheet.sheets![0]!);
    other.properties!.sheetId = 3;
    other.properties!.title = "Ghostz 2026";
    spreadsheet.sheets!.push(other);
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);
    const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
    expect(
      requests.some((request) => request.copyPaste || request.insertDimension),
    ).toBe(false);
  });

  it("refuses a migration when Combined references an unreadable historical worksheet", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] =
      buildPendingShareCell(6, 1);
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2] = formula(
      "=IFERROR(VLOOKUP($A3,'Missing'!$C$10:$Z$100,8,FALSE),0)",
    );
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("lookup sources cannot be safely migrated");
  });

  it.each([
    [formula("=OTHER()"), "formula"],
    [text("@someone-else"), "different literal identity"],
  ])("refuses to migrate a conflicting mirrored Discord %s", (mirror) => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    rows[8]!.values![10] = text("Discord");
    rows[9]!.values![10] = mirror;
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("mirrored Discord identity cannot be safely migrated");
  });

  it("preserves a mirrored Discord formula that directly references the identity cell", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    rows[8]!.values![10] = text("Discord");
    rows[9]!.values![10] = formula("=$C10");
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);
    const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
    expect(
      requests.some(
        (request) => request.updateCells?.start?.columnIndex === 10,
      ),
    ).toBe(false);
  });

  it("refuses to migrate an identity that is only an evaluated formula", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    rows[9]!.values![2] = {
      userEnteredValue: { formulaValue: '="@alice"' },
      effectiveValue: { stringValue: "@alice" },
    };
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members];
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
    ];
    linkColumn(spreadsheet, snapshot);
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("not a literal identity");
  });

  it("requires the Combined Discord header in A2 rather than A1", () => {
    const spreadsheet = buildSpreadsheet();
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()),
    ).not.toThrow();
    const rows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    rows[0]!.values![0] = text("Discord");
    rows[1]!.values![0] = text("");
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()),
    ).toThrow("Expected the Combined Discord tag header in A2.");
  });

  it("finds the dynamic boundary beyond ZZ without consuming blank run columns", () => {
    const cells = Array.from({ length: 705 }, () => ({}));
    cells[703] = { userEnteredValue: { stringValue: "Unclaimed" } };
    expect(findUnclaimedColumn(cells)).toBe(703);
    expect(payoutColumnLabel(703)).toBe("AAB");
  });

  it("rejects missing and ambiguous boundaries", () => {
    expect(() => findUnclaimedColumn([])).toThrow("Unclaimed");
    const cells = Array.from({ length: 8 }, () => ({}));
    cells[6] = cells[7] = {
      userEnteredValue: { stringValue: "Unclaimed" },
    };
    expect(() => findUnclaimedColumn(cells)).toThrow("Unclaimed");
  });

  it("builds a purple formula using unique participant count", () => {
    const cell = buildPendingShareCell(91, 9);
    expect(cell.userEnteredValue?.formulaValue).toBe("=(CN$6-CN$8)/9");
    expect(() => validatePendingShareCell(cell, 91, 9)).not.toThrow();
    expect(() => validatePendingShareCell(cell, 90, 9)).toThrow(
      "manually changed",
    );
    expect(() => validatePendingShareCell(cell, 91, 8)).toThrow(
      "manually changed",
    );
    expect(() => buildPendingShareCell(5, 0)).toThrow("participant");
  });

  it("refuses distributed colors and manual value overrides", () => {
    const pending = buildPendingShareCell(5, 9);
    expect(() =>
      validatePendingShareCell(
        {
          ...pending,
          effectiveFormat: {
            backgroundColor: { red: 0, green: 1, blue: 0 },
          },
        },
        5,
        9,
      ),
    ).toThrow("processed");
    expect(() =>
      validatePendingShareCell(
        {
          ...pending,
          userEnteredValue: { numberValue: 123 },
        },
        5,
        9,
      ),
    ).toThrow("manually changed");
  });

  it("rejects processed formatting when a share cell has been cleared", () => {
    expect(() =>
      validatePendingShareCell(
        { effectiveFormat: { backgroundColor: { green: 1 } } },
        5,
        1,
      ),
    ).toThrow("processed");
  });

  it("adds the next run after the latest header and keeps a spacer after it", () => {
    const spreadsheet = buildSpreadsheet();
    const sheet = spreadsheet.sheets![0]!;
    const rows = sheet.data![0]!.rowData!;
    rows[4]!.values![7] = {};
    rows[4]!.values![8] = text("Unclaimed");
    rows[9]!.values![9] = formula("=SUM(F10:H10)");
    const requests = planPayoutSheetExport(
      spreadsheet,
      "FSN 2026",
      buildSnapshot(),
    );
    expect(requests.filter((request) => request.insertDimension)).toEqual([
      {
        insertDimension: {
          range: {
            sheetId: 1,
            dimension: "COLUMNS",
            startIndex: 8,
            endIndex: 9,
          },
          inheritFromBefore: true,
        },
      },
    ]);
    expect(
      requests.find((request) => request.createDeveloperMetadata)
        ?.createDeveloperMetadata?.developerMetadata?.location?.dimensionRange,
    ).toEqual({
      sheetId: 1,
      dimension: "COLUMNS",
      startIndex: 7,
      endIndex: 8,
    });
    expect(
      requests.find(
        (request) =>
          request.updateCells?.start?.rowIndex === 9 &&
          request.updateCells.start.columnIndex === 7,
      )?.updateCells?.rows?.[0]?.values?.[0]?.userEnteredValue?.formulaValue,
    ).toBe("=(H$6-H$8)/1");
    expect(
      requests.some((request) => request.updateCells?.start?.columnIndex === 8),
    ).toBe(false);
    expect(requests).toContainEqual({
      copyPaste: {
        source: {
          sheetId: 1,
          startColumnIndex: 7,
          endColumnIndex: 8,
          startRowIndex: 8,
          endRowIndex: 9,
        },
        destination: {
          sheetId: 1,
          startColumnIndex: 8,
          endColumnIndex: 9,
          startRowIndex: 8,
          endRowIndex: 9,
        },
        pasteType: "PASTE_FORMAT",
      },
    });
    const resetIndex = requests.findIndex(
      (request) => request.repeatCell?.range?.startColumnIndex === 8,
    );
    const copyIndex = requests.findIndex(
      (request) => request.copyPaste?.destination?.startColumnIndex === 8,
    );
    expect(resetIndex).toBeGreaterThan(-1);
    expect(copyIndex).toBeGreaterThan(resetIndex);
    expect(requests[resetIndex]!.repeatCell).toEqual({
      range: {
        sheetId: 1,
        startColumnIndex: 8,
        endColumnIndex: 9,
        startRowIndex: 4,
        endRowIndex: 14,
      },
      cell: {
        userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 } },
      },
      fields:
        "userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle",
    });
  });

  it("adds one empty column for each split part and does not add more on retry", () => {
    const spreadsheet = buildSpreadsheet();
    const sheet = spreadsheet.sheets![0]!;
    const rows = sheet.data![0]!.rowData!;
    rows[4]!.values![7] = {};
    rows[4]!.values![8] = text("Unclaimed");
    rows[9]!.values![9] = formula("=SUM(F10:H10)");
    const snapshots = [
      buildSnapshot(),
      { ...buildSnapshot(), identifier: "export-two", title: "EC 29/10" },
    ];
    let spareColumns = 0;
    for (const snapshot of snapshots) {
      const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
      expect(
        requests.filter((request) => request.insertDimension),
      ).toHaveLength(1);
      for (const request of requests) {
        const inserted = request.insertDimension?.range;
        if (inserted) {
          spareColumns += 1;
          for (const row of rows) {
            row.values ??= [];
            while (row.values.length < inserted.startIndex!)
              row.values.push({});
            row.values.splice(inserted.startIndex!, 0, {});
          }
          sheet.properties!.gridProperties!.columnCount! += 1;
        }
        const marker = request.createDeveloperMetadata?.developerMetadata;
        if (marker) {
          sheet.developerMetadata ??= [];
          sheet.developerMetadata.push(marker);
        }
        const update = request.updateCells;
        if (update?.start?.sheetId === 1) {
          const row = rows[update.start.rowIndex!]!;
          row.values ??= [];
          row.values[update.start.columnIndex!] = update.rows![0]!.values![0]!;
        }
      }
    }
    expect(spareColumns).toBe(2);
    expect(rows[4]!.values![7]?.userEnteredValue?.stringValue).toBe(
      snapshots[0]!.title,
    );
    expect(rows[4]!.values![8]?.userEnteredValue?.stringValue).toBe("EC 29/10");
    expect(rows[4]!.values![9]?.userEnteredValue).toBeUndefined();
    expect(
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshots[0]!),
    ).toEqual([]);
    expect(
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshots[1]!),
    ).toEqual([]);
  });

  it("adds a new run before the trailing spacer without moving existing runs", () => {
    const spreadsheet = buildSpreadsheet();
    const sheet = spreadsheet.sheets![0]!;
    sheet.properties!.gridProperties!.columnCount = 32;
    const rows = sheet.data![0]!.rowData!;
    rows[4]!.values![7] = {};
    rows[4]!.values![25] = text("EB 26/10");
    rows[4]!.values![27] = text("EB 27/10");
    rows[4]!.values![29] = text("Unclaimed");
    rows[10]!.values![28] = formula("=0");
    const requests = planPayoutSheetExport(
      spreadsheet,
      "FSN 2026",
      buildSnapshot(),
    );
    expect(
      requests.find((request) => request.updateCells?.start?.rowIndex === 4)
        ?.updateCells?.start?.columnIndex,
    ).toBe(28);
    expect(
      requests
        .filter((request) => request.insertDimension)
        .map((request) => request.insertDimension?.range?.startIndex),
    ).toEqual([28, 29]);
    expect(rows[4]!.values![25]).toEqual(text("EB 26/10"));
    expect(rows[4]!.values![27]).toEqual(text("EB 27/10"));
  });

  it.each(["formula", "note", "metadata"])(
    "does not reuse an apparently empty run column containing %s",
    (kind) => {
      const spreadsheet = buildSpreadsheet();
      const sheet = spreadsheet.sheets![0]!;
      const rows = sheet.data![0]!.rowData!;
      rows[4]!.values![6] = {};
      if (kind === "formula") rows[10]!.values![6] = formula("=0");
      if (kind === "note") rows[4]!.values![6] = { note: "Reserved run" };
      if (kind === "metadata")
        linkColumn(spreadsheet, {
          ...buildSnapshot(),
          identifier: "another-export",
        });
      expect(
        planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()).some(
          (request) => request.insertDimension,
        ),
      ).toBe(true);
    },
  );

  it("inserts before Unclaimed when no empty run column exists, with numeric zero inputs and a stable marker", () => {
    const snapshot = buildSnapshot();
    snapshot.vendor = "=DANGEROUS()";
    const requests = planPayoutSheetExport(
      buildSpreadsheet(),
      "FSN 2026",
      snapshot,
    );
    expect(requests).toContainEqual({
      insertDimension: {
        range: {
          sheetId: 1,
          dimension: "COLUMNS",
          startIndex: 7,
          endIndex: 8,
        },
        inheritFromBefore: true,
      },
    });
    expect(
      requests
        .filter((request) => request.insertDimension)
        .map((request) => request.insertDimension?.range?.startIndex),
    ).toEqual([7, 8]);
    expect(
      requests.find((request) => request.createDeveloperMetadata)
        ?.createDeveloperMetadata?.developerMetadata?.metadataValue,
    ).toBe("export-one");
    const cells = requests.flatMap((request) =>
      request.updateCells ? [request.updateCells] : [],
    );
    expect(cells).toContainEqual(
      expect.objectContaining({
        start: { sheetId: 1, rowIndex: 6, columnIndex: 7 },
        rows: [{ values: [text("=DANGEROUS()")] }],
      }),
    );
    expect(
      cells.find((entry) => entry.start?.rowIndex === 5)?.rows?.[0]?.values?.[0]
        ?.userEnteredValue?.numberValue,
    ).toBe(0);
    expect(
      cells.find(
        (entry) => entry.start?.rowIndex === 9 && entry.start.columnIndex === 7,
      )?.rows?.[0]?.values?.[0]?.userEnteredValue?.formulaValue,
    ).toBe("=(H$6-H$8)/1");
    expect(
      cells.find(
        (entry) =>
          entry.start?.rowIndex === 9 && entry.start.columnIndex === 11,
      )?.rows?.[0]?.values?.[0]?.userEnteredValue?.formulaValue,
    ).toBe("=SUM(F10:I10)");
  });

  it.each([
    '=SUM(INDIRECT("F10:G10"))',
    '=SUM(INDIRECT("$F$10:$G$10"))',
    '=SUM(INDIRECT("prefix F10:G10 suffix"))',
  ])("rejects text-based summary ranges: %s", (summary) => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![9] =
      formula(summary);
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()),
    ).toThrow("text-based range");
  });

  it("expands lowercase summary formulas when inserting a run", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![9] =
      formula("=sum(f10:g10)");
    const requests = planPayoutSheetExport(
      spreadsheet,
      "FSN 2026",
      buildSnapshot(),
    );
    expect(
      requests.find(
        (request) =>
          request.updateCells?.start?.rowIndex === 9 &&
          request.updateCells.start.columnIndex === 11,
      )?.updateCells?.rows?.[0]?.values?.[0]?.userEnteredValue?.formulaValue,
    ).toBe("=sum(f10:I10)");
  });

  it("handles long quoted summary text without treating it as a range", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![9] = formula(
      `=LEN("${"A".repeat(20_000)}")`,
    );
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()),
    ).not.toThrow();
  });

  it("adds missing identities without copying past run shares or numeric balances", () => {
    const snapshot = buildSnapshot();
    snapshot.userIds.push("222");
    snapshot.members!.push({
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    const requests = planPayoutSheetExport(
      buildSpreadsheet(),
      "FSN 2026",
      snapshot,
    );
    const copies = requests.flatMap((request) =>
      request.copyPaste ? [request.copyPaste] : [],
    );
    expect(copies).toContainEqual(
      expect.objectContaining({
        pasteType: "PASTE_FORMULA",
        source: expect.objectContaining({
          sheetId: 2,
          startRowIndex: 2,
          startColumnIndex: 1,
        }),
        destination: expect.objectContaining({ startRowIndex: 3 }),
      }),
    );
    expect(copies).not.toContainEqual(
      expect.objectContaining({ pasteType: "PASTE_NORMAL" }),
    );
    expect(
      copies
        .filter(
          (copy) =>
            copy.pasteType === "PASTE_FORMULA" && copy.source?.sheetId === 1,
        )
        .every((copy) => copy.source!.startColumnIndex! > 7),
    ).toBe(true);
    expect(JSON.stringify(requests)).toContain("@bob");
    expect(JSON.stringify(requests)).toContain("=(H$6-H$8)/2");
    expect(JSON.stringify(requests)).toContain("=SUM(F11:I11)");
    expect(
      requests.some(
        (request) => request.repeatCell?.range?.startColumnIndex === 5,
      ),
    ).toBe(true);
  });

  it.each([
    ["Ghostz 2026", 120],
    ["FSN 2026", 100],
    ["DevTestSheet", 19],
  ] as const)(
    "allows safely rebased Share Total formulas at dynamic positions in %s",
    (worksheet, column) => {
      const spreadsheet = buildSpreadsheet();
      const sheet = spreadsheet.sheets![0]!;
      sheet.properties!.title = worksheet;
      sheet.properties!.gridProperties!.columnCount = column + 1;
      spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(
        `=IFERROR(VLOOKUP($A3,'${worksheet}'!$C$10:$Z$100,8,FALSE),0)`,
      );
      const rows = sheet.data![0]!.rowData!;
      rows[8]!.values![column] = text("Share Total");
      rows[9]!.values![column] = formula("=SUM(F10:G10)");
      rows[10]!.values![column] = formula("=SUM(F11:G11)");
      const snapshot = buildSnapshot();
      snapshot.userIds.push("222");
      snapshot.members!.push({
        userId: "222",
        displayName: "Altbob",
        discordTag: "altbob",
      });
      const requests = planPayoutSheetExport(spreadsheet, worksheet, snapshot);
      expect(requests).toContainEqual(
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 1, rowIndex: 10, columnIndex: 2 },
            rows: [{ values: [text("@altbob")] }],
          }),
        }),
      );
    },
  );

  it.each(["=SUM(F10:G11)", "=SUM(F11:G11)+5", "=SUM(F12:G12)"])(
    "rejects organizer-adjusted Share Total formula %s",
    (adjustment) => {
      const spreadsheet = buildSpreadsheet();
      const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      rows[8]!.values![9] = text("Share Total");
      rows[9]!.values![9] = formula("=SUM(F10:G10)");
      rows[10]!.values![9] = formula(adjustment);
      const snapshot = buildSnapshot();
      snapshot.userIds.push("222");
      snapshot.members!.push({
        userId: "222",
        displayName: "Bob",
        discordTag: "bob",
      });
      expect(() =>
        planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
      ).toThrow("next participant row contains existing data");
    },
  );

  it.each([12, 24])(
    "ignores mirrored Name and Discord columns at dynamic position %s",
    (nameColumn) => {
      const spreadsheet = buildSpreadsheet();
      const sheet = spreadsheet.sheets![0]!;
      sheet.properties!.gridProperties!.columnCount = nameColumn + 2;
      const rows = sheet.data![0]!.rowData!;
      rows[8]!.values![nameColumn] = text("Name");
      rows[8]!.values![nameColumn + 1] = text("Discord");
      rows[10]!.values![nameColumn] = formula("=A11");
      rows[10]!.values![nameColumn + 1] = text("@mirrored");
      const snapshot = buildSnapshot();
      snapshot.userIds.push("222");
      snapshot.members!.push({
        userId: "222",
        displayName: "Altbob",
        discordTag: "altbob",
      });
      const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
      expect(requests).toContainEqual(
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 1, rowIndex: 10, columnIndex: nameColumn },
            rows: [{ values: [text("Altbob")] }],
          }),
        }),
      );
      expect(requests).toContainEqual(
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: {
              sheetId: 1,
              rowIndex: 10,
              columnIndex: nameColumn + 1,
            },
            rows: [{ values: [text("@altbob")] }],
          }),
        }),
      );
      rows[10]!.values![0] = text("Existing member");
      expect(() =>
        planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
      ).toThrow("next participant row contains existing data");
    },
  );

  it.each(["other formula", "share total value", "name", "historical share"])(
    "still blocks occupied append rows containing %s",
    (kind) => {
      const spreadsheet = buildSpreadsheet();
      const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      rows[8]!.values![9] = text("Share Total");
      rows[10]!.values![9] = formula("=SUM(F11:G11)");
      if (kind === "other formula") rows[10]!.values![10] = formula("=1+2");
      if (kind === "share total value")
        rows[10]!.values![9] = { userEnteredValue: { numberValue: 0 } };
      if (kind === "name") rows[10]!.values![0] = text("Existing member");
      if (kind === "historical share")
        rows[10]!.values![5] = buildPendingShareCell(5, 3);
      const snapshot = buildSnapshot();
      snapshot.userIds.push("222");
      snapshot.members!.push({
        userId: "222",
        displayName: "Altbob",
        discordTag: "altbob",
      });
      expect(() =>
        planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
      ).toThrow("next participant row contains existing data");
    },
  );

  it.each([
    ["unsafe templates", "=123+456", "template formulas"],
    [
      "textual A3 references instead of row-relative lookups",
      '=IF("A3"="A3",VLOOKUP("alice",\'FSN 2026\'!$C$10:$Z$100,8,FALSE),0)',
      "template formulas",
    ],
    [
      "lookup ranges that miss the appended roster row",
      "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$10,8,FALSE),0)",
      "cover the participant rows",
    ],
    [
      "relative row bounds that shift when copied",
      "=IFERROR(VLOOKUP($A3,'FSN 2026'!C10:Z100,8,FALSE),0)",
      "template formulas",
    ],
  ])("rejects Combined %s", (_description, lookup, expectedError) => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(lookup);
    const snapshot = buildSnapshot();
    snapshot.userIds = ["222"];
    snapshot.members = [
      { userId: "222", displayName: "Bob", discordTag: "bob" },
    ];
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow(expectedError);
  });

  it("copies live guild SUM and color summaries for appended members", () => {
    const spreadsheet = buildSpreadsheet();
    const sheet = spreadsheet.sheets![0]!;
    sheet.properties!.gridProperties!.columnCount = 16;
    const rows = sheet.data![0]!.rowData!;
    rows[8]!.values![9] = text("Share Total");
    rows[9]!.values![9] = formula("=sum(D10:I10) - H10");
    rows[4]!.values![25] = text("EB 26/10");
    for (const [offset, color] of ["#8e7cc3", "#ffd966", "#00ff00"].entries()) {
      rows[9]!.values![10 + offset] = formula(
        `=sumByColor(ADDRESS(ROW($E10),COLUMN($E10))&\":\"&ADDRESS(ROW($I10),COLUMN($I10)), \"${color}\")${offset === 2 ? " -H10" : ""}`,
      );
    }
    rows[8]!.values![13] = text("Name");
    rows[8]!.values![14] = text("Discord");
    rows[9]!.values![13] = formula("=A10");
    rows[9]!.values![14] = formula("=C10");
    rows[10]!.values![9] = formula("=sum(D11:I11) - H11");
    const snapshot = buildSnapshot();
    snapshot.userIds.push("222");
    snapshot.members.push({
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
    for (const column of [9, 10, 11, 12]) {
      expect(requests).toContainEqual({
        copyPaste: {
          source: {
            sheetId: 1,
            startRowIndex: 9,
            endRowIndex: 10,
            startColumnIndex: column,
            endColumnIndex: column + 1,
          },
          destination: {
            sheetId: 1,
            startRowIndex: 10,
            endRowIndex: 11,
            startColumnIndex: column,
            endColumnIndex: column + 1,
          },
          pasteType: "PASTE_FORMULA",
        },
      });
    }
  });

  it.each([
    "=$J$10",
    "=SUM(D$10:I$10)-H10",
    "=SUM(D10:I10)-H$10",
    "=SUM(D10:I10)-G10",
    "=SUM(D10:Z10)-H10",
    '=sumByColor(ADDRESS(ROW($E$10),COLUMN($E$10))&":"&ADDRESS(ROW($I10),COLUMN($I10)), "#8e7cc3")',
    '=sumByColor(ADDRESS(ROW($E10),COLUMN($E11))&":"&ADDRESS(ROW($I10),COLUMN($I10)), "#8e7cc3")',
    '=sumByColor(ADDRESS(ROW($E10),COLUMN($E10))&":"&ADDRESS(ROW($I10),COLUMN($I10)), "#ffffff")',
  ])(
    "rejects unsafe guild template formula %s before copying it",
    (summary) => {
      const spreadsheet = buildSpreadsheet();
      const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      rows[9]!.values![10] = formula(summary);
      const snapshot = buildSnapshot();
      snapshot.userIds.push("222");
      snapshot.members!.push({
        userId: "222",
        displayName: "Bob",
        discordTag: "bob",
      });
      expect(() =>
        planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
      ).toThrow("row-relative SUM formulas");
    },
  );

  it("updates Combined VLOOKUP indices and ranges when run and spacer columns are inserted", () => {
    const requests = planPayoutSheetExport(
      buildSpreadsheet(),
      "FSN 2026",
      buildSnapshot(),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        updateCells: expect.objectContaining({
          start: { sheetId: 2, rowIndex: 2, columnIndex: 1 },
          rows: [
            {
              values: [
                formula(
                  "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$AB$100,10,FALSE),0)",
                ),
              ],
            },
          ],
        }),
      }),
    );
  });

  it.each([
    "=IFERROR(VLOOKUP($A3,DevTestSheet!$C$10:$Z$100,8,FALSE),0)",
    "=IFERROR(VLOOKUP($A3,DevTestSheet!$C$10:$Z$100,8,0),0)",
    "= IFERROR( VLOOKUP( $A3, DevTestSheet!$C$10:$Z$100, 8, FALSE ) , 0 ) ",
    "=IFERROR(VLOOKUP($A3,DevTestSheet!   $C$10 : $Z$100,8,FALSE),0)",
  ])("adjusts valid Combined lookup syntax: %s", (lookup) => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.properties!.title = "DevTestSheet";
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(lookup);
    const requests = planPayoutSheetExport(
      spreadsheet,
      "DevTestSheet",
      buildSnapshot(),
    );
    expect(JSON.stringify(requests)).toContain(
      "DevTestSheet!$C$10:$AB$100,10,FALSE)",
    );
  });

  it.each([
    "=INDEX('FSN 2026 Archive'!A:Z,1,1)",
    '=IF(TRUE,"FSN 2026!A1",0)',
    `=IF(TRUE,"${"A".repeat(20_000)}",0)`,
  ])(
    "ignores Combined formulas without an exact worksheet reference: %#",
    (lookup) => {
      const spreadsheet = buildSpreadsheet();
      spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2] =
        formula(lookup);
      expect(() =>
        planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()),
      ).not.toThrow();
    },
  );

  it("preserves escaped apostrophes in worksheet references", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.properties!.title = "Guild's 2026";
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(
      "=IFERROR(VLOOKUP($A3,'Guild''s 2026'!$C$10:$Z$100,8,FALSE),0)",
    );
    const requests = planPayoutSheetExport(
      spreadsheet,
      "Guild's 2026",
      buildSnapshot(),
    );
    expect(JSON.stringify(requests)).toContain(
      "'Guild''s 2026'!$C$10:$AB$100,10,FALSE",
    );
  });

  it("accepts live Combined XLOOKUPs against mirrored Discord columns without rewriting them", () => {
    const spreadsheet = buildSpreadsheet();
    const sheet = spreadsheet.sheets![0]!;
    sheet.properties!.title = "Ghostz 2026";
    sheet.properties!.gridProperties!.columnCount = 126;
    sheet.data![0]!.rowData![8]!.values![125] = text("Discord");
    const combinedRow = spreadsheet.sheets![1]!.data![0]!.rowData![2]!;
    combinedRow.values = [
      text("@alice"),
      ...["DR", "DS", "DT", "DQ"].map((column) =>
        formula(
          `=XLOOKUP(A3,'Ghostz 2026'!DV:DV, 'Ghostz 2026'!${column}:${column}, 0)`,
        ),
      ),
    ];
    const snapshot = buildSnapshot();
    snapshot.userIds.push("222");
    snapshot.members!.push({
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    const requests = planPayoutSheetExport(
      spreadsheet,
      "Ghostz 2026",
      snapshot,
    );
    expect(requests.some((request) => request.insertDimension)).toBe(true);
    expect(
      requests.filter(
        (request) =>
          request.copyPaste?.source?.sheetId === 2 &&
          request.copyPaste.pasteType === "PASTE_FORMULA",
      ),
    ).toHaveLength(4);
    expect(
      requests.some(
        (request) =>
          request.updateCells?.start?.sheetId === 2 &&
          request.updateCells.start.columnIndex !== 0,
      ),
    ).toBe(false);
  });

  it.each([
    "=XLOOKUP(A3,'FSN 2026'!A:A,'FSN 2026'!J:J,0)",
    "=XLOOKUP(A3,'FSN 2026'!C:C,'Other'!J:J,0)",
    "=XLOOKUP($A$3,'FSN 2026'!C:C,'FSN 2026'!J:J,0)",
    "=XLOOKUP(A3,'FSN 2026'!$C$10:$C$10,'FSN 2026'!$J$10:$J$10,0)",
  ])("rejects unsafe Combined XLOOKUPs: %s", (lookup) => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(lookup);
    const snapshot = buildSnapshot();
    snapshot.userIds.push("222");
    snapshot.members!.push({
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow();
  });

  it("rejects unsupported Combined lookups before inserting columns", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(
      "=INDEX('FSN 2026'!$C$10:$Z$100,MATCH($A3,'FSN 2026'!$C$10:$C$100,0),8)",
    );
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", buildSnapshot()),
    ).toThrow("Combined template formulas");
  });

  it("rejects absolute tag references and incorrect roster headers", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    snapshot.userIds = ["222"];
    snapshot.members = [
      { userId: "222", displayName: "Bob", discordTag: "bob" },
    ];
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1] = formula(
      "=VLOOKUP($A$3,'FSN 2026'!C:Z,8,FALSE)",
    );
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("template formulas");
    spreadsheet.sheets![0]!.data![0]!.rowData![8]!.values = [];
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("roster headers");
  });

  it("does not insert again after a successful but unconfirmed write", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);
    expect(planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot)).toEqual(
      [],
    );
  });

  it("recolors only purple cells in the moved Export ID column", () => {
    const spreadsheet = buildSpreadsheet();
    const sheet = spreadsheet.sheets![0]!;
    const rows = sheet.data![0]!.rowData!;
    rows[4]!.values![7] = {};
    rows[4]!.values![8] = text("Unclaimed");
    rows[5]!.values![7] = {
      userEnteredValue: { stringValue: "Run title" },
      userEnteredFormat: {
        backgroundColor: { red: 142 / 255, green: 124 / 255, blue: 195 / 255 },
      },
    };
    rows[7]!.values![7] = {
      userEnteredValue: { numberValue: 25 },
      userEnteredFormat: {
        backgroundColor: { red: 142 / 255, green: 124 / 255, blue: 195 / 255 },
      },
    };
    rows[9]!.values![7] = {
      userEnteredValue: { formulaValue: "=custom-financial-formula()" },
      userEnteredFormat: {
        backgroundColor: { red: 142 / 255, green: 124 / 255, blue: 195 / 255 },
      },
    };
    sheet.developerMetadata = [
      {
        metadataKey: PAYOUT_EXPORT_METADATA_KEY,
        metadataValue: "export-one",
        location: {
          dimensionRange: {
            sheetId: 1,
            dimension: "COLUMNS",
            startIndex: 7,
            endIndex: 8,
          },
        },
      },
    ];

    const requests = planPayoutSheetFinalization(
      spreadsheet,
      "FSN 2026",
      "export-one",
      "ready",
    );

    expect(
      requests
        .filter((request) => request.updateCells)
        .map((request) => request.updateCells?.start),
    ).toEqual([
      { sheetId: 1, rowIndex: 5, columnIndex: 7 },
      { sheetId: 1, rowIndex: 7, columnIndex: 7 },
      { sheetId: 1, rowIndex: 9, columnIndex: 7 },
    ]);
    for (const request of requests.filter((item) => item.updateCells)) {
      expect(request.updateCells?.fields).toContain(
        "userEnteredFormat.backgroundColorStyle",
      );
      expect(request.updateCells?.rows?.[0]?.values?.[0]).toEqual({
        userEnteredFormat: {
          backgroundColor: { red: 1, green: 217 / 255, blue: 102 / 255 },
        },
      });
      expect(
        request.updateCells?.rows?.[0]?.values?.[0]?.userEnteredValue,
      ).toBeUndefined();
    }
    expect(rows[9]!.values![7]!.userEnteredValue?.formulaValue).toBe(
      "=custom-financial-formula()",
    );
    expect(rows[9]!.values![5]!.userEnteredFormat?.backgroundColor).toEqual({
      red: 142 / 255,
      green: 124 / 255,
      blue: 195 / 255,
    });
    expect(requests.slice(-2)).toEqual([
      {
        insertDimension: {
          range: {
            sheetId: 1,
            dimension: "COLUMNS",
            startIndex: 8,
            endIndex: 9,
          },
          inheritFromBefore: true,
        },
      },
      {
        deleteDimension: {
          range: {
            sheetId: 1,
            dimension: "COLUMNS",
            startIndex: 8,
            endIndex: 9,
          },
        },
      },
    ]);
  });

  it("deletes only the exact identified column for cancellation", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);

    expect(
      planPayoutSheetFinalization(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        "cancelled",
      ),
    ).toEqual([
      {
        deleteDimension: {
          range: {
            sheetId: 1,
            dimension: "COLUMNS",
            startIndex: 6,
            endIndex: 7,
          },
        },
      },
    ]);
  });

  it("plans and verifies green no-share cells without changing financial values", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 1);
    delete rows[9]!.values![6]!.userEnteredValue;
    const requests = planPayoutSheetFinalization(
      spreadsheet,
      "FSN 2026",
      snapshot.identifier,
      "done-no-share",
    );
    for (const request of requests.filter((item) => item.updateCells)) {
      const update = request.updateCells!;
      expect(update.rows![0]!.values![0]).toEqual({
        userEnteredFormat: { backgroundColor: { red: 0, green: 1, blue: 0 } },
      });
      rows[update.start!.rowIndex!]!.values![6]!.userEnteredFormat = {
        backgroundColor: NO_SHARE_COLOR,
      };
    }
    expect(() =>
      assertPayoutFinalizationShareColors(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        snapshot.members!,
        "done-no-share",
      ),
    ).not.toThrow();
    rows[9]!.values![6]!.effectiveFormat = {
      backgroundColor: READY_SHARE_COLOR,
    };
    expect(() =>
      assertPayoutFinalizationShareColors(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        snapshot.members!,
        "done-no-share",
      ),
    ).toThrow("not confirmed green");
    expect(rows[9]!.values![6]!.userEnteredValue).toBeUndefined();
  });

  it.each([
    { userEnteredValue: { numberValue: 0 } },
    { effectiveValue: { numberValue: 123 } },
    { userEnteredValue: { numberValue: -123 } },
    {
      userEnteredValue: { formulaValue: "=0" },
      effectiveValue: { numberValue: 0 },
    },
    {
      userEnteredValue: { formulaValue: '=""' },
      effectiveValue: { stringValue: "" },
    },
    { effectiveValue: { errorValue: { type: "ERROR" } } },
  ])(
    "rejects uncleared no-share cells, even outside the saved roster: %j",
    (value) => {
      const spreadsheet = buildSpreadsheet();
      const snapshot = buildSnapshot();
      linkColumn(spreadsheet, snapshot);
      const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      rows[12]!.values![6] = value;

      expect(() =>
        planPayoutSheetFinalization(
          spreadsheet,
          "FSN 2026",
          snapshot.identifier,
          "done-no-share",
        ),
      ).toThrow("Clear participant cell G13 manually");
    },
  );

  it.each([
    [3_333, true],
    [3_332.33, true],
    [3_332.32, false],
    [0, false],
  ])(
    "handles rounded Combined balance %s with a one-zeny tolerance",
    (total, accepted) => {
      const spreadsheet = buildSpreadsheet();
      const snapshot = buildSnapshot();
      linkColumn(spreadsheet, snapshot);
      spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] = {
        userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
        effectiveValue: { numberValue: 3_333.33 },
      };
      spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: total },
      };
      const read = () =>
        readPayoutFinalizationShareAmounts(
          spreadsheet,
          "FSN 2026",
          snapshot.identifier,
          "499171225046876170",
          snapshot.members!,
          new Map([["111", 0]]),
        );
      if (accepted) {
        expect(read()).toEqual([
          { userId: "111", thisRun: 3_333.33, totalUnclaimed: total },
        ]);
      } else {
        expect(read).toThrow("has not yet included this run");
      }
    },
  );

  it("uses a unique exact Export ID note when column metadata is missing", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.data![0]!.rowData![4]!.values![6] = {
      userEnteredValue: { stringValue: "EB 27/10" },
      note: "export-one",
    };
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] =
      buildPendingShareCell(6, 1);

    const requests = planPayoutSheetFinalization(
      spreadsheet,
      "FSN 2026",
      "export-one",
      "ready",
    );

    expect(requests.filter((request) => request.updateCells)).toHaveLength(1);
    expect(requests[0]!.updateCells?.start).toEqual({
      sheetId: 1,
      rowIndex: 9,
      columnIndex: 6,
    });
  });

  it("rejects an Export ID note in the wrong worksheet", () => {
    const spreadsheet = buildSpreadsheet();
    const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    combinedRows.push({ values: [] }, { values: [{ note: "export-one" }] });
    expect(() =>
      planPayoutSheetFinalization(
        spreadsheet,
        "FSN 2026",
        "export-one",
        "ready",
      ),
    ).toThrow("note is not in the configured payout worksheet");
  });

  it("reads evaluated run and Combined Share Ready values by exported member", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);
    const sheetRows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    sheetRows[9]!.values![6] = {
      userEnteredValue: { formulaValue: "=(G$6-G$8)/1" },
      effectiveValue: { numberValue: 100_000 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
      effectiveFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    combinedRows[2]!.values![2] = {
      userEnteredValue: { formulaValue: "=sumByColor(...)" },
      effectiveValue: { numberValue: 250_000 },
    };

    expect(
      readPayoutFinalizationShareAmounts(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        "499171225046876170",
        snapshot.members!,
      ),
    ).toEqual([{ userId: "111", thisRun: 100_000, totalUnclaimed: 250_000 }]);
  });

  it.each(["DevTestSheet", "FSN 2026", "Ghostz 2026"])(
    "reads rows 6 and 8 only from the linked run in %s",
    (worksheet) => {
      const spreadsheet = buildSpreadsheet();
      const snapshot = buildSnapshot();
      linkColumn(spreadsheet, snapshot);
      const sheet = spreadsheet.sheets![0]!;
      sheet.properties!.title = worksheet;
      const rows = sheet.data![0]!.rowData!;
      rows[4]!.values![7] = {};
      rows[4]!.values![8] = text("Unclaimed");
      sheet.developerMetadata![0]!.location!.dimensionRange!.startIndex = 7;
      sheet.developerMetadata![0]!.location!.dimensionRange!.endIndex = 8;
      rows[5]!.values![6] = { effectiveValue: { numberValue: 999_999 } };
      rows[7]!.values![6] = { effectiveValue: { numberValue: 888_888 } };
      rows[5]!.values![7] = {
        userEnteredValue: { formulaValue: "=SUM(100000,50000)" },
        effectiveValue: { numberValue: 150_000 },
      };
      rows[7]!.values![7] = { effectiveValue: { numberValue: 0 } };

      expect(
        readPayoutFinalizationTotals(
          spreadsheet,
          worksheet,
          snapshot.identifier,
        ),
      ).toEqual({ totalEarned: 150_000, reimbursements: 0 });
      expect(() =>
        readPayoutFinalizationTotals(
          spreadsheet,
          "Other guild",
          snapshot.identifier,
        ),
      ).toThrow("not in the configured payout worksheet");
    },
  );

  it.each([5, 7])(
    "rejects missing or unevaluated row %i totals instead of using zero",
    (row) => {
      const spreadsheet = buildSpreadsheet();
      const snapshot = buildSnapshot();
      linkColumn(spreadsheet, snapshot);
      const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      for (const invalid of [
        {},
        { userEnteredValue: { formulaValue: "=SUM(1,2)" } },
        { effectiveValue: { stringValue: "Loading..." } },
        { effectiveValue: { numberValue: Number.NaN } },
        { effectiveValue: { numberValue: Number.POSITIVE_INFINITY } },
      ]) {
        rows[5]!.values![6] = { effectiveValue: { numberValue: 150_000 } };
        rows[7]!.values![6] = { effectiveValue: { numberValue: 50_000 } };
        rows[row]!.values![6] = invalid;
        expect(() =>
          readPayoutFinalizationTotals(
            spreadsheet,
            "FSN 2026",
            snapshot.identifier,
          ),
        ).toThrow("must be evaluated numbers");
      }
    },
  );

  it.each(["Loading...", "-"])(
    "rejects unevaluated payout display text instead of treating %s as zero",
    (displayText) => {
      const spreadsheet = buildSpreadsheet();
      const snapshot = buildSnapshot();
      linkColumn(spreadsheet, snapshot);
      const runCell: sheets_v4.Schema$CellData = {
        ...buildPendingShareCell(6, 1),
        effectiveValue: { stringValue: displayText },
        userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
        effectiveFormat: { backgroundColor: READY_SHARE_COLOR },
      };
      spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] = runCell;
      const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
      combinedRows[2]!.values![2] = {
        effectiveValue: { numberValue: 250_000 },
      };
      const combinedCell = combinedRows[2]!.values![2]!;

      expect(() =>
        readPayoutFinalizationShareAmounts(
          spreadsheet,
          "FSN 2026",
          snapshot.identifier,
          "499171225046876170",
          snapshot.members!,
        ),
      ).toThrow("evaluated numeric payout amounts");

      runCell.effectiveValue = { numberValue: 100_000 };
      combinedCell.effectiveValue = { stringValue: displayText };
      expect(() =>
        readPayoutFinalizationShareAmounts(
          spreadsheet,
          "FSN 2026",
          snapshot.identifier,
          "499171225046876170",
          snapshot.members!,
        ),
      ).toThrow("evaluated numeric payout amounts");
    },
  );

  it("rejects duplicate Export ID notes rather than guessing a column", () => {
    const spreadsheet = buildSpreadsheet();
    spreadsheet.sheets![0]!.data![0]!.rowData![4]!.values![6] = {
      note: "export-one",
    };
    spreadsheet.sheets![0]!.data![0]!.rowData![4]!.values![5] = {
      note: "export-one",
    };

    expect(() =>
      planPayoutSheetFinalization(
        spreadsheet,
        "FSN 2026",
        "export-one",
        "ready",
      ),
    ).toThrow("Duplicate Export ID cell notes");
  });

  it.each([
    [
      "missing",
      (spreadsheet: sheets_v4.Schema$Spreadsheet) => {
        spreadsheet.sheets![0]!.developerMetadata = [];
      },
      "no linked",
    ],
    [
      "duplicate",
      (spreadsheet: sheets_v4.Schema$Spreadsheet) => {
        const marker = spreadsheet.sheets![0]!.developerMetadata![0]!;
        const duplicate = structuredClone(marker);
        duplicate.location!.dimensionRange!.startIndex = 5;
        duplicate.location!.dimensionRange!.endIndex = 6;
        spreadsheet.sheets![0]!.developerMetadata!.push(duplicate);
      },
      "Duplicate",
    ],
    [
      "malformed",
      (spreadsheet: sheets_v4.Schema$Spreadsheet) => {
        spreadsheet.sheets![0]!.developerMetadata![0]!.location!.dimensionRange!.endIndex = 8;
      },
      "Invalid Export ID",
    ],
    [
      "wrong worksheet",
      (spreadsheet: sheets_v4.Schema$Spreadsheet) => {
        spreadsheet.sheets![0]!.developerMetadata = [];
        spreadsheet.sheets![1]!.developerMetadata = [
          {
            metadataKey: PAYOUT_EXPORT_METADATA_KEY,
            metadataValue: "export-one",
            location: {
              dimensionRange: {
                sheetId: 2,
                dimension: "COLUMNS",
                startIndex: 6,
                endIndex: 7,
              },
            },
          },
        ];
      },
      "not in the configured",
    ],
    [
      "out of area",
      (spreadsheet: sheets_v4.Schema$Spreadsheet) => {
        spreadsheet.sheets![0]!.developerMetadata![0]!.location!.dimensionRange!.startIndex = 7;
        spreadsheet.sheets![0]!.developerMetadata![0]!.location!.dimensionRange!.endIndex = 8;
      },
      "outside the expected",
    ],
  ])("rejects %s Export ID metadata", (_name, mutate, message) => {
    const spreadsheet = buildSpreadsheet();
    linkColumn(spreadsheet, buildSnapshot());
    (mutate as (sheet: sheets_v4.Schema$Spreadsheet) => void)(spreadsheet);
    expect(() =>
      planPayoutSheetFinalization(
        spreadsheet,
        "FSN 2026",
        "export-one",
        "ready",
      ),
    ).toThrow(message as string);
  });

  it("accepts duplicate Export ID markers only when they identify the same column", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);
    const sheet = spreadsheet.sheets![0]!;
    sheet.developerMetadata!.push(
      structuredClone(sheet.developerMetadata![0]!),
    );
    sheet.data![0]!.rowData![9]!.values![6] = buildPendingShareCell(6, 1);

    expect(
      getPayoutFinalizationColumnName(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).toBe("Previous run");
    expect(
      isPayoutSnapshotApplied(spreadsheet, "FSN 2026", {
        ...snapshot,
        vendor: "",
      }),
    ).toBe(true);
    sheet.developerMetadata![1]!.location!.dimensionRange!.startIndex = 5;
    sheet.developerMetadata![1]!.location!.dimensionRange!.endIndex = 6;
    expect(() =>
      isPayoutSnapshotApplied(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("Duplicate Export ID metadata");
    expect(() =>
      getPayoutFinalizationColumnName(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).toThrow("Duplicate Export ID metadata");
  });

  it("updates only the linked vendor cell and never guesses a legacy column", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    snapshot.mode = "vendor";
    snapshot.createIfMissing = false;
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("older export");
    linkColumn(spreadsheet, snapshot);
    const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.updateCells?.start).toEqual({
      sheetId: 1,
      rowIndex: 6,
      columnIndex: 6,
    });
  });

  it("preserves monetary inputs on pending roster edits and rejects processed runs", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    linkColumn(spreadsheet, snapshot);
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] =
      buildPendingShareCell(6, 1);
    const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);
    expect(requests.some((request) => request.insertDimension)).toBe(false);
    expect(
      requests.some((request) =>
        [5, 7].includes(request.updateCells?.start?.rowIndex ?? -1),
      ),
    ).toBe(false);
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredValue =
      { formulaValue: "=(G$6-G$8)/2" };
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("manually changed");
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] =
      buildPendingShareCell(6, 1);
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6]!.effectiveFormat =
      { backgroundColor: { green: 1 } };
    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("processed");
  });

  it("validates edits against the last synced participant count", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    linkColumn(spreadsheet, snapshot);
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] =
      buildPendingShareCell(6, 1);
    snapshot.userIds.push("222");
    snapshot.members!.push({
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [snapshot.members[0]!];

    const requests = planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot);

    expect(JSON.stringify(requests)).toContain("=(G$6-G$8)/2");
  });

  it("accepts a matching target roster after an uncertain previous write", () => {
    const spreadsheet = buildSpreadsheet();
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 2);
    rows[10]!.values![0] = text("Bob");
    rows[10]!.values![2] = text("@bob");
    rows[10]!.values![6] = buildPendingShareCell(6, 2);
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    linkColumn(spreadsheet, snapshot);
    snapshot.userIds.push("222");
    snapshot.members!.push({
      userId: "222",
      displayName: "Bob",
      discordTag: "bob",
    });
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [snapshot.members[0]!];
    snapshot.previousPendingRoster = {
      userIds: ["111"],
      members: [snapshot.members[0]!],
    };

    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).not.toThrow();
  });

  it("rejects a cleared cell for a previously synced participant", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    snapshot.mode = "roster";
    linkColumn(spreadsheet, snapshot);
    snapshot.syncedParticipantCount = 1;
    snapshot.syncedMembers = [...snapshot.members!];
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] = {
      userEnteredFormat: {
        backgroundColor: { red: 1, green: 1, blue: 1 },
      },
    };

    expect(() =>
      planPayoutSheetExport(spreadsheet, "FSN 2026", snapshot),
    ).toThrow("manually changed");
  });

  it("resolves the finalization column name from metadata or its exact note", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);

    expect(
      getPayoutFinalizationColumnName(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).toBe("Previous run");

    const sheet = spreadsheet.sheets![0]!;
    sheet.developerMetadata = [];
    sheet.data![0]!.rowData![4]!.values![6] = {
      ...text("Current run"),
      note: snapshot.identifier,
    };
    expect(
      getPayoutFinalizationColumnName(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).toBe("Current run");

    sheet.data![0]!.rowData![4]!.values![6] = {
      note: snapshot.identifier,
    };
    expect(() =>
      getPayoutFinalizationColumnName(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).toThrow("has no name in row 5");
  });

  it("verifies finalization-column deletion by both metadata and note", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);

    expect(() =>
      assertPayoutFinalizationColumnRemoved(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).toThrow("still present after deletion");

    const sheet = spreadsheet.sheets![0]!;
    sheet.developerMetadata = [];
    sheet.data![0]!.rowData![4]!.values![6] = {
      ...text("Previous run"),
      note: snapshot.identifier,
    };
    expect(() =>
      assertPayoutFinalizationColumnRemoved(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).toThrow("still present after deletion");

    sheet.data![0]!.rowData![4]!.values![6] = text("Previous run");
    expect(() =>
      assertPayoutFinalizationColumnRemoved(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
      ),
    ).not.toThrow();
    expect(() =>
      assertPayoutFinalizationColumnRemoved(
        spreadsheet,
        "Missing worksheet",
        snapshot.identifier,
      ),
    ).toThrow("could not be verified after deletion");
  });

  it("reads payout cell fallbacks and pending colors from Sheets formats", () => {
    expect(payoutCellText()).toBe("");
    expect(
      payoutCellText({
        effectiveValue: { stringValue: "evaluated" },
        userEnteredValue: { stringValue: "entered" },
      }),
    ).toBe("evaluated");
    expect(
      payoutCellText({ userEnteredValue: { stringValue: "entered" } }),
    ).toBe("entered");

    expect(hasPendingColor()).toBe(false);
    expect(
      hasPendingColor({
        effectiveFormat: {
          backgroundColorStyle: { rgbColor: PENDING_SHARE_COLOR },
        },
      }),
    ).toBe(true);
    expect(
      hasPendingColor({
        userEnteredFormat: { backgroundColor: PENDING_SHARE_COLOR },
      }),
    ).toBe(true);
    expect(hasPendingColor({ effectiveFormat: { backgroundColor: {} } })).toBe(
      false,
    );
  });

  it("reads Combined Share Ready amounts and rejects missing identities or values", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
      effectiveValue: { numberValue: 25_000 },
    };

    expect(
      readPayoutCombinedShareReadyAmounts(
        spreadsheet,
        "499171225046876170",
        snapshot.members!,
      ),
    ).toEqual(new Map([["111", 25_000]]));
    expect(() =>
      readPayoutCombinedShareReadyAmounts(
        spreadsheet,
        "499171225046876170",
        [],
      ),
    ).toThrow("participant identities are unavailable");
    expect(() =>
      readPayoutCombinedShareReadyAmounts(
        spreadsheet,
        "missing-guild",
        snapshot.members!,
      ),
    ).toThrow("Share Ready column could not be located");

    spreadsheet.sheets![1]!.data![0]!.rowData![1]!.values![2] =
      text("Available");
    expect(() =>
      readPayoutCombinedShareReadyAmounts(
        spreadsheet,
        "499171225046876170",
        snapshot.members!,
      ),
    ).toThrow("Share Ready column could not be located");
    spreadsheet.sheets = spreadsheet.sheets!.filter(
      (sheet) => sheet.properties?.title !== "Combined",
    );
    expect(() =>
      readPayoutCombinedShareReadyAmounts(
        spreadsheet,
        "499171225046876170",
        snapshot.members!,
      ),
    ).toThrow("Combined payout worksheet is missing");

    spreadsheet.sheets = [
      buildSpreadsheet().sheets![0]!,
      buildSpreadsheet().sheets![1]!,
    ];
    spreadsheet.sheets[1]!.data![0]!.rowData![2]!.values![2] = text("Loading");
    expect(() =>
      readPayoutCombinedShareReadyAmounts(
        spreadsheet,
        "499171225046876170",
        snapshot.members!,
      ),
    ).toThrow("is not an evaluated number yet");

    snapshot.members![0]!.discordTag = "missing-player";
    expect(() =>
      readPayoutCombinedShareReadyAmounts(
        spreadsheet,
        "499171225046876170",
        snapshot.members!,
      ),
    ).toThrow("Could not find the Combined payout row");
  });

  it("recognizes applied pending exports and retained tag migrations", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[5]!.values![6] = {
      userEnteredValue: { numberValue: 0 },
      userEnteredFormat: {
        backgroundColor: { red: 142 / 255, green: 124 / 255, blue: 195 / 255 },
      },
    };
    rows[6]!.values![6] = text(snapshot.vendor);
    rows[7]!.values![6] = {
      userEnteredValue: { numberValue: 0 },
      userEnteredFormat: {
        backgroundColor: { red: 142 / 255, green: 124 / 255, blue: 195 / 255 },
      },
    };
    rows[9]!.values![6] = buildPendingShareCell(6, 1);

    expect(isPayoutSnapshotApplied(spreadsheet, "FSN 2026", snapshot)).toBe(
      true,
    );
    rows[6]!.values![6] = text("Different vendor");
    expect(isPayoutSnapshotApplied(spreadsheet, "FSN 2026", snapshot)).toBe(
      false,
    );
    rows[6]!.values![6] = text(snapshot.vendor);
    rows[9]!.values![6] = text("processed");
    expect(isPayoutSnapshotApplied(spreadsheet, "FSN 2026", snapshot)).toBe(
      false,
    );

    expect(requiresPayoutIdentityMigration(snapshot)).toBe(false);
    snapshot.syncedMembers = [
      { ...snapshot.members![0]!, discordTag: "old-alice" },
    ];
    expect(requiresPayoutIdentityMigration(snapshot)).toBe(true);
  });

  it("rejects finalization until participant rows are confirmed and purple cells are gone", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);

    expect(() =>
      assertPayoutFinalizationShareColors(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        [],
      ),
    ).toThrow("participant identities are unavailable");

    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] = {
      userEnteredFormat: { backgroundColor: PENDING_SHARE_COLOR },
    };
    expect(() =>
      assertPayoutFinalizationShareColors(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        snapshot.members!,
      ),
    ).toThrow("still purple");

    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] = {
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    expect(() =>
      assertPayoutFinalizationShareColors(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        [{ ...snapshot.members![0]!, discordTag: "missing-player" }],
      ),
    ).toThrow("not confirmed yellow");
  });

  it("refuses to recolor a cell whose effective and entered formats differ", () => {
    const spreadsheet = buildSpreadsheet();
    const snapshot = buildSnapshot();
    linkColumn(spreadsheet, snapshot);
    const pendingCell = buildPendingShareCell(6, 1);
    pendingCell.effectiveFormat = { backgroundColor: PENDING_SHARE_COLOR };
    pendingCell.userEnteredFormat = { backgroundColor: READY_SHARE_COLOR };
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6] = pendingCell;

    expect(() =>
      planPayoutSheetFinalization(
        spreadsheet,
        "FSN 2026",
        snapshot.identifier,
        "ready",
      ),
    ).toThrow("Effective share formatting cannot be safely changed");
  });

  it("returns false for an export without a managed run column", () => {
    const spreadsheet = buildSpreadsheet();
    expect(
      isPayoutSnapshotApplied(spreadsheet, "FSN 2026", buildSnapshot()),
    ).toBe(false);
  });

  it("rejects retained tag aliases that collide with another current participant", () => {
    const snapshot = buildSnapshot();
    snapshot.members = [
      { userId: "111", displayName: "Alice", discordTag: "renamed" },
      { userId: "222", displayName: "Bob", discordTag: "alice" },
    ];
    snapshot.userIds.push("222");
    snapshot.syncedMembers = [
      { userId: "111", displayName: "Alice", discordTag: "alice" },
    ];

    expect(() => requiresPayoutIdentityMigration(snapshot)).toThrow(
      "Discord tag migration is ambiguous",
    );
  });
});
