import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { sheets_v4 } from "googleapis";
import type { SignupExportHistoryEntry } from "../types/signup-export.js";
import type { PayoutSheetSnapshot } from "../types/payout-sheet-export.js";
import type { PayoutDetails, PayoutLookup } from "../types/payout.js";
import { logger } from "../utils/logger.js";
import {
  buildPendingShareCell,
  PENDING_SHARE_COLOR,
  PAYOUT_EXPORT_METADATA_KEY,
  READY_SHARE_COLOR,
  NO_SHARE_COLOR,
  PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY,
  PAYOUT_RELEASE_DELETION_KEY,
} from "../utils/payout-sheet-export.js";
import {
  NATIVE_PAYOUT_METADATA_KEY,
  NATIVE_PAYOUT_SOURCE_METADATA_KEY,
  nativePayoutFormula,
} from "../utils/payout-native-summaries.js";

jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS: {
    payoutToPingId: "contact",
    payoutWorksheets: {
      "92073842977030144": "Ghostz 2026",
      "499171225046876170": "FSN 2026",
      "1115484031455346718": "DevTestSheet",
    },
  },
}));

const readPayoutSpreadsheet =
  jest.fn<
    (
      worksheet: string,
      includeAllWorksheets?: boolean,
    ) => Promise<sheets_v4.Schema$Spreadsheet>
  >();
const writePayoutSpreadsheet =
  jest.fn<
    (requests: sheets_v4.Schema$Request[], timeout?: number) => Promise<void>
  >();
const getPayoutDetails =
  jest.fn<(lookup: PayoutLookup) => Promise<PayoutDetails>>();
const getVerifiedClaimablePayout =
  jest.fn<(lookup: PayoutLookup, expected: number) => Promise<number | null>>();
jest.unstable_mockModule("./payout.service.js", () => ({
  getPayoutDetails,
  getVerifiedClaimablePayout,
}));
const updatePayoutIdentities =
  jest.fn<typeof import("./payout-identity.service.js").updatePayoutIdentities>();
const backfillPayoutIdentities =
  jest.fn<typeof import("./payout-identity.service.js").backfillPayoutIdentities>();
jest.unstable_mockModule("./payout-identity.service.js", () => ({
  backfillPayoutIdentities,
  updatePayoutIdentities,
}));
jest.unstable_mockModule("./google-sheets.service.js", () => ({
  readPayoutSpreadsheet,
  writePayoutSpreadsheet,
}));
let entry: SignupExportHistoryEntry;
let history: Record<string, SignupExportHistoryEntry>;
let spreadsheetIdCounter = 0;
let historyResolutionError: Error | undefined;
const save = jest.fn<() => Promise<void>>();
jest.unstable_mockModule("./signup-export.service.js", () => ({
  withSignupExportHistory: async (
    _guildId: string,
    _threadId: string,
    action: (
      current: SignupExportHistoryEntry,
      persist: () => Promise<void>,
      history: Record<string, SignupExportHistoryEntry>,
    ) => Promise<string>,
  ) => {
    if (historyResolutionError) throw historyResolutionError;
    return action(entry, save, history);
  },
}));
const {
  finalizePayoutExport,
  removePayoutExportColumn,
  PayoutSheetNoWriteAttemptError,
  queuePayoutSheetOperation,
  releasePayoutShares,
  transferPayoutTip,
  getTipClaimableBalance,
  hideCompletedPayoutColumns,
  syncPayoutExport,
} = await import("./payout-sheet-export.service.js");

