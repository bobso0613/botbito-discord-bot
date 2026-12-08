import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, jest } from "@jest/globals";
import type { sheets_v4 } from "googleapis";
import { nativePayoutFormula } from "./payout-native-summaries.js";

type MockCell = {
  value: unknown;
  formula: string;
  color?: string;
  error?: string;
};

const script = readFileSync(
  resolve(process.cwd(), "scripts/payout-native-summaries.gs"),
  "utf8",
);

const colorRgb = (hex?: string) => {
  if (!hex) return undefined;
  return {
    red: Number.parseInt(hex.slice(1, 3), 16) / 255,
    green: Number.parseInt(hex.slice(3, 5), 16) / 255,
    blue: Number.parseInt(hex.slice(5, 7), 16) / 255,
  };
};

const makeWorkbook = () => {
  const rows: MockCell[][] = Array.from({ length: 11 }, () =>
    Array.from({ length: 13 }, () => ({ value: "", formula: "" })),
  );
  const set = (row: number, column: number, value: unknown, formula = "", color?: string) => {
    rows[row - 1]![column - 1] = { value, formula, color };
  };
  set(5, 10, "Unclaimed");
  set(9, 3, "Discord");
  set(9, 5, "Run 1");
  set(9, 6, "Run 2");
  set(9, 11, "Pending");
  set(9, 12, "Share Ready");
  set(9, 13, "Distributed");
  set(11, 3, "@alice");
  set(11, 5, 10, "", "#8e7cc3");
  set(11, 6, 20, "", "#8e7cc3");
  set(11, 7, 0);
  set(11, 8, 5, "", "#00ff00");
  set(11, 9, "");
  const row = 11;
  set(
    row,
    11,
    0,
    '=sumByColor(ADDRESS(ROW($E11),COLUMN($E11))&":"&ADDRESS(ROW($I11),COLUMN($I11)), "#8e7cc3")',
  );
  set(
    row,
    12,
    0,
    '=sumByColor(ADDRESS(ROW($E11),COLUMN($E11))&":"&ADDRESS(ROW($I11),COLUMN($I11)), "#ffd966")',
  );
  set(
    row,
    13,
    0,
    '=sumByColor(ADDRESS(ROW($E11),COLUMN($E11))&":"&ADDRESS(ROW($I11),COLUMN($I11)), "#00ff00")-J11',
  );
  const metadata: sheets_v4.Schema$DeveloperMetadata[] = [];
  const conditionalFormats: Array<Record<string, unknown>> = [];
  const requests: sheets_v4.Schema$Request[][] = [];
  const sheet = {
    getName: () => "Guild A",
    getSheetId: () => 41,
    getLastRow: () => rows.length,
    getLastColumn: () => rows[0]!.length,
    getRange: (startRow: number, startColumn: number, rowCount: number, columnCount: number) => ({
      getValues: () =>
        rows
          .slice(startRow - 1, startRow - 1 + rowCount)
          .map((values) =>
            values.slice(startColumn - 1, startColumn - 1 + columnCount).map((cell) => cell.value),
          ),
      getFormulas: () =>
        rows
          .slice(startRow - 1, startRow - 1 + rowCount)
          .map((values) =>
            values
              .slice(startColumn - 1, startColumn - 1 + columnCount)
              .map((cell) => cell.formula),
          ),
    }),
  };
  const spreadsheet = {
    getId: () => "spreadsheet-test-id",
    getSheetByName: (name: string) => (name === "Guild A" ? sheet : null),
    toast: jest.fn(),
  };
  const lock = { tryLock: jest.fn(() => true), releaseLock: jest.fn() };
  const properties = new Map<string, string>();
  const triggers: Array<{
    getHandlerFunction: () => string;
    getTriggerSourceId: () => string;
    getEventType: () => string;
  }> = [];
  const context = {
    PAYOUT_SUMMARY_TAB_ALLOWLIST: ["Guild A"],
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      getUi: () => ({
        createMenu: () => ({
          addItem() {
            return this;
          },
          addSeparator() {
            return this;
          },
          addToUi: jest.fn(),
        }),
        showModalDialog: jest.fn(),
      }),
    },
    Sheets: {
      Spreadsheets: {
        get: jest.fn(() => ({
          sheets: [
            {
              properties: { title: "Guild A", sheetId: 41 },
              developerMetadata: metadata.filter((entry) => entry.location?.sheetId !== undefined),
              conditionalFormats: [...conditionalFormats],
              data: [
                {
                  startRow: 0,
                  startColumn: 0,
                  columnMetadata: Array.from({ length: rows[0]!.length }, (_, column) => ({
                    developerMetadata: metadata.filter(
                      (entry) => entry.location?.dimensionRange?.startIndex === column,
                    ),
                  })),
                  rowData: rows.map((cells) => ({
                    values: cells.map((cell) => ({
                      userEnteredValue: cell.formula
                        ? { formulaValue: cell.formula }
                        : cell.value === ""
                          ? undefined
                          : typeof cell.value === "number"
                            ? { numberValue: cell.value }
                            : { stringValue: String(cell.value) },
                      effectiveValue:
                        cell.error !== undefined
                          ? { errorValue: { message: cell.error } }
                          : typeof cell.value === "number"
                            ? { numberValue: cell.value }
                            : cell.value === ""
                              ? undefined
                              : { stringValue: String(cell.value) },
                      effectiveFormat: cell.color
                        ? { backgroundColor: colorRgb(cell.color) }
                        : {},
                      userEnteredFormat: cell.color
                        ? { backgroundColor: colorRgb(cell.color) }
                        : {},
                    })),
                  })),
                },
              ],
            },
          ],
        })),
        batchUpdate: jest.fn(({ requests: batchRequests }: { requests: sheets_v4.Schema$Request[] }) => {
          requests.push(batchRequests);
          for (const request of batchRequests) {
            if (request.updateCells) {
              const { range, rows: updatedRows } = request.updateCells;
              updatedRows!.forEach((updatedRow, rowOffset: number) => {
                updatedRow.values!.forEach((cell, columnOffset: number) => {
                  rows[range!.startRowIndex! + rowOffset]![range!.startColumnIndex! + columnOffset]!.formula =
                    cell.userEnteredValue!.formulaValue!;
                });
              });
            }
            if (request.createDeveloperMetadata) {
              metadata.push({
                ...request.createDeveloperMetadata.developerMetadata,
                metadataId: metadata.length + 100,
              });
            }
            if (request.deleteDeveloperMetadata) {
              const lookup: sheets_v4.Schema$DeveloperMetadataLookup =
                request.deleteDeveloperMetadata.dataFilter!.developerMetadataLookup!;
              const index = metadata.findIndex((entry) => entry.metadataId === lookup.metadataId);
              if (index >= 0) metadata.splice(index, 1);
            }
          }
          return {};
        }),
      },
    },
    PropertiesService: {
      getDocumentProperties: () => ({
        getProperty: (key: string) => properties.get(key) ?? null,
        setProperty: (key: string, value: string) => {
          properties.set(key, value);
        },
        deleteProperty: (key: string) => properties.delete(key),
      }),
    },
    LockService: { getDocumentLock: () => lock },
    ScriptApp: {
      EventType: { ON_CHANGE: "ON_CHANGE", ON_EDIT: "ON_EDIT" },
      getProjectTriggers: () => [...triggers],
      deleteTrigger: (trigger: unknown) => {
        const index = triggers.indexOf(trigger as (typeof triggers)[number]);
        if (index >= 0) triggers.splice(index, 1);
      },
      newTrigger: (handler: string) => ({
        event: "",
        forSpreadsheet() {
          return this;
        },
        onChange() {
          this.event = "ON_CHANGE";
          return this;
        },
        onEdit() {
          this.event = "ON_EDIT";
          return this;
        },
        create() {
          const event = this.event;
          triggers.push({
            getHandlerFunction: () => handler,
            getTriggerSourceId: () => "spreadsheet-test-id",
            getEventType: () => event,
          });
        },
      }),
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: "sha256" },
      Charset: { UTF_8: "utf8" },
      computeDigest: (_algorithm: string, value: string) =>
        [...createHash("sha256").update(value, "utf8").digest()],
      base64Encode: (bytes: number[]) => Buffer.from(bytes).toString("base64"),
    },
    HtmlService: {
      createHtmlOutput: (html: string) => ({
        html,
        setWidth() {
          return this;
        },
        setHeight() {
          return this;
        },
      }),
    },
    console: { error: jest.fn() },
    Date,
    Buffer,
    jest,
  };
  vm.createContext(context);
  vm.runInContext(script, context, { filename: "payout-native-summaries.gs" });
  context.PAYOUT_SUMMARY_TAB_ALLOWLIST = ["Guild A"];
  return {
    context: context as typeof context & Record<string, any>,
    rows,
    metadata,
    conditionalFormats,
    requests,
    triggers,
    lock,
    spreadsheet,
    sheet,
  };
};