const snapshot = (): PayoutSheetSnapshot => ({
  identifier: "one",
  title: "ET 29/10",
  vendor: "Vendor",
  mode: "create",
  status: "pending",
  createIfMissing: true,
  userIds: ["111"],
  members: [{ userId: "111", displayName: "Alice", discordTag: "alice" }],
});
const grid = (linked = false): sheets_v4.Schema$Spreadsheet => {
  const rows = Array.from(
    { length: 11 },
    (): sheets_v4.Schema$RowData => ({ values: [] }),
  );
  rows[4]!.values![7] = { userEnteredValue: { stringValue: "Unclaimed" } };
  rows[5]!.values![6] = { effectiveValue: { numberValue: 125_000 } };
  rows[7]!.values![6] = { effectiveValue: { numberValue: 25_000 } };
  if (linked) {
    rows[4]!.values![6] = {
      userEnteredValue: { stringValue: "ET 29/10" },
    };
    rows[6]!.values![6] = {
      userEnteredValue: { stringValue: "Vendor" },
    };
  }
  rows[8]!.values = [
    { userEnteredValue: { stringValue: "Name" } },
    {},
    { userEnteredValue: { stringValue: "Discord" } },
  ];
  rows[9]!.values![2] = { userEnteredValue: { stringValue: "@alice" } };
  rows[9]!.values![6] = {
    ...buildPendingShareCell(6, 1),
    effectiveValue: { numberValue: 100_000 },
  };
  return {
    sheets: [
      {
        properties: {
          title: "FSN 2026",
          sheetId: 1,
          gridProperties: { rowCount: 11, columnCount: 10 },
        },
        data: [{ rowData: rows }],
        developerMetadata: linked
          ? [
              {
                metadataKey: PAYOUT_EXPORT_METADATA_KEY,
                metadataValue: "one",
                location: {
                  dimensionRange: {
                    sheetId: 1,
                    dimension: "COLUMNS",
                    startIndex: 6,
                    endIndex: 7,
                  },
                },
              },
            ]
          : [],
      },
      {
        properties: {
          title: "Combined",
          sheetId: 2,
          gridProperties: { rowCount: 10, columnCount: 4 },
        },
        data: [
          {
            rowData: [
              {
                values: [
                  {},
                  { userEnteredValue: { stringValue: "499171225046876170" } },
                ],
              },
              {
                values: [
                  { userEnteredValue: { stringValue: "Discord Tag" } },
                  { userEnteredValue: { stringValue: "Pending" } },
                  { userEnteredValue: { stringValue: "Share Ready" } },
                  { userEnteredValue: { stringValue: "Distributed" } },
                ],
              },
              {
                values: [
                  { userEnteredValue: { stringValue: "@alice" } },
                  {
                    userEnteredValue: {
                      formulaValue:
                        "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$100,8,FALSE),0)",
                    },
                  },
                  { effectiveValue: { numberValue: 250_000 } },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
};
const originalStarter = "Roster\n*Your Time: <t:123:F>*\n-# Export ID: one";
const editStarter = jest.fn<(options: unknown) => Promise<void>>();
const fetchStarterMessage = jest.fn(async () => ({
  content: originalStarter,
  edit: editStarter,
}));
const guild = (legacyTags = false) => ({
  id: "499171225046876170",
  channels: {
    fetch: jest.fn(async (_id: string) => ({
      isThread: () => true,
      fetchStarterMessage,
    })),
  },
  members: {
    fetch: jest.fn(async (options: unknown) => {
      const userId = (options as { user: string }).user;
      return userId === "222"
        ? {
            displayName: "Bob",
            user: {
              username: "bob",
              tag: legacyTags ? "bob#1234" : "bob",
            },
          }
        : {
            displayName: "Alice",
            user: {
              username: "alice",
              tag: legacyTags ? "alice#1234" : "alice",
            },
          };
    }),
  },
});

describe("payout Sheets synchronization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GOOGLE_SHEETS_ID = `payout-test-${++spreadsheetIdCounter}`;
    historyResolutionError = undefined;
    history = {};
    editStarter.mockReset().mockResolvedValue();
    fetchStarterMessage.mockReset().mockImplementation(async () => ({
      content: originalStarter,
      edit: editStarter,
    }));
    entry = {
      threadId: "thread",
      contents: ["old"],
      sheetsSync: snapshot(),
    };
    readPayoutSpreadsheet.mockResolvedValue(grid());
    writePayoutSpreadsheet.mockResolvedValue();
    save.mockResolvedValue();
    getVerifiedClaimablePayout
      .mockReset()
      .mockImplementation(async (_lookup, expected) => expected);
  });

  const tipGrid = () => {
    const before = grid();
    const rows = before.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6]!.userEnteredFormat = {
      backgroundColor: READY_SHARE_COLOR,
    };
    rows[10]!.values![2] = { userEnteredValue: { stringValue: "@bob" } };
    return before;
  };
  const tipAfterGrid = () => {
    const after = tipGrid();
    const rows = after.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6]!.userEnteredFormat = {
      backgroundColor: NO_SHARE_COLOR,
    };
    rows[9]!.values![7] = {
      userEnteredValue: { formulaValue: "=(G10)-100" },
      effectiveValue: { numberValue: 99_900 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    rows[10]!.values![7] = {
      userEnteredValue: { formulaValue: "=0+100" },
      effectiveValue: { numberValue: 100 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    return after;
  };
  const nativeGrid = (spreadsheet: sheets_v4.Schema$Spreadsheet) => {
    const sheet = spreadsheet.sheets![0]!;
    sheet.properties!.gridProperties!.columnCount = 13;
    sheet.developerMetadata = (sheet.developerMetadata ?? []).filter(
      (entry) => ![NATIVE_PAYOUT_METADATA_KEY, NATIVE_PAYOUT_SOURCE_METADATA_KEY].includes(entry.metadataKey ?? ""),
    );
    sheet.developerMetadata.push({
      metadataKey: NATIVE_PAYOUT_METADATA_KEY,
      metadataValue: '{"startColumn":4,"endOffset":1}',
      location: { sheetId: 1 },
    });
    sheet.developerMetadata.push({
      metadataKey: NATIVE_PAYOUT_SOURCE_METADATA_KEY,
      metadataValue: "start",
      visibility: "DOCUMENT",
      location: { dimensionRange: { sheetId: 1, dimension: "COLUMNS", startIndex: 4, endIndex: 5 } },
    });
    const rows = sheet.data![0]!.rowData!;
    ["Pending", "Share Ready", "Distributed"].forEach((header, index) => {
      rows[8]!.values![10 + index] = { userEnteredValue: { stringValue: header } };
    });
    rows.forEach((row, index) => {
      if (index < 9 || !row.values?.[2]?.userEnteredValue?.stringValue) return;
      const colors = [PENDING_SHARE_COLOR, READY_SHARE_COLOR, NO_SHARE_COLOR];
      colors.forEach((color, status) => {
        const columns = [4, 5, 6, 7, 8].filter((column) =>
          JSON.stringify(row.values?.[column]?.userEnteredFormat?.backgroundColor) === JSON.stringify(color));
        row.values![10 + status] = {
          userEnteredValue: { formulaValue: nativePayoutFormula(columns, index, status === 2 ? 7 : undefined) },
        };
      });
    });
    return spreadsheet;
  };
  it("releases migrated shares in one write with no temporary column or marker cleanup", async () => {
    const before = tipGrid();
    const combined = before.sheets![1]!.data![0]!.rowData![2]!.values!;
    combined[2] = { effectiveValue: { numberValue: 100_000 } };
    combined[3] = { effectiveValue: { numberValue: 0 } };
    const after = structuredClone(before);
    after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
      backgroundColor: NO_SHARE_COLOR,
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(nativeGrid(before)).mockResolvedValue(nativeGrid(after));
    getPayoutDetails.mockResolvedValue({ pending: 0, shareReady: 0, distributed: 100_000, currency: "z" });
    await expect(releasePayoutShares("499171225046876170", "alice", "all"))
      .resolves.toMatchObject({ released: 100_000 });
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    const [requests, timeout] = writePayoutSpreadsheet.mock.calls[0]!;
    expect(timeout).toBeUndefined();
    expect(requests.some((request) => request.insertDimension || request.deleteDimension)).toBe(false);
    expect(JSON.stringify(requests)).toContain("=SUM(G10)-H10");
  });
  it("rejects stale native financial preflight without writing or blocking the queue", async () => {
    const before = nativeGrid(tipGrid());
    before.sheets![0]!.data![0]!.rowData![9]!.values![11]!.userEnteredValue = { formulaValue: "=0" };
    const combined = before.sheets![1]!.data![0]!.rowData![2]!.values!;
    combined[3] = { effectiveValue: { numberValue: 0 } };
    readPayoutSpreadsheet.mockResolvedValue(before);
    await expect(releasePayoutShares("499171225046876170", "alice", "all")).rejects.toThrow("Refresh totals");
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
    await expect(queuePayoutSheetOperation(async () => "available")).resolves.toBe("available");
  });
  it("tips migrated shares without artificial structural writes while retaining the ledger marker", async () => {
    readPayoutSpreadsheet.mockResolvedValueOnce(nativeGrid(tipGrid())).mockResolvedValue(nativeGrid(tipAfterGrid()));
    const persist = jest.fn<(status: string) => Promise<void>>().mockResolvedValue();
    await expect(transferPayoutTip("499171225046876170", "alice", "bob", 100, "native-tip", persist))
      .resolves.toMatchObject({ fromUser: 99_900, toUser: 100 });
    expect(persist.mock.calls.map(([status]) => status)).toEqual(["pending", "confirmed"]);
    expect(JSON.stringify(writePayoutSpreadsheet.mock.calls[0]![0])).toContain("botbito-tip-id");
    expect(writePayoutSpreadsheet.mock.calls.flatMap(([requests]) => requests)
      .some((request) => request.insertDimension || request.deleteDimension)).toBe(false);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(2);
    expect(getVerifiedClaimablePayout).toHaveBeenCalledWith(
      { guildId: "499171225046876170", discordTag: "alice" }, 99_900, 8, 250,
    );
  });
  it("confirms a native tip funded by ready shares and negative Unclaimed", async () => {
    const before = tipGrid();
    before.sheets![0]!.data![0]!.rowData![9]!.values![7] = {
      userEnteredValue: { formulaValue: "=-1/3" },
      effectiveValue: { numberValue: -1 / 3 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    const after = tipAfterGrid();
    after.sheets![0]!.data![0]!.rowData![9]!.values![7] = {
      userEnteredValue: { formulaValue: "=((-1/3)+G10)-100" },
      effectiveValue: { numberValue: 100_000 - 1 / 3 - 100 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(nativeGrid(before)).mockResolvedValue(nativeGrid(after));
    const persist = jest.fn<(status: string) => Promise<void>>().mockResolvedValue();
    await expect(transferPayoutTip("499171225046876170", "alice", "bob", 100, "fractional-tip", persist))
      .resolves.toMatchObject({ fromUser: 100_000 - 1 / 3 - 100, toUser: 100 });
    expect(persist.mock.calls.map(([status]) => status)).toEqual(["pending", "confirmed"]);
    expect(JSON.stringify(writePayoutSpreadsheet.mock.calls[0]![0]))
      .toContain("=((-1/3)+G10)-100");
  });
  it("finalizes native Ready shares and summaries in a single batch", async () => {
    const before = nativeGrid(grid(true));
    const after = structuredClone(before);
    after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = { backgroundColor: READY_SHARE_COLOR };
    after.sheets![1]!.data![0]!.rowData![2]!.values![2]!.effectiveValue = { numberValue: 350_000 };
    readPayoutSpreadsheet.mockResolvedValueOnce(before).mockResolvedValue(nativeGrid(after));
    await expect(finalizePayoutExport(
      "FSN 2026", "499171225046876170", "thread",
      { ...snapshot(), status: "synced" }, "ready",
    )).resolves.toMatchObject({ shareAmounts: [{ thisRun: 100_000, totalUnclaimed: 350_000, userId: "111" }] });
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    const requests = writePayoutSpreadsheet.mock.calls[0]![0];
    expect(requests.some((request) => request.insertDimension || request.deleteDimension)).toBe(false);
    expect(JSON.stringify(requests)).toContain("=SUM(G10)");
  });
  it("writes both tip balances and its ledger identifier atomically, then verifies both rows", async () => {
    const before = tipGrid();
    const after = structuredClone(before);
    const rows = after.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6]!.userEnteredFormat = {
      backgroundColor: NO_SHARE_COLOR,
    };
    rows[9]!.values![7] = {
      userEnteredValue: { formulaValue: "=(G10)-100" },
      effectiveValue: { numberValue: 99_900 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    rows[10]!.values![7] = {
      userEnteredValue: { formulaValue: "=0+100" },
      effectiveValue: { numberValue: 100 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    readPayoutSpreadsheet
      .mockResolvedValueOnce(before)
      .mockResolvedValue(after);
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    const balances = await transferPayoutTip(
      "499171225046876170",
      "alice",
      "bob",
      100,
      "tip1",
      persist,
    );
    const batch = writePayoutSpreadsheet.mock.calls[0]![0];
    expect(
      batch.map((request) => request.updateCells?.start?.rowIndex),
    ).toEqual([9, 9, 10, undefined]);
    expect(batch[3]!.createDeveloperMetadata!.developerMetadata).toMatchObject({
      metadataKey: "botbito-tip-id",
      metadataValue: "tip1",
    });
    expect(persist.mock.calls).toEqual([["pending"], ["confirmed"]]);
    expect(persist.mock.invocationCallOrder[0]).toBeLessThan(
      writePayoutSpreadsheet.mock.invocationCallOrder[0]!,
    );
    expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(3);
    expect(balances).toEqual({ fromUser: 99_900, toUser: 100 });
    expect(getVerifiedClaimablePayout).toHaveBeenCalledWith(
      { guildId: "499171225046876170", discordTag: "alice" },
      99_900,
    );
    expect(getVerifiedClaimablePayout).toHaveBeenCalledWith(
      { guildId: "499171225046876170", discordTag: "bob" },
      100,
    );
    expect(writePayoutSpreadsheet.mock.calls.at(-1)![0]).toEqual([
      {
        deleteDeveloperMetadata: {
          dataFilter: {
            developerMetadataLookup: {
              metadataKey: "botbito-tip-id",
              metadataValue: "tip1",
              visibility: "DOCUMENT",
            },
          },
        },
      },
    ]);
    expect(
      writePayoutSpreadsheet.mock.invocationCallOrder.at(-1),
    ).toBeGreaterThan(persist.mock.invocationCallOrder[1]!);
  });
  it("creates both missing recipient rows in the transfer batch and confirms them", async () => {
    const before = tipGrid();
    before.sheets![0]!.data![0]!.rowData![10]!.values = [];
    const after = tipAfterGrid();
    const combinedRows = after.sheets![1]!.data![0]!.rowData!;
    combinedRows.push({
      values: [
        { userEnteredValue: { stringValue: "@bob" } },
        {
          userEnteredValue: {
            formulaValue:
              "=IFERROR(VLOOKUP($A4,'FSN 2026'!$C$10:$Z$100,8,FALSE),0)",
          },
        },
      ],
    });
    readPayoutSpreadsheet
      .mockResolvedValueOnce(before)
      .mockResolvedValue(after);
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip-new",
        persist,
        { userId: "222", displayName: "Bob", discordTag: "bob" },
      ),
    ).resolves.toEqual({ fromUser: 99_900, toUser: 100 });
    const batch = writePayoutSpreadsheet.mock.calls[0]![0];
    expect(batch).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 1, rowIndex: 10, columnIndex: 2 },
            rows: [{ values: [{ userEnteredValue: { stringValue: "@bob" } }] }],
          }),
        }),
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 2, rowIndex: 3, columnIndex: 0 },
            rows: [{ values: [{ userEnteredValue: { stringValue: "@bob" } }] }],
          }),
        }),
        expect.objectContaining({
          updateCells: expect.objectContaining({
            start: { sheetId: 1, rowIndex: 10, columnIndex: 7 },
            rows: [
              {
                values: [
                  expect.objectContaining({
                    userEnteredValue: { formulaValue: "=0+100" },
                  }),
                ],
              },
            ],
          }),
        }),
      ]),
    );
    expect(persist.mock.calls).toEqual([["pending"], ["confirmed"]]);
  });
  it("marks the transfer uncertain if a new Combined row cannot be confirmed", async () => {
    const before = tipGrid();
    before.sheets![0]!.data![0]!.rowData![10]!.values = [];
    readPayoutSpreadsheet
      .mockResolvedValueOnce(before)
      .mockResolvedValue(tipAfterGrid());
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip-new",
        persist,
        { userId: "222", displayName: "Bob", discordTag: "bob" },
      ),
    ).rejects.toThrow("Do not retry");
    expect(persist.mock.calls).toEqual([["pending"], ["uncertain"]]);
  });
  it("retries one explicitly rate-limited tip batch without repeating ledger intent", async () => {
    readPayoutSpreadsheet
      .mockResolvedValueOnce(tipGrid())
      .mockResolvedValue(tipAfterGrid());
    writePayoutSpreadsheet.mockRejectedValueOnce(
      Object.assign(new Error("rate limited"), { code: 429 }),
    );
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip1",
        persist,
      ),
    ).resolves.toEqual({ fromUser: 99_900, toUser: 100 });
    expect(writePayoutSpreadsheet.mock.calls[0]![0]).toEqual(
      writePayoutSpreadsheet.mock.calls[1]![0],
    );
    expect(persist.mock.calls).toEqual([["pending"], ["confirmed"]]);
  });
  it("keeps a tip confirmed when Combined cannot converge", async () => {
    readPayoutSpreadsheet
      .mockResolvedValueOnce(tipGrid())
      .mockResolvedValue(tipAfterGrid());
    getVerifiedClaimablePayout.mockResolvedValue(null);
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip1",
        persist,
      ),
    ).resolves.toEqual({ fromUser: null, toUser: null });
    expect(persist.mock.calls).toEqual([["pending"], ["confirmed"]]);
    await expect(
      queuePayoutSheetOperation(async () => "available"),
    ).resolves.toBe("available");
  });
  it("does not invalidate a confirmed tip when its metadata cleanup fails", async () => {
    readPayoutSpreadsheet
      .mockResolvedValueOnce(tipGrid())
      .mockResolvedValue(tipAfterGrid());
    writePayoutSpreadsheet
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("cleanup denied"));
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip1",
        persist,
      ),
    ).resolves.toEqual({ fromUser: 99_900, toUser: 100 });
    expect(persist.mock.calls).toEqual([["pending"], ["confirmed"]]);
  });
  it("keeps the tip marker when confirmed ledger persistence fails", async () => {
    readPayoutSpreadsheet
      .mockResolvedValueOnce(tipGrid())
      .mockResolvedValue(tipAfterGrid());
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip1",
        persist,
      ),
    ).rejects.toThrow("Do not retry");
    expect(persist.mock.calls).toEqual([
      ["pending"],
      ["confirmed"],
      ["uncertain"],
    ]);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
  });
  it("verifies tip-show balances against the worksheet and returns Unavailable for missing rows", async () => {
    readPayoutSpreadsheet.mockResolvedValue(tipGrid());
    await expect(
      getTipClaimableBalance("499171225046876170", "alice"),
    ).resolves.toBe(100_000);
    await expect(
      getTipClaimableBalance("499171225046876170", "missing"),
    ).resolves.toBeNull();
    await expect(
      getTipClaimableBalance("unmapped", "alice"),
    ).resolves.toBeNull();
    readPayoutSpreadsheet.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      getTipClaimableBalance("499171225046876170", "alice"),
    ).resolves.toBeNull();
  });
  it("does not attempt tip writes if durable pending persistence fails", async () => {
    readPayoutSpreadsheet.mockResolvedValue(tipGrid());
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockRejectedValue(new Error("disk full"));
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip1",
        persist,
      ),
    ).rejects.toThrow("disk full");
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });
  it("reports a missing sender without persisting or writing a tip", async () => {
    readPayoutSpreadsheet.mockResolvedValue(tipGrid());
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "missing",
        "bob",
        100,
        "tip1",
        persist,
        { userId: "222", displayName: "Bob", discordTag: "bob" },
      ),
    ).rejects.toThrow("I cannot find your details in the payout sheet");
    expect(persist).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });
  it("rejects payout operations when no worksheet is configured", async () => {
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip("unmapped", "alice", "bob", 100, "tip", persist),
    ).rejects.toThrow("No payout worksheet is configured");
    await expect(
      releasePayoutShares("unmapped", "alice", "all"),
    ).rejects.toThrow("No payout worksheet is configured");
    await expect(
      hideCompletedPayoutColumns({} as never, "unmapped"),
    ).rejects.toThrow("No payout worksheet is configured");
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });
  it("rejects an empty release without writing to Sheets", async () => {
    readPayoutSpreadsheet.mockResolvedValue(grid());
    await expect(
      releasePayoutShares("499171225046876170", "alice", "all"),
    ).rejects.toThrow("There are no ready shares to release");
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });
  it("records a definitively rejected tip without blocking the queue", async () => {
    readPayoutSpreadsheet.mockResolvedValue(tipGrid());
    writePayoutSpreadsheet.mockRejectedValueOnce(
      Object.assign(new Error("forbidden"), { code: 403 }),
    );
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip1",
        persist,
      ),
    ).rejects.toThrow("no shares were transferred");
    expect(persist.mock.calls).toEqual([["pending"], ["rejected"]]);
    await expect(
      queuePayoutSheetOperation(async () => "available"),
    ).resolves.toBe("available");
  });
  it("records uncertain tip writes, does not retry and blocks subsequent payout operations", async () => {
    readPayoutSpreadsheet.mockResolvedValue(tipGrid());
    writePayoutSpreadsheet.mockRejectedValueOnce(new Error("connection reset"));
    const persist = jest
      .fn<(status: string) => Promise<void>>()
      .mockResolvedValue();
    await expect(
      transferPayoutTip(
        "499171225046876170",
        "alice",
        "bob",
        100,
        "tip1",
        persist,
      ),
    ).rejects.toThrow("Do not retry");
    expect(persist.mock.calls).toEqual([["pending"], ["uncertain"]]);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    await expect(
      queuePayoutSheetOperation(async () => "unavailable"),
    ).rejects.toThrow("uncertain");
  });

  it("releases shares in separate verified recalculation batches", async () => {
    const before = grid();
    const cell = before.sheets![0]!.data![0]!.rowData![9]!.values![6]!;
    cell.userEnteredFormat = { backgroundColor: READY_SHARE_COLOR };
    before.sheets![0]!.data![0]!.rowData![9]!.values![7] = {
      userEnteredValue: { formulaValue: "=300000" },
      effectiveValue: { numberValue: 300_000 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
      effectiveValue: { numberValue: 400_000 },
    };
    before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
      effectiveValue: { numberValue: 20 },
    };
    const after = structuredClone(before);
    after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
      backgroundColor: NO_SHARE_COLOR,
    };
    after.sheets![0]!.data![0]!.rowData![9]!.values![7] = {
      userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 } },
    };
    readPayoutSpreadsheet
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(after);
    getPayoutDetails.mockResolvedValueOnce({
      pending: 0,
      shareReady: 0,
      distributed: 400_020,
      currency: "z",
    });
    const result = await releasePayoutShares(
      "499171225046876170",
      "alice",
      "all",
    );
    expect(result).toMatchObject({
      released: 400_000,
      details: { distributed: 400_020 },
    });
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(4);
    expect(
      writePayoutSpreadsheet.mock.calls[0]![0][0]!.updateCells,
    ).toBeDefined();
    expect(
      writePayoutSpreadsheet.mock.calls[1]![0][0]!.insertDimension,
    ).toBeDefined();
    expect(writePayoutSpreadsheet.mock.calls[1]![1]).toBe(60_000);
    expect(
      writePayoutSpreadsheet.mock.calls[1]![0][1]!.createDeveloperMetadata!
        .developerMetadata,
    ).toMatchObject({ metadataKey: PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY });
    expect(
      writePayoutSpreadsheet.mock.calls[2]![0][0]!.deleteDimension,
    ).toBeDefined();
    expect(writePayoutSpreadsheet.mock.calls[2]![1]).toBe(60_000);
    expect(
      writePayoutSpreadsheet.mock.calls[2]![0][1]!.createDeveloperMetadata!
        .developerMetadata,
    ).toMatchObject({
      metadataKey: PAYOUT_RELEASE_DELETION_KEY,
      location: { sheetId: 1 },
    });
    expect(
      writePayoutSpreadsheet.mock.calls[3]![0][0]!.deleteDeveloperMetadata,
    ).toBeDefined();
    expect(writePayoutSpreadsheet.mock.invocationCallOrder[1]).toBeLessThan(
      writePayoutSpreadsheet.mock.invocationCallOrder[2]!,
    );
    expect(writePayoutSpreadsheet.mock.invocationCallOrder[2]).toBeLessThan(
      readPayoutSpreadsheet.mock.invocationCallOrder[1]!,
    );
  });

  it("reconciles a timed-out insertion before deleting its marked column", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      const inserted = structuredClone(before);
      for (const row of inserted.sheets![0]!.data![0]!.rowData!)
        row.values!.splice(7, 0, {});
      const after = structuredClone(before);
      after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
        backgroundColor: NO_SHARE_COLOR,
      };
      readPayoutSpreadsheet
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(before)
        .mockImplementationOnce(async () => {
          inserted.sheets![0]!.developerMetadata = [
            writePayoutSpreadsheet.mock.calls[1]![0][1]!
              .createDeveloperMetadata!.developerMetadata!,
          ];
          return inserted;
        })
        .mockResolvedValueOnce(after);
      writePayoutSpreadsheet
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(new Error("insertion timed out"))
        .mockResolvedValueOnce();
      getPayoutDetails.mockResolvedValueOnce({
        pending: 0,
        shareReady: 0,
        distributed: 100_000,
        currency: "z",
      });
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).resolves.toMatchObject({ released: 100_000 });
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(4);
      expect(
        writePayoutSpreadsheet.mock.calls[2]![0][0]!.deleteDimension,
      ).toBeDefined();
      expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(4);
    } finally {
      warning.mockRestore();
    }
  });

  it("confirms a timed-out deletion without deleting the next column", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      const inserted = structuredClone(before);
      for (const row of inserted.sheets![0]!.data![0]!.rowData!)
        row.values!.splice(7, 0, {});
      const after = structuredClone(before);
      after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
        backgroundColor: NO_SHARE_COLOR,
      };
      readPayoutSpreadsheet
        .mockResolvedValueOnce(before)
        .mockImplementationOnce(async () => {
          inserted.sheets![0]!.developerMetadata = [
            writePayoutSpreadsheet.mock.calls[1]![0][1]!
              .createDeveloperMetadata!.developerMetadata!,
          ];
          return inserted;
        })
        .mockImplementationOnce(async () => {
          after.sheets![0]!.developerMetadata = [
            writePayoutSpreadsheet.mock.calls[2]![0][1]!
              .createDeveloperMetadata!.developerMetadata!,
          ];
          return after;
        })
        .mockResolvedValueOnce(after);
      writePayoutSpreadsheet
        .mockResolvedValueOnce()
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(new Error("deletion timed out"));
      getPayoutDetails.mockResolvedValueOnce({
        pending: 0,
        shareReady: 0,
        distributed: 100_000,
        currency: "z",
      });
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).resolves.toMatchObject({ released: 100_000 });
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(4);
      expect(
        writePayoutSpreadsheet.mock.calls.filter(([requests]) =>
          requests.some((request) => request.deleteDimension),
        ),
      ).toHaveLength(1);
      expect(
        writePayoutSpreadsheet.mock.calls[3]![0][0]!.deleteDeveloperMetadata,
      ).toBeDefined();
      expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(4);
    } finally {
      warning.mockRestore();
    }
  });

  it("does not repeat an unconfirmed deletion or unblock the spreadsheet", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      readPayoutSpreadsheet.mockResolvedValue(before);
      writePayoutSpreadsheet
        .mockResolvedValueOnce()
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(new Error("deletion timed out"));
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).rejects.toThrow("deletion could not be confirmed");
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
      expect(
        writePayoutSpreadsheet.mock.calls.filter(([requests]) =>
          requests.some((request) => request.deleteDimension),
        ),
      ).toHaveLength(1);
      await expect(
        queuePayoutSheetOperation(async () => undefined),
      ).rejects.toThrow("uncertain");
    } finally {
      warning.mockRestore();
      logged.mockRestore();
    }
  }, 25_000);

  it("does not fail a confirmed release if marker cleanup fails", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      const after = structuredClone(before);
      after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
        backgroundColor: NO_SHARE_COLOR,
      };
      readPayoutSpreadsheet
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(after);
      writePayoutSpreadsheet
        .mockResolvedValueOnce()
        .mockResolvedValueOnce()
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(new Error("cleanup failed"));
      getPayoutDetails.mockResolvedValueOnce({
        pending: 0,
        shareReady: 0,
        distributed: 100_000,
        currency: "z",
      });
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).resolves.toMatchObject({ released: 100_000 });
      expect(warning).toHaveBeenCalledWith(
        "Could not remove the completed payout release marker:",
        expect.any(Error),
      );
      await expect(
        queuePayoutSheetOperation(async () => "available"),
      ).resolves.toBe("available");
    } finally {
      warning.mockRestore();
    }
  });

  it("retries a rate-limited insertion once without repeating the release update", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      const after = structuredClone(before);
      after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
        backgroundColor: NO_SHARE_COLOR,
      };
      readPayoutSpreadsheet
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(after);
      writePayoutSpreadsheet
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(
          Object.assign(new Error("rate limited"), { code: 429 }),
        )
        .mockResolvedValueOnce()
        .mockResolvedValueOnce();
      getPayoutDetails.mockResolvedValueOnce({
        pending: 0,
        shareReady: 0,
        distributed: 100_000,
        currency: "z",
      });
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).resolves.toMatchObject({ released: 100_000 });
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(5);
      expect(writePayoutSpreadsheet.mock.calls[1]![0]).toEqual(
        writePayoutSpreadsheet.mock.calls[2]![0],
      );
      expect(
        writePayoutSpreadsheet.mock.calls[3]![0][0]!.deleteDimension,
      ).toBeDefined();
    } finally {
      warning.mockRestore();
    }
  });

  it("never repeats an insertion or deletes a column when the timeout remains unconfirmed", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      readPayoutSpreadsheet.mockResolvedValue(before);
      writePayoutSpreadsheet
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(new Error("insertion timed out"));
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).rejects.toThrow("may still be processing");
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(2);
      expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(9);
      await expect(
        queuePayoutSheetOperation(async () => undefined),
      ).rejects.toThrow("uncertain");
    } finally {
      warning.mockRestore();
      logged.mockRestore();
    }
  }, 25_000);

  it.each([
    ["share update", 0],
    ["column deletion", 2],
  ] as const)(
    "retries a rejected rate-limited %s once",
    async (_operation, failedWrite) => {
      const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const before = grid();
        before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
          { backgroundColor: READY_SHARE_COLOR };
        before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
          effectiveValue: { numberValue: 100_000 },
        };
        before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
          effectiveValue: { numberValue: 0 },
        };
        const after = structuredClone(before);
        after.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
          { backgroundColor: NO_SHARE_COLOR };
        readPayoutSpreadsheet
          .mockResolvedValueOnce(before)
          .mockResolvedValueOnce(after);
        for (let index = 0; index < failedWrite; index += 1)
          writePayoutSpreadsheet.mockResolvedValueOnce();
        writePayoutSpreadsheet.mockRejectedValueOnce(
          Object.assign(new Error("rate limited"), {
            response: { status: 429 },
          }),
        );
        getPayoutDetails.mockResolvedValueOnce({
          pending: 0,
          shareReady: 0,
          distributed: 100_000,
          currency: "z",
        });
        await expect(
          releasePayoutShares("499171225046876170", "alice", "all"),
        ).resolves.toMatchObject({ released: 100_000 });
        expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(5);
        expect(writePayoutSpreadsheet.mock.calls[failedWrite]).toEqual(
          writePayoutSpreadsheet.mock.calls[failedWrite + 1],
        );
      } finally {
        warning.mockRestore();
      }
    },
  );

  it("notifies the payout contact before rechecking and hiding a completed column", async () => {
    const completed = grid(true);
    completed.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
      { backgroundColor: NO_SHARE_COLOR };
    const formatted = structuredClone(completed);
    for (const row of [5, 7])
      formatted.sheets![0]!.data![0]!.rowData![
        row
      ]!.values![6]!.userEnteredFormat = { backgroundColor: NO_SHARE_COLOR };
    const hidden = structuredClone(formatted);
    hidden.sheets![0]!.data![0]!.columnMetadata = Array.from(
      { length: 7 },
      (_, index) => (index === 6 ? { hiddenByUser: true } : {}),
    );
    readPayoutSpreadsheet
      .mockResolvedValueOnce(completed)
      .mockResolvedValueOnce(completed)
      .mockResolvedValueOnce(formatted)
      .mockResolvedValueOnce(formatted)
      .mockResolvedValueOnce(hidden);
    const send = jest
      .fn<(_message: unknown) => Promise<void>>()
      .mockResolvedValue();
    const client = {
      users: {
        fetch: jest
          .fn<(_id: string) => Promise<{ send: typeof send }>>()
          .mockResolvedValue({ send }),
      },
    };
    await hideCompletedPayoutColumns(client as never, "499171225046876170");
    expect(client.users.fetch).toHaveBeenCalledWith("contact");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          "📝 __FSN 2026__ - **ET 29/10** (column G) is fully released and will be hidden in the sheet.",
      }),
    );
    expect(writePayoutSpreadsheet.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0]!,
    );
    expect(send.mock.invocationCallOrder[0]).toBeLessThan(
      writePayoutSpreadsheet.mock.invocationCallOrder[1]!,
    );
    expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(5);
    const requests = writePayoutSpreadsheet.mock.calls[0]![0];
    expect(
      requests.map((request) => request.updateCells?.start?.rowIndex),
    ).toEqual([5, 7]);
    expect(
      writePayoutSpreadsheet.mock.calls[1]![0][0]!.updateDimensionProperties,
    ).toMatchObject({
      range: { startIndex: 6, endIndex: 7 },
      properties: { hiddenByUser: true },
    });
  });

  it("does not hide a completed column when its DM cannot be delivered", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const completed = grid(true);
      completed.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: NO_SHARE_COLOR };
      const formatted = structuredClone(completed);
      for (const row of [5, 7])
        formatted.sheets![0]!.data![0]!.rowData![
          row
        ]!.values![6]!.userEnteredFormat = { backgroundColor: NO_SHARE_COLOR };
      readPayoutSpreadsheet
        .mockResolvedValueOnce(completed)
        .mockResolvedValueOnce(completed)
        .mockResolvedValueOnce(formatted);
      const send = jest
        .fn<(_message: unknown) => Promise<void>>()
        .mockRejectedValue(new Error("DMs disabled"));
      const client = {
        users: {
          fetch: jest
            .fn<() => Promise<{ send: typeof send }>>()
            .mockResolvedValue({ send }),
        },
      };
      await hideCompletedPayoutColumns(client as never, "499171225046876170");
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
      expect(
        writePayoutSpreadsheet.mock.calls[0]![0].every(
          (request) => request.updateCells,
        ),
      ).toBe(true);
      expect(warning).toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it("does not hide a column that changes after the notification", async () => {
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const completed = grid(true);
      completed.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: NO_SHARE_COLOR };
      const formatted = structuredClone(completed);
      for (const row of [5, 7])
        formatted.sheets![0]!.data![0]!.rowData![
          row
        ]!.values![6]!.userEnteredFormat = { backgroundColor: NO_SHARE_COLOR };
      const changed = grid(true);
      readPayoutSpreadsheet
        .mockResolvedValueOnce(completed)
        .mockResolvedValueOnce(completed)
        .mockResolvedValueOnce(formatted)
        .mockResolvedValueOnce(changed);
      const send = jest
        .fn<(_message: unknown) => Promise<void>>()
        .mockResolvedValue();
      const client = {
        users: {
          fetch: jest
            .fn<() => Promise<{ send: typeof send }>>()
            .mockResolvedValue({ send }),
        },
      };
      await hideCompletedPayoutColumns(client as never, "499171225046876170");
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]![0]).toEqual(
        expect.objectContaining({
          content: expect.stringContaining("Could not confirm hiding"),
        }),
      );
    } finally {
      logged.mockRestore();
    }
  });

  it("does not notify again for an already hidden completed column", async () => {
    const completed = grid(true);
    completed.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
      { backgroundColor: NO_SHARE_COLOR };
    completed.sheets![0]!.data!.push({
      startColumn: 6,
      columnMetadata: [{ hiddenByUser: true }],
    });
    readPayoutSpreadsheet.mockResolvedValueOnce(completed);
    const client = { users: { fetch: jest.fn() } };
    await hideCompletedPayoutColumns(client as never, "499171225046876170");
    expect(client.users.fetch).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("does not hide when the headers are not confirmed green", async () => {
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const completed = grid(true);
      completed.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: NO_SHARE_COLOR };
      readPayoutSpreadsheet.mockResolvedValue(completed);
      const send = jest
        .fn<(_message: unknown) => Promise<void>>()
        .mockResolvedValue();
      const client = {
        users: {
          fetch: jest
            .fn<() => Promise<{ send: typeof send }>>()
            .mockResolvedValue({ send }),
        },
      };
      await hideCompletedPayoutColumns(client as never, "499171225046876170");
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Could not confirm hiding"),
        }),
      );
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    ["insert", 1],
    ["delete", 2],
  ] as const)(
    "warns about the temporary column when %s is unconfirmed",
    async (_operation, failedWrite) => {
      const logError = jest.spyOn(logger, "error").mockImplementation(() => {});
      try {
        const before = grid();
        before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
          { backgroundColor: READY_SHARE_COLOR };
        before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
          effectiveValue: { numberValue: 100_000 },
        };
        before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
          effectiveValue: { numberValue: 0 },
        };
        readPayoutSpreadsheet.mockResolvedValueOnce(before);
        for (let index = 0; index < failedWrite; index += 1)
          writePayoutSpreadsheet.mockResolvedValueOnce();
        writePayoutSpreadsheet.mockRejectedValueOnce(
          Object.assign(new Error("rejected"), { code: 403 }),
        );
        await expect(
          releasePayoutShares("499171225046876170", "alice", "all"),
        ).rejects.toThrow("temporary column H");
        expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(failedWrite + 1);
        expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(1);
        await expect(
          queuePayoutSheetOperation(async () => undefined),
        ).rejects.toThrow("uncertain");
      } finally {
        logError.mockRestore();
      }
    },
  );

  it("waits for a partial Unclaimed formula release to recalculate", async () => {
    const before = grid();
    const rows = before.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6]!.userEnteredFormat = {
      backgroundColor: READY_SHARE_COLOR,
    };
    rows[9]!.values![7] = {
      userEnteredValue: { formulaValue: "=100000+200000" },
      effectiveValue: { numberValue: 300_000 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
      effectiveValue: { numberValue: 400_000 },
    };
    before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
      effectiveValue: { numberValue: 20 },
    };
    const stale = structuredClone(before);
    const staleCells = stale.sheets![0]!.data![0]!.rowData![9]!.values!;
    staleCells[7]!.userEnteredValue = {
      formulaValue: "=(100000+200000)-150000",
    };
    const recalculated = structuredClone(stale);
    recalculated.sheets![0]!.data![0]!.rowData![9]!.values![7]!.effectiveValue =
      { numberValue: 150_000 };
    readPayoutSpreadsheet
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(recalculated);
    getPayoutDetails.mockResolvedValueOnce({
      pending: 0,
      shareReady: 250_000,
      distributed: 150_020,
      currency: "z",
    });
    const operation = releasePayoutShares(
      "499171225046876170",
      "alice",
      150_000,
    );
    await expect(operation).resolves.toMatchObject({
      released: 150_000,
      details: { shareReady: 250_000, distributed: 150_020 },
    });
    expect(
      writePayoutSpreadsheet.mock.calls[0]![0][0]!.updateCells!.rows![0]!
        .values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(100000+200000)-150000" });
    expect(writePayoutSpreadsheet.mock.calls[0]![0]).toHaveLength(1);
    expect(
      writePayoutSpreadsheet.mock.calls[0]![0][0]!.updateCells!.start!
        .columnIndex,
    ).toBe(7);
    expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(3);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(4);
  });

  it("consolidates ready runs into Unclaimed and verifies a partial release", async () => {
    const before = grid();
    const rows = before.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6]!.userEnteredFormat = {
      backgroundColor: READY_SHARE_COLOR,
    };
    before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
      effectiveValue: { numberValue: 100_000 },
    };
    before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
      effectiveValue: { numberValue: 0 },
    };
    const after = structuredClone(before);
    const cells = after.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[6]!.userEnteredFormat = { backgroundColor: NO_SHARE_COLOR };
    cells[7] = {
      userEnteredValue: { formulaValue: "=(G10)-30000" },
      effectiveValue: { numberValue: 70_000 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    readPayoutSpreadsheet
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(after);
    getPayoutDetails.mockResolvedValueOnce({
      pending: 0,
      shareReady: 70_000,
      distributed: 30_000,
      currency: "z",
    });
    await expect(
      releasePayoutShares("499171225046876170", "alice", 30_000),
    ).resolves.toMatchObject({
      released: 30_000,
      details: { shareReady: 70_000, distributed: 30_000 },
    });
    const updates = writePayoutSpreadsheet.mock.calls[0]![0];
    expect(updates).toHaveLength(2);
    expect(updates[0]!.updateCells!.start!.columnIndex).toBe(6);
    expect(
      updates[1]!.updateCells!.rows![0]!.values![0]!.userEnteredValue,
    ).toEqual({ formulaValue: "=(G10)-30000" });
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(4);
  });

  it("verifies a partial negative release from ready runs", async () => {
    const before = grid();
    const cell = before.sheets![0]!.data![0]!.rowData![9]!.values![6]!;
    cell.effectiveValue = { numberValue: -100_000 };
    cell.userEnteredFormat = { backgroundColor: READY_SHARE_COLOR };
    before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
      effectiveValue: { numberValue: -100_000 },
    };
    before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
      effectiveValue: { numberValue: 0 },
    };
    const after = structuredClone(before);
    const cells = after.sheets![0]!.data![0]!.rowData![9]!.values!;
    cells[6]!.userEnteredFormat = { backgroundColor: NO_SHARE_COLOR };
    cells[7] = {
      userEnteredValue: { formulaValue: "=(G10)-(-30000)" },
      effectiveValue: { numberValue: -70_000 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    readPayoutSpreadsheet
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(after);
    getPayoutDetails.mockResolvedValueOnce({
      pending: 0,
      shareReady: -70_000,
      distributed: -30_000,
      currency: "z",
    });
    await expect(
      releasePayoutShares("499171225046876170", "alice", -30_000),
    ).resolves.toMatchObject({ released: -30_000 });
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(4);
  });

  it("does not write for a zero release with empty Unclaimed", async () => {
    const before = grid();
    before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
      backgroundColor: READY_SHARE_COLOR,
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(before);
    await expect(
      releasePayoutShares("499171225046876170", "alice", 0),
    ).rejects.toThrow("nonzero whole zeny");
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("does not write when ready run shares cannot cover an empty-Unclaimed release", async () => {
    const before = grid();
    before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
      backgroundColor: READY_SHARE_COLOR,
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(before);
    await expect(
      releasePayoutShares("499171225046876170", "alice", 100_001),
    ).rejects.toThrow("insufficient");
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("does not write when Unclaimed cannot cover a numeric release", async () => {
    const before = grid();
    before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat = {
      backgroundColor: READY_SHARE_COLOR,
    };
    before.sheets![0]!.data![0]!.rowData![9]!.values![7] = {
      userEnteredValue: { numberValue: 50_000 },
      effectiveValue: { numberValue: 50_000 },
      userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(before);
    await expect(
      releasePayoutShares("499171225046876170", "alice", 60_000),
    ).rejects.toThrow("Unclaimed is insufficient");
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it.each([
    ["code", { code: 400 }],
    ["status", { status: 422 }],
    ["response status", { response: { status: 403 } }],
  ])(
    "keeps the queue available after a first-write rejection via %s",
    async (_source, status) => {
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      readPayoutSpreadsheet.mockResolvedValueOnce(before);
      writePayoutSpreadsheet.mockRejectedValueOnce(
        Object.assign(new Error("rejected"), status),
      );
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).rejects.toThrow("no changes were made");
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
      await expect(
        queuePayoutSheetOperation(async () => "available"),
      ).resolves.toBe("available");
    },
  );

  it.each([
    ["rejected", Object.assign(new Error("rejected"), { code: 429 }), true],
    ["timed out", new Error("timeout"), false],
  ])(
    "handles a rate-limited first write whose retry %s",
    async (_outcome, retryError, definitive) => {
      const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
      const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
      try {
        const before = grid();
        before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
          { backgroundColor: READY_SHARE_COLOR };
        before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
          effectiveValue: { numberValue: 100_000 },
        };
        before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
          effectiveValue: { numberValue: 0 },
        };
        readPayoutSpreadsheet.mockResolvedValueOnce(before);
        writePayoutSpreadsheet
          .mockRejectedValueOnce(
            Object.assign(new Error("rate limited"), { code: 429 }),
          )
          .mockRejectedValueOnce(retryError);
        await expect(
          releasePayoutShares("499171225046876170", "alice", "all"),
        ).rejects.toThrow(definitive ? "no changes were made" : "Do not retry");
        expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(2);
        const next = queuePayoutSheetOperation(async () => "available");
        if (definitive) await expect(next).resolves.toBe("available");
        else await expect(next).rejects.toThrow("uncertain");
      } finally {
        warning.mockRestore();
        logged.mockRestore();
      }
    },
  );

  it.each([
    ["timeout", new Error("timeout")],
    ["HTTP 408", Object.assign(new Error("timeout"), { status: 408 })],
    ["HTTP 500", Object.assign(new Error("server error"), { code: 500 })],
  ])(
    "blocks later sheet operations after an uncertain first write: %s",
    async (_kind, error) => {
      const logError = jest.spyOn(logger, "error").mockImplementation(() => {});
      const before = grid();
      before.sheets![0]!.data![0]!.rowData![9]!.values![6]!.userEnteredFormat =
        { backgroundColor: READY_SHARE_COLOR };
      before.sheets![1]!.data![0]!.rowData![2]!.values![2] = {
        effectiveValue: { numberValue: 100_000 },
      };
      before.sheets![1]!.data![0]!.rowData![2]!.values![3] = {
        effectiveValue: { numberValue: 0 },
      };
      readPayoutSpreadsheet.mockResolvedValueOnce(before);
      writePayoutSpreadsheet.mockRejectedValueOnce(error);
      await expect(
        releasePayoutShares("499171225046876170", "alice", "all"),
      ).rejects.toThrow("Do not retry");
      await expect(
        queuePayoutSheetOperation(async () => undefined),
      ).rejects.toThrow("uncertain");
      expect(logError).toHaveBeenCalledWith(
        "Payout share release failed after a Sheets write:",
        error,
      );
      logError.mockRestore();
    },
  );

  it("links an explicitly selected matching column and confirms it before syncing history", async () => {
    const existing = grid(true);
    existing.sheets![0]!.developerMetadata = [];
    entry.sheetsSync!.mode = "roster";
    entry.sheetsSync!.createIfMissing = false;
    readPayoutSpreadsheet
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(grid(true));

    const notice = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      {
        identifier: "one",
        column: "G",
      },
    );

    expect(notice).toContain("Google Sheets updated");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    expect(writePayoutSpreadsheet.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ createDeveloperMetadata: expect.anything() }),
    ]);
    expect(entry.sheetsSync!.status).toBe("synced");
  });

  it("confirms duplicate metadata for the same column without writing another link", async () => {
    const existing = grid(true);
    const metadata = existing.sheets![0]!.developerMetadata!;
    metadata.push(structuredClone(metadata[0]!));
    entry.sheetsSync!.mode = "roster";
    entry.sheetsSync!.createIfMissing = false;
    readPayoutSpreadsheet.mockResolvedValue(existing);

    const notice = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      { identifier: "one", column: "G" },
    );

    expect(notice).toContain("Google Sheets updated");
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
    expect(entry.sheetsSync!.status).toBe("synced");
  });

  it("does not mark an unconfirmed link as synced and retries without duplicating metadata", async () => {
    const existing = grid(true);
    existing.sheets![0]!.developerMetadata = [];
    entry.sheetsSync!.mode = "roster";
    entry.sheetsSync!.createIfMissing = false;
    readPayoutSpreadsheet
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(existing);

    const first = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      {
        identifier: "one",
        column: "G",
      },
    );
    expect(first).toContain("link was not confirmed");
    expect(entry.sheetsSync!.status).toBe("pending");
    readPayoutSpreadsheet.mockResolvedValue(grid(true));
    const second = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      {
        identifier: "one",
        column: "G",
      },
    );
    expect(second).toContain("Google Sheets updated");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    expect(entry.sheetsSync!.status).toBe("synced");
  });

  it("does not repeat a timed-out metadata write until the link is visible", async () => {
    const existing = grid(true);
    existing.sheets![0]!.developerMetadata = [];
    readPayoutSpreadsheet.mockResolvedValue(existing);
    writePayoutSpreadsheet.mockRejectedValueOnce(new Error("timeout"));
    const recovery = { identifier: "one", column: "G" };

    await syncPayoutExport(guild() as never, "thread", undefined, recovery);
    const retry = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      recovery,
    );
    expect(retry).toContain("previous column link is not confirmed");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    expect(entry.sheetsSync!.status).toBe("pending");

    readPayoutSpreadsheet.mockResolvedValue(grid(true));
    const confirmed = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      recovery,
    );
    expect(confirmed).toContain("Google Sheets updated");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    expect(entry.sheetsSync!.status).toBe("synced");
  });

  it.each(["F", "H", "not a column"])(
    "does not link a mismatched column %s",
    async (column) => {
      const existing = grid(true);
      existing.sheets![0]!.developerMetadata = [];
      readPayoutSpreadsheet.mockResolvedValue(existing);
      const notice = await syncPayoutExport(
        guild() as never,
        "thread",
        undefined,
        { identifier: "one", column },
      );
      expect(notice).toContain("not confirmed");
      expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
      expect(entry.sheetsSync!.status).toBe("pending");
    },
  );

  it.each(["vendor", "roster", "note", "metadata"])(
    "refuses to link a column with mismatched %s",
    async (mismatch) => {
      const existing = grid(true);
      const sheet = existing.sheets![0]!;
      sheet.developerMetadata = [];
      const rows = sheet.data![0]!.rowData!;
      if (mismatch === "vendor") {
        rows[6]!.values![6]!.userEnteredValue = { stringValue: "Other" };
      } else if (mismatch === "roster") {
        rows[9]!.values![6] = { userEnteredValue: { numberValue: 100 } };
      } else if (mismatch === "note") {
        rows[4]!.values![6]!.note = "another export";
      } else {
        sheet.developerMetadata = [
          {
            metadataKey: PAYOUT_EXPORT_METADATA_KEY,
            metadataValue: "other",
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
      }
      readPayoutSpreadsheet.mockResolvedValue(existing);
      const notice = await syncPayoutExport(
        guild() as never,
        "thread",
        undefined,
        {
          identifier: "one",
          column: "G",
        },
      );
      expect(notice).toContain("not confirmed");
      expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
      expect(entry.sheetsSync!.status).toBe("pending");
    },
  );

  it("blocks column recovery when roster delivery is incomplete or finalization started", async () => {
    entry.sheetsSync!.deliveryIncomplete = true;
    const incomplete = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      {
        identifier: "one",
        column: "G",
      },
    );
    expect(incomplete).toContain("roster delivery was incomplete");
    entry.sheetsSync!.deliveryIncomplete = false;
    entry.shareFinalization = { status: "ready", sheets: "pending" };
    const finalized = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      {
        identifier: "one",
        column: "G",
      },
    );
    expect(finalized).toContain("finalized");
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("rejects a recovery when the starter identifier differs from history", async () => {
    const notice = await syncPayoutExport(
      guild() as never,
      "thread",
      undefined,
      {
        identifier: "different",
        column: "G",
      },
    );
    expect(notice).toContain("does not match saved Sheets history");
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("blocks export and vendor sync after finalization intent is saved", async () => {
    entry.shareFinalization = { status: "cancelled", sheets: "confirmed" };

    const notice = await syncPayoutExport(guild() as never, "thread", {
      vendor: "Changed",
    });

    expect(notice).toContain("finalized");
    expect(entry.sheetsSync?.vendor).toBe("Vendor");
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it.each([
    { status: "pending" as const, deliveryIncomplete: false },
    { status: "synced" as const, deliveryIncomplete: true },
  ])(
    "rejects incomplete exports before any finalization write",
    async (state) => {
      const incomplete = { ...snapshot(), ...state };
      await expect(
        finalizePayoutExport(
          "FSN 2026",
          "499171225046876170",
          "thread",
          incomplete,
          "ready",
        ),
      ).rejects.toThrow("managed payout export is not ready for finalization");
      expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
      expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
    },
  );

  it("blocks finalization of another thread after an uncertain export write", async () => {
    writePayoutSpreadsheet.mockRejectedValueOnce(new Error("connection reset"));
    await syncPayoutExport(guild() as never, "thread");
    const synced = { ...snapshot(), status: "synced" as const };
    await expect(
      finalizePayoutExport(
        "FSN 2026",
        "499171225046876170",
        "other-thread",
        synced,
        "ready",
      ),
    ).rejects.toThrow("retry that payout before finalizing another export");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
  });

  it("finalizes by exact metadata and never retries an uncertain status write", async () => {
    const managedSnapshot = snapshot();
    managedSnapshot.status = "synced";
    const linkedSheet = grid(true);
    linkedSheet.sheets![0]!.data![0]!.rowData![9]!.values![6] = {
      userEnteredValue: { formulaValue: "=SOME_CUSTOM_FORMULA()" },
    };
    readPayoutSpreadsheet
      .mockResolvedValueOnce(linkedSheet)
      .mockResolvedValueOnce(grid(false));

    await finalizePayoutExport(
      "FSN 2026",
      "499171225046876170",
      "thread",
      managedSnapshot,
      "cancelled",
    );

    expect(readPayoutSpreadsheet).toHaveBeenCalledWith("FSN 2026", true);
    expect(writePayoutSpreadsheet).toHaveBeenCalledWith([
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

    const uncertainSheet = grid(true);
    readPayoutSpreadsheet.mockResolvedValue(uncertainSheet);
    writePayoutSpreadsheet.mockRejectedValueOnce(new Error("timeout"));
    await expect(
      finalizePayoutExport(
        "FSN 2026",
        "499171225046876170",
        "thread",
        managedSnapshot,
        "cancelled",
      ),
    ).rejects.toThrow("timeout");
    const writesBeforeRetry = writePayoutSpreadsheet.mock.calls.length;
    await expect(
      finalizePayoutExport(
        "FSN 2026",
        "499171225046876170",
        "thread",
        managedSnapshot,
        "cancelled",
      ),
    ).rejects.toThrow("uncertain outcome");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(writesBeforeRetry);
  });

  it("removes only the identified column regardless of its formulas", async () => {
    const linked = grid(true);
    linked.sheets![0]!.data![0]!.rowData![9]!.values![6] = {
      ...buildPendingShareCell(6, 1),
      userEnteredValue: { formulaValue: "=CUSTOM()" },
    };
    readPayoutSpreadsheet
      .mockResolvedValueOnce(linked)
      .mockResolvedValueOnce(grid(false));
    await removePayoutExportColumn("FSN 2026", "one");
    expect(writePayoutSpreadsheet).toHaveBeenCalledWith([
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

  it("leaves unmarked columns untouched and rejects ambiguous markers", async () => {
    await expect(removePayoutExportColumn("FSN 2026", "one")).rejects.toThrow(
      "pending status cannot be verified",
    );
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
    const linked = grid(true);
    const metadata = linked.sheets![0]!.developerMetadata!;
    metadata.push({
      ...metadata[0],
      location: {
        dimensionRange: {
          sheetId: 1,
          dimension: "COLUMNS",
          startIndex: 5,
          endIndex: 6,
        },
      },
    });
    readPayoutSpreadsheet.mockResolvedValueOnce(linked);
    await expect(
      removePayoutExportColumn("FSN 2026", "one"),
    ).rejects.toBeInstanceOf(PayoutSheetNoWriteAttemptError);
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it.each([
    ["ready", READY_SHARE_COLOR],
    ["distributed", NO_SHARE_COLOR],
  ])(
    "rejects %s and mixed processed shares before any write",
    async (_status, color) => {
      const linked = grid(true);
      const rows = linked.sheets![0]!.data![0]!.rowData!;
      rows[10]!.values![6] = {
        userEnteredValue: { formulaValue: "=CUSTOM()" },
        effectiveFormat: { backgroundColor: color },
      };
      readPayoutSpreadsheet.mockResolvedValue(linked);
      await expect(removePayoutExportColumn("FSN 2026", "one")).rejects.toThrow(
        "non-purple shares",
      );
      expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
    },
  );

  it("rejects an export with no purple participant cells", async () => {
    const linked = grid(true);
    linked.sheets![0]!.data![0]!.rowData![9]!.values![6] = {};
    readPayoutSpreadsheet.mockResolvedValue(linked);
    await expect(removePayoutExportColumn("FSN 2026", "one")).rejects.toThrow(
      "no purple participant cells",
    );
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("does not claim removal when the marker remains after a write", async () => {
    readPayoutSpreadsheet.mockResolvedValue(grid(true));
    await expect(removePayoutExportColumn("FSN 2026", "one")).rejects.toThrow(
      "still present",
    );
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    await expect(
      queuePayoutSheetOperation(async () => undefined),
    ).rejects.toThrow("uncertain Sheets outcome");
  });

  it("marks validation failures before the first Sheets write as safe to retry", async () => {
    const managedSnapshot = snapshot();
    managedSnapshot.status = "synced";
    readPayoutSpreadsheet.mockResolvedValue(grid(false));

    await expect(
      finalizePayoutExport(
        "FSN 2026",
        "499171225046876170",
        "thread",
        managedSnapshot,
        "cancelled",
      ),
    ).rejects.toBeInstanceOf(PayoutSheetNoWriteAttemptError);

    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it.each(["metadata", "note", "read failure"])(
    "does not confirm cancellation when read-back retains %s",
    async (remaining) => {
      const managedSnapshot = { ...snapshot(), status: "synced" as const };
      readPayoutSpreadsheet.mockResolvedValueOnce(grid(true));
      if (remaining === "read failure") {
        readPayoutSpreadsheet.mockRejectedValueOnce(new Error("read failed"));
      } else {
        const after = grid(remaining === "metadata");
        if (remaining === "note") {
          after.sheets![0]!.data![0]!.rowData![4]!.values![6] = { note: "one" };
        }
        readPayoutSpreadsheet.mockResolvedValueOnce(after);
      }
      await expect(
        finalizePayoutExport(
          "FSN 2026",
          "499171225046876170",
          "thread",
          managedSnapshot,
          "cancelled",
        ),
      ).rejects.toThrow(
        remaining === "read failure" ? "read failed" : "still present",
      );
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
      expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["insert", "read", "delete"])(
    "names the possible leftover temporary column when %s fails",
    async (stage) => {
      const managedSnapshot = { ...snapshot(), status: "synced" as const };
      const cleared = grid(true);
      const participant =
        cleared.sheets![0]!.data![0]!.rowData![9]!.values![6]!;
      delete participant.userEnteredValue;
      delete participant.effectiveValue;
      readPayoutSpreadsheet.mockResolvedValue(cleared);
      if (stage === "read") {
        readPayoutSpreadsheet
          .mockResolvedValueOnce(cleared)
          .mockRejectedValueOnce(new Error("read failed"));
      }
      writePayoutSpreadsheet.mockImplementation(async (requests) => {
        if (
          (stage === "insert" &&
            requests.some((request) => request.insertDimension)) ||
          (stage === "delete" &&
            requests.some((request) => request.deleteDimension))
        ) {
          throw new Error("write failed");
        }
      });
      await expect(
        finalizePayoutExport(
          "FSN 2026",
          "499171225046876170",
          "thread",
          managedSnapshot,
          "done-no-share",
        ),
      ).rejects.toThrow(
        'Temporary column H may remain beside the run in "FSN 2026"',
      );
    },
  );

  it("rejects no-share amounts before any Sheets write", async () => {
    readPayoutSpreadsheet.mockResolvedValue(grid(true));
    const operation = finalizePayoutExport(
      "FSN 2026",
      "499171225046876170",
      "thread",
      { ...snapshot(), status: "synced" },
      "done-no-share",
    );
    await expect(operation).rejects.toBeInstanceOf(
      PayoutSheetNoWriteAttemptError,
    );
    await expect(operation).rejects.toThrow(
      "Clear participant cell G10 manually",
    );
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("writes and verifies green, not yellow, for Done (no share)", async () => {
    const managedSnapshot = { ...snapshot(), status: "synced" as const };
    const spreadsheet = grid(true);
    const participant =
      spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6]!;
    delete participant.userEnteredValue;
    delete participant.effectiveValue;
    readPayoutSpreadsheet.mockResolvedValue(spreadsheet);
    writePayoutSpreadsheet.mockImplementation(async (requests) => {
      for (const request of requests) {
        const update = request.updateCells;
        if (!update) continue;
        const cell =
          spreadsheet.sheets![0]!.data![0]!.rowData![update.start!.rowIndex!]!
            .values![update.start!.columnIndex!]!;
        cell.userEnteredFormat = update.rows![0]!.values![0]!.userEnteredFormat;
        cell.effectiveFormat = cell.userEnteredFormat;
      }
    });

    await expect(
      finalizePayoutExport(
        "FSN 2026",
        "499171225046876170",
        "thread",
        managedSnapshot,
        "done-no-share",
      ),
    ).resolves.toMatchObject({ shareAmounts: [] });
    const color =
      spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6]!
        .effectiveFormat!.backgroundColor;
    expect(color).toEqual({ red: 0, green: 1, blue: 0 });
    expect(color).toEqual(NO_SHARE_COLOR);
    expect(color).not.toEqual(READY_SHARE_COLOR);
    expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(3);
  });

  it("does not confirm no-share if a participant amount reappears after the writes", async () => {
    const spreadsheet = grid(true);
    const participant =
      spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6]!;
    delete participant.userEnteredValue;
    delete participant.effectiveValue;
    readPayoutSpreadsheet.mockResolvedValue(spreadsheet);
    writePayoutSpreadsheet.mockImplementation(async (requests) => {
      if (requests.some((request) => request.deleteDimension)) {
        participant.userEnteredValue = { numberValue: 100 };
        participant.effectiveValue = { numberValue: 100 };
      }
    });

    await expect(
      finalizePayoutExport(
        "FSN 2026",
        "499171225046876170",
        "thread",
        { ...snapshot(), status: "synced" },
        "done-no-share",
      ),
    ).rejects.toThrow("Clear participant cell G10 manually");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
  });

  it("recalculates formulas after recoloring and returns evaluated Ready amounts", async () => {
    const managedSnapshot = snapshot();
    managedSnapshot.status = "synced";
    const spreadsheet = grid(true);
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2]!.effectiveValue =
      { numberValue: 150_000 };
    readPayoutSpreadsheet.mockResolvedValue(spreadsheet);
    writePayoutSpreadsheet.mockImplementation(async (requests) => {
      const worksheetRows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      for (const request of requests) {
        if (request.deleteDimension) {
          spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2]!.effectiveValue =
            { numberValue: 250_000 };
        }
        const update = request.updateCells;
        if (update?.start?.sheetId !== 1) continue;
        const row = update.start.rowIndex!;
        const column = update.start.columnIndex!;
        const cell = worksheetRows[row]!.values![column]!;
        cell.userEnteredFormat = { backgroundColor: READY_SHARE_COLOR };
        cell.effectiveFormat = { backgroundColor: READY_SHARE_COLOR };
      }
    });

    const amounts = await finalizePayoutExport(
      "FSN 2026",
      "499171225046876170",
      "thread",
      managedSnapshot,
      "ready",
    );

    expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(3);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
    expect(
      writePayoutSpreadsheet.mock.calls[0]![0].every((request) =>
        Boolean(request.updateCells),
      ),
    ).toBe(true);
    expect(writePayoutSpreadsheet.mock.calls[1]![0]).toEqual([
      {
        insertDimension: {
          range: {
            sheetId: 1,
            dimension: "COLUMNS",
            startIndex: 7,
            endIndex: 8,
          },
          inheritFromBefore: true,
        },
      },
    ]);
    expect(writePayoutSpreadsheet.mock.calls[2]![0]).toEqual([
      {
        deleteDimension: {
          range: {
            sheetId: 1,
            dimension: "COLUMNS",
            startIndex: 7,
            endIndex: 8,
          },
        },
      },
    ]);
    expect(writePayoutSpreadsheet.mock.invocationCallOrder[0]).toBeLessThan(
      readPayoutSpreadsheet.mock.invocationCallOrder[1]!,
    );
    expect(readPayoutSpreadsheet.mock.invocationCallOrder[1]).toBeLessThan(
      writePayoutSpreadsheet.mock.invocationCallOrder[2]!,
    );
    expect(amounts).toEqual({
      sheetName: "FSN 2026",
      columnName: "ET 29/10",
      payoutTotals: { totalEarned: 125_000, reimbursements: 25_000 },
      shareAmounts: [
        { userId: "111", thisRun: 100_000, totalUnclaimed: 250_000 },
      ],
    });
  });

  it("waits for the Combined balance to include the newly Ready run", async () => {
    const managedSnapshot = snapshot();
    managedSnapshot.status = "synced";
    const spreadsheet = grid(true);
    let readCount = 0;
    readPayoutSpreadsheet.mockImplementation(async () => {
      readCount += 1;
      if (readCount === 4) {
        spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2]!.effectiveValue =
          { numberValue: 350_000 };
      }
      return spreadsheet;
    });
    writePayoutSpreadsheet.mockImplementation(async (requests) => {
      const worksheetRows = spreadsheet.sheets![0]!.data![0]!.rowData!;
      for (const request of requests) {
        const update = request.updateCells;
        if (update?.start?.sheetId !== 1) continue;
        const cell =
          worksheetRows[update.start.rowIndex!]!.values![
            update.start.columnIndex!
          ]!;
        cell.userEnteredFormat = { backgroundColor: READY_SHARE_COLOR };
        cell.effectiveFormat = { backgroundColor: READY_SHARE_COLOR };
      }
    });

    const result = await finalizePayoutExport(
      "FSN 2026",
      "499171225046876170",
      "thread",
      managedSnapshot,
      "ready",
    );

    expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(4);
    expect(result.shareAmounts).toEqual([
      { userId: "111", thisRun: 100_000, totalUnclaimed: 350_000 },
    ]);
  });

  it.each(["loading", "missing"])(
    "polls %s run totals and returns the same read-back as participant shares",
    async (state) => {
      jest.useFakeTimers();
      try {
        const managedSnapshot = { ...snapshot(), status: "synced" as const };
        const initial = grid(true);
        initial.sheets![1]!.data![0]!.rowData![2]!.values![2]!.effectiveValue =
          { numberValue: 150_000 };
        const loading = grid(true);
        const rows = loading.sheets![0]!.data![0]!.rowData!;
        rows[9]!.values![6]!.userEnteredFormat = {
          backgroundColor: READY_SHARE_COLOR,
        };
        rows[9]!.values![6]!.effectiveFormat = {
          backgroundColor: READY_SHARE_COLOR,
        };
        rows[5]!.values![6] =
          state === "loading"
            ? { effectiveValue: { stringValue: "Loading..." } }
            : {};
        const ready = structuredClone(loading);
        ready.sheets![0]!.data![0]!.rowData![5]!.values![6] = {
          effectiveValue: { numberValue: 175_000 },
        };
        readPayoutSpreadsheet
          .mockResolvedValueOnce(initial)
          .mockResolvedValueOnce(initial)
          .mockResolvedValueOnce(loading)
          .mockResolvedValue(ready);
        const result = finalizePayoutExport(
          "FSN 2026",
          "499171225046876170",
          "thread",
          managedSnapshot,
          "ready",
        );
        await jest.runAllTimersAsync();
        await expect(result).resolves.toMatchObject({
          payoutTotals: { totalEarned: 175_000, reimbursements: 25_000 },
          shareAmounts: [
            { userId: "111", thisRun: 100_000, totalUnclaimed: 250_000 },
          ],
        });
        expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
        expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(4);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("does not confirm Ready when run totals stay unevaluated", async () => {
    jest.useFakeTimers();
    try {
      const managedSnapshot = { ...snapshot(), status: "synced" as const };
      const initial = grid(true);
      initial.sheets![1]!.data![0]!.rowData![2]!.values![2]!.effectiveValue = {
        numberValue: 150_000,
      };
      const updated = grid(true);
      const rows = updated.sheets![0]!.data![0]!.rowData!;
      rows[9]!.values![6]!.userEnteredFormat = {
        backgroundColor: READY_SHARE_COLOR,
      };
      rows[9]!.values![6]!.effectiveFormat = {
        backgroundColor: READY_SHARE_COLOR,
      };
      rows[7]!.values![6] = { effectiveValue: { stringValue: "Loading..." } };
      readPayoutSpreadsheet
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(initial)
        .mockResolvedValue(updated);
      const result = finalizePayoutExport(
        "FSN 2026",
        "499171225046876170",
        "thread",
        managedSnapshot,
        "ready",
      );
      const rejection = expect(result).rejects.toThrow(
        "must be evaluated numbers",
      );
      await jest.runAllTimersAsync();
      await rejection;
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
      expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(10);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(["stale", "unevaluated"])(
    "stops after eight reads when the Combined balance stays %s",
    async (balanceState) => {
      jest.useFakeTimers();
      const startedAt = Date.now();
      try {
        const managedSnapshot = snapshot();
        managedSnapshot.status = "synced";
        const initialSpreadsheet = grid(true);
        const updatedSpreadsheet = grid(true);
        const runCell =
          updatedSpreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![6]!;
        runCell.userEnteredFormat = { backgroundColor: READY_SHARE_COLOR };
        runCell.effectiveFormat = { backgroundColor: READY_SHARE_COLOR };
        if (balanceState === "unevaluated") {
          updatedSpreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![2]!.effectiveValue =
            { stringValue: "Loading..." };
        }
        readPayoutSpreadsheet
          .mockResolvedValue(updatedSpreadsheet)
          .mockResolvedValueOnce(initialSpreadsheet)
          .mockResolvedValueOnce(initialSpreadsheet);
        const result = finalizePayoutExport(
          "FSN 2026",
          "499171225046876170",
          "thread",
          managedSnapshot,
          "ready",
        );
        const rejection = expect(result).rejects.toThrow(
          balanceState === "stale"
            ? "has not yet included this run"
            : "evaluated numeric payout amounts",
        );

        await jest.runAllTimersAsync();
        await rejection;

        expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(10);
        expect(Date.now() - startedAt).toBe(14_000);
        expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("reconciles every potentially committed roster after consecutive timeouts", async () => {
    const spreadsheet = grid(true);
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[10]!.values![2] = { userEnteredValue: { stringValue: "@bob" } };
    rows[11] = { values: [] };
    rows[11]!.values![2] = { userEnteredValue: { stringValue: "@cara" } };
    const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    for (const [offset, tag] of ["bob", "cara"].entries()) {
      const row = offset + 3;
      combinedRows[row] = {
        values: [
          { userEnteredValue: { stringValue: `@${tag}` } },
          {
            userEnteredValue: {
              formulaValue: `=IFERROR(VLOOKUP($A${row + 1},'FSN 2026'!$C$10:$Z$100,8,FALSE),0)`,
            },
          },
        ],
      };
    }
    const currentGuild = guild();
    currentGuild.members.fetch.mockImplementation(async (options: unknown) => {
      const userId = (options as { user: string }).user;
      const tag =
        userId === "111" ? "alice" : userId === "222" ? "bob" : "cara";
      return { displayName: tag, user: { username: tag, tag } };
    });
    entry.sheetsSync!.status = "synced";
    readPayoutSpreadsheet.mockResolvedValue(spreadsheet);
    let attempts = 0;
    writePayoutSpreadsheet.mockImplementation(async (requests) => {
      for (const request of requests) {
        const update = request.updateCells;
        if (update?.start?.sheetId !== 1) continue;
        rows[update.start.rowIndex!]!.values![update.start.columnIndex!] =
          update.rows![0]!.values![0]!;
      }
      if (++attempts <= 2) throw new Error("timeout after commit");
    });
    await syncPayoutExport(currentGuild as never, "thread", {
      userIds: ["111", "222"],
    });
    entry = JSON.parse(JSON.stringify(entry)) as SignupExportHistoryEntry;
    await syncPayoutExport(currentGuild as never, "thread", {
      userIds: ["111", "222", "333"],
    });
    entry = JSON.parse(JSON.stringify(entry)) as SignupExportHistoryEntry;
    expect(
      entry.sheetsSync?.pendingRosters?.map((roster) => roster.userIds),
    ).toEqual([["111", "222"]]);

    const notice = await syncPayoutExport(currentGuild as never, "thread", {
      userIds: ["111"],
    });
    expect(notice).toContain("Google Sheets updated");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(3);
    expect(entry.sheetsSync?.pendingRosters).toBeUndefined();
    expect(rows[9]!.values![6]!.userEnteredValue?.formulaValue).toBe(
      "=(G$6-G$8)/1",
    );
    expect(rows[10]!.values![6]!.userEnteredValue).toBeUndefined();
    expect(rows[11]!.values![6]!.userEnteredValue).toBeUndefined();
  });

  it("uses saved Discord identities from other exports before creating a run", async () => {
    const spreadsheet = grid();
    spreadsheet.sheets![0]!.data![0]!.rowData![9]!.values![2] = {
      userEnteredValue: { stringValue: "@alice-old" },
    };
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![0] = {
      userEnteredValue: { stringValue: "@alice-old" },
    };
    const oldIdentity = {
      userId: "111",
      displayName: "Alice",
      discordTag: "alice-old",
    };
    const previousSnapshot = {
      ...snapshot(),
      status: "synced" as const,
      members: [oldIdentity],
      syncedMembers: [oldIdentity],
    };
    history = {
      previous: { threadId: "previous", sheetsSync: previousSnapshot },
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(spreadsheet);

    await syncPayoutExport(guild() as never, "thread");

    expect(readPayoutSpreadsheet).toHaveBeenCalledWith("FSN 2026", true);
    expect(JSON.stringify(writePayoutSpreadsheet.mock.calls[0]?.[0])).toContain(
      "@alice",
    );
    expect(
      JSON.stringify(writePayoutSpreadsheet.mock.calls[0]?.[0]),
    ).not.toContain("@alice-old");
  });

  it("resolves changed usernames and migrates retained user IDs instead of appending", async () => {
    entry.sheetsSync!.status = "synced";
    const currentGuild = guild(true);
    readPayoutSpreadsheet.mockResolvedValue(grid(true));
    const notice = await syncPayoutExport(currentGuild as never, "thread", {
      userIds: ["111"],
    });
    expect(notice).toContain("Google Sheets updated");
    expect(readPayoutSpreadsheet).toHaveBeenCalledWith("FSN 2026", true);
    const requests = writePayoutSpreadsheet.mock.calls[0]![0];
    expect(JSON.stringify(requests)).toContain("@alice#1234");
    expect(requests.some((request) => request.copyPaste)).toBe(false);
    expect(entry.sheetsSync?.syncedMembers?.[0]?.discordTag).toBe("alice#1234");
    expect(updatePayoutIdentities).toHaveBeenCalledWith(
      "499171225046876170",
      [{ userId: "111", displayName: "Alice", discordTag: "alice#1234" }],
    );
  });

  it("skips all Sheets work for an unmapped guild", async () => {
    expect(
      await syncPayoutExport({ id: "unmapped-guild" } as never, "thread"),
    ).toBe("");
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("persists roster history edits for an unmapped guild without Sheets work", async () => {
    expect(
      await syncPayoutExport({ id: "unmapped-guild" } as never, "thread", {
        contents: ["new roster"],
        userIds: ["222"],
      }),
    ).toBe("");
    expect(entry.contents).toEqual(["new roster"]);
    expect(entry.participantUserIds).toEqual(["222"]);
    expect(entry.sheetsSync?.userIds).toEqual(["222"]);
    expect(entry.sheetsSync?.mode).toBe("roster");
    expect(entry.sheetsSync?.status).toBe("pending");
    expect(save).toHaveBeenCalledTimes(1);
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("preserves roster IDs independently of a vendor containing a removed member mention", async () => {
    entry.participantUserIds = ["222"];
    entry.sheetsSync = undefined;
    entry.contents = [
      "01: Champ - <@222>\n\nParticipants: **1**\nVendor: **none**",
    ];
    await syncPayoutExport({ id: "unmapped-guild" } as never, "thread", {
      starterContent:
        "01: Champ - <@222>\n\nParticipants: **1**\nVendor: **<@111>**",
      vendor: "<@111>",
    });
    expect(entry.participantUserIds).toEqual(["222"]);
  });

  it("reports history persistence failures for unmapped roster edits", async () => {
    save.mockRejectedValueOnce(new Error("disk failure"));
    await expect(
      syncPayoutExport({ id: "unmapped-guild" } as never, "thread", {
        contents: ["new roster"],
        userIds: ["222"],
      }),
    ).resolves.toContain(
      "Payout export history could not be saved: disk failure",
    );
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("synchronizes the configured development worksheet in the same spreadsheet", async () => {
    const spreadsheet = grid();
    spreadsheet.sheets![0]!.properties!.title = "DevTestSheet";
    spreadsheet.sheets![1]!.data![0]!.rowData![2]!.values![1]!.userEnteredValue =
      {
        formulaValue:
          "=IFERROR(VLOOKUP($A3,'DevTestSheet'!$C$10:$Z$100,8,FALSE),0)",
      };
    readPayoutSpreadsheet.mockResolvedValueOnce(spreadsheet);
    const developmentGuild = { ...guild(), id: "1115484031455346718" };
    expect(
      await syncPayoutExport(developmentGuild as never, "thread"),
    ).toContain("Google Sheets updated: DevTestSheet");
    expect(readPayoutSpreadsheet).toHaveBeenCalledWith("DevTestSheet");
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
  });

  it.each([
    "History file could not be read",
    "Invalid history JSON",
    "The export history is missing",
    "The export history is ambiguous",
  ])("warns about stale history when resolution fails: %s", async (message) => {
    historyResolutionError = new Error(message);

    const notice = await syncPayoutExport(guild() as never, "thread", {
      contents: ["edited roster"],
      userIds: ["222"],
    });

    expect(notice).toContain(
      `Payout export history could not be resolved: ${message}`,
    );
    expect(notice).toContain("Currently Vending list may be stale");
    expect(notice).toContain("contact an administrator");
    expect(notice).toContain("Google Sheets was not confirmed updated");
    expect(notice).toContain("Please update Google Sheets manually");
    expect(entry.contents).toEqual(["old"]);
    expect(save).not.toHaveBeenCalled();
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("does not report stale history for a Sheets failure after persisting the roster", async () => {
    readPayoutSpreadsheet.mockRejectedValueOnce(
      new Error("Sheets unavailable"),
    );

    const notice = await syncPayoutExport(guild() as never, "thread", {
      contents: ["edited roster"],
      userIds: ["111"],
    });

    expect(notice).toContain("Google Sheets was not confirmed updated");
    expect(notice).not.toContain("Currently Vending list may be stale");
    expect(notice).not.toContain("Payout export history could not be");
    expect(entry.contents).toEqual(["edited roster"]);
    expect(save).toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("reports mapped history save failures with the stale-history warning", async () => {
    entry.sheetsSync!.status = "synced";
    const error = new Error("disk failure");
    const log = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    save.mockRejectedValueOnce(error);

    const notice = await syncPayoutExport(guild() as never, "thread", {
      contents: ["edited roster"],
      userIds: ["111"],
    });

    expect(notice).toContain(
      "Payout export history could not be saved: disk failure",
    );
    expect(notice).toContain("Currently Vending list may be stale");
    expect(notice).toContain("contact an administrator");
    expect(notice).toContain("Google Sheets was not confirmed updated");
    expect(notice).toContain("Please update Google Sheets manually");
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Could not synchronize payout export:"),
      error,
    );
    log.mockRestore();
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("keeps the previous synced roster while applying a roster edit", async () => {
    entry.sheetsSync!.status = "synced";
    const spreadsheet = grid(true);
    const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    combinedRows[2]!.values![1] = {
      userEnteredValue: {
        formulaValue:
          "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$100,8,FALSE),0)",
      },
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(spreadsheet);

    await syncPayoutExport(guild() as never, "thread", {
      contents: ["updated roster"],
      userIds: ["111", "222"],
    });

    expect(entry.sheetsSync?.syncedParticipantCount).toBe(2);
    expect(entry.sheetsSync?.syncedMembers).toEqual([
      {
        userId: "111",
        displayName: "Alice",
        discordTag: "alice",
      },
      {
        userId: "222",
        displayName: "Bob",
        discordTag: "bob",
      },
    ]);
    expect(JSON.stringify(writePayoutSpreadsheet.mock.calls[0]?.[0])).toContain(
      "=(G$6-G$8)/2",
    );
  });

  it("uses the legacy Discord tag when resolving participant rows", async () => {
    entry.sheetsSync!.members = undefined;
    entry.sheetsSync!.mode = "roster";
    entry.sheetsSync!.status = "pending";
    const spreadsheet = grid(true);
    const sheetRows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    sheetRows[9]!.values![2] = {
      userEnteredValue: { stringValue: "@alice#1234" },
    };
    const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    combinedRows[2]!.values![0] = {
      userEnteredValue: { stringValue: "@alice#1234" },
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(spreadsheet);

    await syncPayoutExport(guild(true) as never, "thread");

    expect(entry.sheetsSync?.members).toEqual([
      { userId: "111", displayName: "Alice", discordTag: "alice#1234" },
    ]);
    expect(updatePayoutIdentities).toHaveBeenCalledWith(
      "499171225046876170",
      [{ userId: "111", displayName: "Alice", discordTag: "alice#1234" }],
    );
    expect(backfillPayoutIdentities).not.toHaveBeenCalled();
    expect(writePayoutSpreadsheet).toHaveBeenCalled();
  });

  it("accepts an uncertain previous write matching the pending roster", async () => {
    const spreadsheet = grid(true);
    const rows = spreadsheet.sheets![0]!.data![0]!.rowData!;
    rows[9]!.values![6] = buildPendingShareCell(6, 2);
    rows[10]!.values![0] = { userEnteredValue: { stringValue: "Bob" } };
    rows[10]!.values![2] = { userEnteredValue: { stringValue: "@bob" } };
    rows[10]!.values![6] = buildPendingShareCell(6, 2);
    const combinedRows = spreadsheet.sheets![1]!.data![0]!.rowData!;
    combinedRows[2]!.values![1] = {
      userEnteredValue: {
        formulaValue:
          "=IFERROR(VLOOKUP($A3,'FSN 2026'!$C$10:$Z$100,8,FALSE),0)",
      },
    };
    entry.sheetsSync = {
      ...snapshot(),
      mode: "roster",
      status: "pending",
      userIds: ["111", "222"],
      members: [
        { userId: "111", displayName: "Alice", discordTag: "alice" },
        { userId: "222", displayName: "Bob", discordTag: "bob" },
      ],
      syncedParticipantCount: 1,
      syncedMembers: [
        { userId: "111", displayName: "Alice", discordTag: "alice" },
      ],
      previousPendingRoster: {
        userIds: ["111"],
        members: [{ userId: "111", displayName: "Alice", discordTag: "alice" }],
      },
    };
    readPayoutSpreadsheet.mockResolvedValueOnce(spreadsheet);

    await syncPayoutExport(guild() as never, "thread");

    expect(entry.sheetsSync?.status).toBe("synced");
    expect(entry.sheetsSync?.syncedParticipantCount).toBe(2);
  });

  it("persists success and makes repeated exports a no-op", async () => {
    const first = await queuePayoutSheetOperation(() =>
      syncPayoutExport(guild() as never, "thread"),
    );
    expect(first).toBe(
      "Google Sheets updated: FSN 2026 (**ET 29/10**).\nNote: Cell formulas are defaults. Please review and adjust them if needed.",
    );
    expect(entry.sheetsSync?.status).toBe("synced");
    expect(entry.sheetsSync?.syncedParticipantCount).toBe(1);
    expect(entry.sheetsSync?.syncedMembers).toEqual(entry.sheetsSync?.members);
    expect(backfillPayoutIdentities).toHaveBeenCalledWith(
      "499171225046876170",
      [{ userId: "111", displayName: "Alice", discordTag: "alice" }],
    );
    expect(updatePayoutIdentities).not.toHaveBeenCalled();
    expect(await syncPayoutExport(guild() as never, "thread")).toContain(
      "already synchronized",
    );
    expect(backfillPayoutIdentities).toHaveBeenCalledTimes(2);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
  });

  it("persists a successful sync before a best-effort identity write", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    backfillPayoutIdentities.mockRejectedValueOnce(
      new Error("identity storage unavailable"),
    );

    const notice = await syncPayoutExport(guild() as never, "thread");

    expect(notice).toContain("Google Sheets updated");
    expect(entry.sheetsSync).toMatchObject({
      status: "synced",
      syncedParticipantCount: 1,
      syncedMembers: [
        { userId: "111", displayName: "Alice", discordTag: "alice" },
      ],
    });
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(
      backfillPayoutIdentities.mock.invocationCallOrder[0]!,
    );
    expect(warning).toHaveBeenCalledWith(
      "Could not record payout identities:",
      expect.any(Error),
    );
    warning.mockRestore();
  });

  it("does not fail an already-synchronized retry on identity backfill errors", async () => {
    const warning = jest.spyOn(logger, "warn").mockImplementation(() => {});
    entry.sheetsSync!.status = "synced";
    entry.sheetsSync!.syncedMembers = entry.sheetsSync!.members;
    backfillPayoutIdentities.mockRejectedValueOnce(
      new Error("malformed identity file"),
    );

    await expect(
      syncPayoutExport(guild() as never, "thread"),
    ).resolves.toContain("already synchronized");
    expect(warning).toHaveBeenCalledWith(
      "Could not record payout identities:",
      expect.any(Error),
    );
    warning.mockRestore();
  });

  it("edits the starter after Sheets succeeds and persists it without changing continuations", async () => {
    entry.contents = [originalStarter, "continuation"];
    await syncPayoutExport(guild() as never, "thread");
    const content =
      "Roster\n*Your Time: <t:123:F>*\nGoogle Sheets: FSN 2026 (**ET 29/10**)\n-# Export ID: one";
    expect(editStarter).toHaveBeenCalledWith({
      content,
      allowedMentions: { parse: [] },
    });
    expect(entry.contents).toEqual([content, "continuation"]);
    expect(writePayoutSpreadsheet.mock.invocationCallOrder[0]).toBeLessThan(
      editStarter.mock.invocationCallOrder[0]!,
    );
  });

  it("retries a failed starter edit without rewriting already synchronized Sheets", async () => {
    editStarter.mockRejectedValueOnce(new Error("Missing Permissions"));
    const result = await syncPayoutExport(guild() as never, "thread");
    expect(result).toContain("Google Sheets updated");
    expect(result).toContain("first post could not be updated");
    expect(result).not.toContain("Please update Google Sheets manually");
    expect(entry.sheetsSync?.status).toBe("synced");
    await syncPayoutExport(guild() as never, "thread");
    expect(editStarter).toHaveBeenCalledTimes(2);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ isThread: () => false }, "payout thread is unavailable"],
    [
      { isThread: () => true, fetchStarterMessage: async () => null },
      "payout starter post is unavailable",
    ],
  ])(
    "retains a successful Sheets sync when the payout post is unavailable",
    async (channel, detail) => {
      const currentGuild = guild();
      const unavailableGuild = {
        ...currentGuild,
        channels: { fetch: jest.fn(async () => channel) },
      };
      const result = await syncPayoutExport(
        unavailableGuild as never,
        "thread",
      );
      expect(result).toContain("Google Sheets updated");
      expect(result).toContain(detail);
      expect(entry.sheetsSync?.status).toBe("synced");
      expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
    },
  );

  it("does not edit a starter that already contains the destination", async () => {
    const content =
      "Roster\n*Your Time: <t:123:F>*\nGoogle Sheets: FSN 2026 (**ET 29/10**)\n-# Export ID: one";
    fetchStarterMessage.mockResolvedValueOnce({ content, edit: editStarter });
    await syncPayoutExport(guild() as never, "thread");
    expect(editStarter).not.toHaveBeenCalled();
  });

  it("reports write failures without rejecting or discarding retry input", async () => {
    writePayoutSpreadsheet.mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: 403 }),
    );
    expect(await syncPayoutExport(guild() as never, "thread")).toContain(
      "Please update Google Sheets manually",
    );
    expect(entry.sheetsSync?.status).toBe("pending");
    expect(entry.sheetsSync?.title).toBe("ET 29/10");
    expect(editStarter).not.toHaveBeenCalled();
  });

  it("looks up the marker after an uncertain write instead of inserting twice", async () => {
    writePayoutSpreadsheet.mockRejectedValueOnce(
      Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    );
    await syncPayoutExport(guild() as never, "thread");
    readPayoutSpreadsheet.mockResolvedValueOnce(grid(true));
    expect(await syncPayoutExport(guild() as never, "thread")).toContain(
      "Google Sheets updated",
    );
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
  });

  it("blocks another export until an uncertain batch is reconciled", async () => {
    writePayoutSpreadsheet.mockRejectedValueOnce(
      Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    );
    await syncPayoutExport(guild() as never, "thread");
    const firstCallCount = readPayoutSpreadsheet.mock.calls.length;
    entry = {
      threadId: "other-thread",
      contents: [],
      sheetsSync: { ...snapshot(), identifier: "other" },
    };

    const notice = await syncPayoutExport(guild() as never, "other-thread");

    expect(notice).toContain("retry that payout");
    expect(readPayoutSpreadsheet).toHaveBeenCalledTimes(firstCallCount);
    expect(writePayoutSpreadsheet).toHaveBeenCalledTimes(1);
  });

  it("never creates a guessed column for a legacy export", async () => {
    entry.sheetsSync = undefined;
    const result = await syncPayoutExport(guild() as never, "thread", {
      starterContent: "updated vendor",
      vendor: "none",
    });
    expect(result).toContain("older export");
    expect(result).toContain("manually");
    expect(entry.contents).toEqual(["updated vendor"]);
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("updates vendor from saved members without promoting their identities", async () => {
    const savedMembers = [
      { userId: "111", displayName: "Alice", discordTag: "alice" },
    ];
    entry.sheetsSync!.status = "synced";
    entry.sheetsSync!.createIfMissing = false;
    entry.sheetsSync!.members = savedMembers;
    readPayoutSpreadsheet.mockResolvedValueOnce(grid(true));
    await syncPayoutExport(guild() as never, "thread", {
      starterContent: "new",
      vendor: "n/a",
    });
    expect(writePayoutSpreadsheet.mock.calls[0]![0]).toHaveLength(1);
    expect(
      writePayoutSpreadsheet.mock.calls[0]![0][0]!.updateCells?.start?.rowIndex,
    ).toBe(6);
    expect(entry.sheetsSync?.vendor).toBe("n/a");
    expect(backfillPayoutIdentities).toHaveBeenCalledWith(
      "499171225046876170",
      savedMembers,
    );
    expect(updatePayoutIdentities).not.toHaveBeenCalled();
  });

  it("retains failed roster work when a later vendor edit arrives", async () => {
    entry.sheetsSync!.status = "synced";
    readPayoutSpreadsheet.mockResolvedValue(grid(true));
    writePayoutSpreadsheet.mockRejectedValueOnce(
      new Error("temporary failure"),
    );
    await syncPayoutExport(guild() as never, "thread", {
      contents: ["new roster"],
      userIds: ["111"],
    });
    expect(entry.sheetsSync?.mode).toBe("roster");
    expect(entry.sheetsSync?.status).toBe("pending");
    await syncPayoutExport(guild() as never, "thread", {
      starterContent: "new vendor",
      vendor: "none",
    });
    expect(
      writePayoutSpreadsheet.mock.calls[1]![0].some(
        (request) => request.updateCells?.start?.rowIndex === 9,
      ),
    ).toBe(true);
    expect(
      writePayoutSpreadsheet.mock.calls[1]![0].find(
        (request) => request.updateCells?.start?.rowIndex === 6,
      )?.updateCells?.rows?.[0]?.values?.[0]?.userEnteredValue?.stringValue,
    ).toBe("none");
    expect(entry.contents?.[0]).toContain(
      "Google Sheets: FSN 2026 (**ET 29/10**)",
    );
  });

  it("does not sync an incompletely delivered Discord roster on a duplicate export", async () => {
    entry.sheetsSync!.deliveryIncomplete = true;
    expect(await syncPayoutExport(guild() as never, "thread")).toContain(
      "delivery was incomplete",
    );
    expect(writePayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("keeps spreadsheet operations ordered and continues after an error", async () => {
    const order: number[] = [];
    const first = queuePayoutSheetOperation(async () => {
      order.push(1);
      throw new Error("failed");
    });
    const second = queuePayoutSheetOperation(async () => {
      order.push(2);
    });
    await expect(first).rejects.toThrow("failed");
    await second;
    expect(order).toEqual([1, 2]);
  });
});