const setNativeFormulas = (fixture: ReturnType<typeof makeWorkbook>) => {
  const { rows, metadata } = fixture;
  rows[10]![10]!.formula = "=SUM(E11)";
  rows[10]![11]!.formula = "=0";
  rows[10]![12]!.formula = "=SUM(H11)-J11";
  metadata.push({
    metadataKey: "botbito-native-summaries-v1",
    metadataValue: JSON.stringify({ startColumn: 4, endOffset: -1 }),
    visibility: "DOCUMENT",
    metadataId: 100,
    location: { sheetId: 41 },
  });
  metadata.push({
    metadataKey: "botbito-native-summary-source-v1",
    metadataValue: "start",
    visibility: "DOCUMENT",
    metadataId: 101,
    location: {
      dimensionRange: { sheetId: 41, dimension: "COLUMNS", startIndex: 4, endIndex: 5 },
    },
  });
};

describe("Apps Script native payout summary tooling", () => {
  it("matches the bot's exported canonical formula for disjoint, empty, and green memberships", () => {
    const fixture = makeWorkbook();
    const scriptFormula = (
      columns: number[],
      row: number,
      green = false,
      unclaimedColumn = 127,
    ) =>
      fixture.context.makeNativeFormula_(
        columns,
        row + 1,
        { deduction: green },
        unclaimedColumn,
      );

    expect(scriptFormula([4, 5, 6, 10], 10)).toBe(
      nativePayoutFormula([4, 5, 6, 10], 10),
    );
    expect(scriptFormula([], 10)).toBe(nativePayoutFormula([], 10));
    expect(scriptFormula([], 10, true)).toBe(
      nativePayoutFormula([], 10, 127),
    );
    expect(scriptFormula([4, 5, 6, 10], 10, true)).toBe(
      nativePayoutFormula([4, 5, 6, 10], 10, 127),
    );
  });

  it("migrates only summary formulas and atomically adds the agreed sheet metadata", () => {
    const fixture = makeWorkbook();
    const audit = fixture.context.auditPayoutSummaries_();
    fixture.context.recordPayoutSummaryAudit(audit.token);

    fixture.context.migratePayoutSummaries();

    expect(fixture.rows[10]![10]!.formula).toBe("=SUM(E11:F11)");
    expect(fixture.rows[10]![11]!.formula).toBe("=0");
    expect(fixture.rows[10]![12]!.formula).toBe("=SUM(H11)-J11");
    expect(fixture.metadata[0]).toMatchObject({
      metadataKey: "botbito-native-summaries-v1",
      metadataValue: '{"startColumn":4,"endOffset":-1}',
      location: { sheetId: 41 },
    });
    expect(fixture.requests[0]).toHaveLength(5);
    expect(fixture.metadata[1]).toMatchObject({
      metadataKey: "botbito-native-summary-source-v1",
      metadataValue: "start",
      location: {
        dimensionRange: { sheetId: 41, dimension: "COLUMNS", startIndex: 4, endIndex: 5 },
      },
    });
    expect(fixture.lock.releaseLock).toHaveBeenCalledTimes(1);
  });

  it("restores the exact legacy formulas and removes both metadata markers in one batch", () => {
    const fixture = makeWorkbook();
    // Include row 10 to exercise the zero-based rollback boundary.
    fixture.rows[9] = fixture.rows[10]!.map((cell) => ({
      ...cell,
      value: cell.value === "@alice" ? "@first" : cell.value,
      formula: cell.formula.replaceAll("11", "10"),
    }));
    const original = fixture.rows.slice(9, 11).map((row) =>
      row.slice(10, 13).map((cell) => cell.formula),
    );
    const audit = fixture.context.auditPayoutSummaries_();
    fixture.context.recordPayoutSummaryAudit(audit.token);
    fixture.context.migratePayoutSummaries();

    fixture.context.restorePayoutSummaryBackup(audit.snapshot);

    expect(
      fixture.rows.slice(9, 11).map((row) =>
        row.slice(10, 13).map((cell) => cell.formula),
      ),
    ).toEqual(original);
    expect(fixture.metadata).toHaveLength(0);
    expect(fixture.requests).toHaveLength(2);
    const restore = fixture.requests[1]!;
    expect(restore.filter((request) => request.updateCells)).toHaveLength(3);
    expect(restore.filter((request) => request.deleteDeveloperMetadata)).toHaveLength(2);
    for (const request of restore.filter((item) => item.deleteDeveloperMetadata)) {
      const lookup: sheets_v4.Schema$DeveloperMetadataLookup =
        request.deleteDeveloperMetadata!.dataFilter!.developerMetadataLookup!;
      expect(typeof lookup.metadataId).toBe("number");
      expect(lookup).not.toHaveProperty("location");
    }
  });

  it("does not restore a backup when the source anchor has moved", () => {
    const fixture = makeWorkbook();
    const audit = fixture.context.auditPayoutSummaries_();
    fixture.context.recordPayoutSummaryAudit(audit.token);
    fixture.context.migratePayoutSummaries();
    fixture.metadata[1]!.location!.dimensionRange!.startIndex = 5;
    fixture.metadata[1]!.location!.dimensionRange!.endIndex = 6;

    expect(() => fixture.context.restorePayoutSummaryBackup(audit.snapshot)).toThrow(
      "moved source anchor",
    );
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.metadata).toHaveLength(2);
  });

  it("rejects numeric text in status-colored cells without writing a partial migration", () => {
    const fixture = makeWorkbook();
    const audit = fixture.context.auditPayoutSummaries_();
    fixture.context.recordPayoutSummaryAudit(audit.token);
    fixture.rows[10]![4]!.value = "10";

    expect(() => fixture.context.migratePayoutSummaries()).toThrow(
      "numeric text and other nonnumeric values are unsupported",
    );
    expect(fixture.requests).toHaveLength(0);
    expect(fixture.metadata).toHaveLength(0);
  });

  it("rejects mixed legacy source bounds during the read-only audit", () => {
    const fixture = makeWorkbook();
    fixture.rows[10]![11]!.formula =
      '=sumByColor(ADDRESS(ROW($E11),COLUMN($E11))&":"&ADDRESS(ROW($J11),COLUMN($J11)), "#ffd966")';

    expect(() => fixture.context.auditPayoutSummaries_()).toThrow(
      "mixes legacy source bounds across summaries",
    );
    expect(fixture.requests).toHaveLength(0);
  });

  it("preserves a supported F source start in metadata and generated formulas", () => {
    const fixture = makeWorkbook();
    for (const column of [10, 11, 12]) {
      fixture.rows[10]![column]!.formula = fixture.rows[10]![column]!.formula.replaceAll(
        "$E11",
        "$F11",
      );
    }
    const audit = fixture.context.auditPayoutSummaries_();
    fixture.context.recordPayoutSummaryAudit(audit.token);

    fixture.context.migratePayoutSummaries();

    expect(fixture.rows[10]![10]!.formula).toBe("=SUM(F11)");
    expect(fixture.metadata[0]).toMatchObject({
      metadataValue: '{"startColumn":5,"endOffset":-1}',
    });
  });

  it("refreshes only stale formulas from validated native formulas", () => {
    const fixture = makeWorkbook();
    setNativeFormulas(fixture);

    fixture.context.refreshPayoutSummaries();

    expect(fixture.rows[10]![10]!.formula).toBe("=SUM(E11:F11)");
    expect(fixture.rows[10]![11]!.formula).toBe("=0");
    expect(fixture.rows[10]![12]!.formula).toBe("=SUM(H11)-J11");
    expect(fixture.requests[0]).toHaveLength(1);
  });

  it("does not overwrite unsupported formulas on a managed worksheet", () => {
    const fixture = makeWorkbook();
    setNativeFormulas(fixture);
    fixture.rows[10]![10]!.formula = "=A1";

    expect(() => fixture.context.refreshPayoutSummaries()).toThrow(
      "not a supported native summary formula",
    );
    expect(fixture.requests).toHaveLength(0);
  });

  it("refreshes a manually added tagged row after a C10+ identity edit", () => {
    const fixture = makeWorkbook();
    setNativeFormulas(fixture);
    fixture.rows.push(Array.from({ length: 13 }, () => ({ value: "", formula: "" })));
    fixture.rows[11]![2]!.value = "@bob";
    fixture.rows[11]![4] = { value: -7, formula: "", color: "#ffd966" };
    const event = {
      source: fixture.spreadsheet,
      range: {
        getSheet: () => fixture.sheet,
        getColumn: () => 3,
        getLastColumn: () => 3,
        getLastRow: () => 12,
      },
    };

    fixture.context.refreshPayoutSummariesOnEdit(event);

    expect(fixture.rows[11]!.slice(10, 13).map((cell) => cell.formula)).toEqual([
      "=0",
      "=SUM(E12)",
      "=0-J12",
    ]);
  });

  it.each(["partial formula", "literal"])(
    "rejects a new tagged row with a %s in summary cells",
    (kind) => {
      const fixture = makeWorkbook();
      setNativeFormulas(fixture);
      fixture.rows.push(Array.from({ length: 13 }, () => ({ value: "", formula: "" })));
      fixture.rows[11]![2]!.value = "@bob";
      if (kind === "literal") fixture.rows[11]![10]!.value = 0;
      else fixture.rows[11]![10]!.formula = "=0";

      expect(() => fixture.context.refreshPayoutSummaries()).toThrow(
        "not a supported native summary formula",
      );
      expect(fixture.requests).toHaveLength(0);
    },
  );

  it("ignores ordinary numeric edits and non-allowlisted identity edits", () => {
    const fixture = makeWorkbook();
    const makeEvent = (column: number, name: string) => ({
      source: fixture.spreadsheet,
      range: {
        getSheet: () => ({ getName: () => name }),
        getColumn: () => column,
        getLastColumn: () => column,
        getLastRow: () => 11,
      },
    });
    fixture.context.refreshPayoutSummariesOnEdit(makeEvent(5, "Guild A"));
    fixture.context.refreshPayoutSummariesOnEdit(makeEvent(3, "Other"));
    expect(fixture.context.Sheets.Spreadsheets.get).not.toHaveBeenCalled();
    expect(fixture.requests).toHaveLength(0);
  });

  it("rejects a moved or absent source anchor and accepts a blank source header", () => {
    const fixture = makeWorkbook();
    setNativeFormulas(fixture);
    fixture.rows[8]![4]!.value = "";
    fixture.context.refreshPayoutSummaries();
    expect(fixture.rows[10]![10]!.formula).toBe("=SUM(E11:F11)");
    fixture.requests.length = 0;
    fixture.metadata[1]!.location!.dimensionRange!.startIndex = 5;
    fixture.metadata[1]!.location!.dimensionRange!.endIndex = 6;
    expect(() => fixture.context.refreshPayoutSummaries()).toThrow("moved source anchor");
    expect(fixture.requests).toHaveLength(0);
    fixture.metadata.pop();
    expect(() => fixture.context.refreshPayoutSummaries()).toThrow("source anchor");
  });

  it("allows blank source headers during audit and rejects an Unclaimed header at F", () => {
    const fixture = makeWorkbook();
    fixture.rows[8]![4]!.value = "";
    expect(() => fixture.context.auditPayoutSummaries_()).not.toThrow();
    fixture.rows[4]![9]!.value = "";
    fixture.rows[4]![5]!.value = "Unclaimed";
    expect(() => fixture.context.auditPayoutSummaries_()).toThrow("after F");
  });

  it("rejects duplicate source anchors", () => {
    const fixture = makeWorkbook();
    setNativeFormulas(fixture);
    fixture.metadata.push({
      ...fixture.metadata[1],
      metadataId: 102,
    });
    expect(() => fixture.context.refreshPayoutSummaries()).toThrow("duplicated");
    expect(fixture.requests).toHaveLength(0);
  });

  it("rejects conditional formatting that could change source membership", () => {
    const fixture = makeWorkbook();
    fixture.conditionalFormats.push({
      ranges: [
        {
          sheetId: 41,
          startRowIndex: 10,
          endRowIndex: 11,
          startColumnIndex: 4,
          endColumnIndex: 5,
        },
      ],
    });

    expect(() => fixture.context.auditPayoutSummaries_()).toThrow(
      "covered by conditional formatting",
    );
    expect(fixture.requests).toHaveLength(0);
  });

  it("installs one of each trigger idempotently", () => {
    const fixture = makeWorkbook();

    fixture.context.installPayoutSummaryTrigger();
    fixture.context.installPayoutSummaryTrigger();

    expect(fixture.triggers).toHaveLength(2);
    expect(fixture.triggers.map((trigger) => trigger.getHandlerFunction())).toEqual([
      "refreshPayoutSummariesOnChange",
      "refreshPayoutSummariesOnEdit",
    ]);
  });
});
