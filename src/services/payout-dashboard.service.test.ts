import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { ExportHistory } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";

const instanceTypes = [
  {
    name: "Endless Tower",
    emoji: "ET",
    initials: "ET",
    keywords: ["ET"],
    maxAttempts: 2,
  },
  {
    name: "Old Glast Heim",
    emoji: "OGH",
    initials: "OGH",
    keywords: ["OGH"],
    maxAttempts: 2,
  },
];

jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS: {
    payoutWorksheets: { guild: "Payouts" },
    cooldownInstanceTypesByGuild: { guild: instanceTypes },
  },
}));

const readPayoutSpreadsheet =
  jest.fn<typeof import("./google-sheets.service.js").readPayoutSpreadsheet>();
jest.unstable_mockModule("./google-sheets.service.js", () => ({
  readPayoutSpreadsheet,
}));

const readPendingPayoutShareAmount =
  jest.fn<
    typeof import("../utils/payout-sheet-export.js").readPendingPayoutShareAmount
  >();
jest.unstable_mockModule("../utils/payout-sheet-export.js", () => ({
  readPendingPayoutShareAmount,
}));

const loggerWarn = jest.fn();
jest.unstable_mockModule("../utils/logger.js", () => ({
  logger: {
    log: jest.fn(),
    warn: loggerWarn,
    error: jest.fn(),
  },
}));

const { getExportRunKey } = await import("../utils/signup-export.js");
const { getPayoutDashboardPendingShares } =
  await import("./payout-dashboard.service.js");

const sheet = (overrides: Partial<SignupSheet> = {}): SignupSheet => ({
  guildId: "guild",
  channelId: "signup-channel",
  title: "Friday Run",
  organizerName: "Alice",
  organizerAvatarUrl: "",
  partySizes: [1],
  slots: [],
  reserves: [],
  notes: null,
  thumbnailUrl: null,
  color: null,
  instanceType: "Endless Tower",
  timestamp: Math.floor(
    new Date("2026-12-18T20:00:00Z").getTime() / 1_000,
  ),
  scheduleTimezone: null,
  serverTimezone: "GMT",
  ...overrides,
});

const entry = (
  identifier: string,
  title = "ET 18/12",
  overrides: ExportHistory[string] = {
    threadId: null,
  },
): ExportHistory[string] => ({
  threadId: "thread",
  signupChannelId: "signup-channel",
  sheetsSync: {
    identifier,
    title,
    vendor: "Vendor",
    userIds: ["user"],
    mode: "create",
    status: "synced",
  },
  ...overrides,
});

beforeEach(() => {
  readPayoutSpreadsheet.mockResolvedValue({} as never);
  readPendingPayoutShareAmount.mockReturnValue(1_000);
});

describe("getPayoutDashboardPendingShares", () => {
  it("isolates invalid exports and skips completed or removed history", async () => {
    const currentSheet = sheet();
    const validId = getExportRunKey(currentSheet, "Endless Tower");
    const exports: ExportHistory = {
      "bad-export": entry("bad"),
      [validId]: entry("valid"),
      removed: entry("removed", undefined, {
        threadId: "removed-thread",
        removal: { sheets: "confirmed" },
      }),
      finalized: entry("finalized", undefined, {
        threadId: "finalized-thread",
        shareFinalization: {
          status: "done-no-share",
          sheets: "confirmed",
        },
      }),
    };
    readPendingPayoutShareAmount.mockImplementation(
      (_spreadsheet, _worksheet, identifier) => {
        if (identifier === "bad") throw new Error("Column is not linked");
        return 1_000;
      },
    );

    const shares = await getPayoutDashboardPendingShares(
      "guild",
      "Alice",
      exports,
      { "signup-channel": currentSheet },
    );

    expect(shares).toEqual([
      expect.objectContaining({
        id: validId,
        amount: 1_000,
        timestamp: currentSheet.timestamp! * 1_000,
        instanceEmojis: ["ET"],
      }),
    ]);
    expect(readPendingPayoutShareAmount).toHaveBeenCalledTimes(2);
    expect(loggerWarn).toHaveBeenCalledWith(
      "Could not read pending dashboard share for export bad-export:",
      expect.any(Error),
    );
  });

  it("does not reuse timestamp or instance metadata from a newer signup sheet", async () => {
    const staleId = getExportRunKey(
      sheet(),
      "Endless Tower",
    );
    const newSheet = sheet({
      title: "Next Week",
      instanceType: "Old Glast Heim",
      timestamp:
        Math.floor(new Date("2026-12-25T20:00:00Z").getTime() / 1_000),
    });

    const shares = await getPayoutDashboardPendingShares(
      "guild",
      "Alice",
      { [staleId]: entry("old") },
      { "signup-channel": newSheet },
    );

    expect(shares[0]).toMatchObject({
      timestamp: null,
      instanceEmojis: ["ET"],
    });
  });

  it("handles combined run keys, array selections, and skipped amounts", async () => {
    const currentSheet = sheet({
      instanceType: ["Endless Tower", "Old Glast Heim"],
    });
    const combinedId = getExportRunKey(currentSheet);
    const exports: ExportHistory = {
      [combinedId]: entry("combined"),
      unsynced: {
        threadId: "pending-thread",
        sheetsSync: {
          ...entry("pending").sheetsSync!,
          status: "pending",
        },
      },
      noAmount: entry("no-amount", "ET 18/12", {
        threadId: "no-amount-thread",
      }),
    };
    readPendingPayoutShareAmount.mockImplementation(
      (_spreadsheet, _worksheet, identifier) =>
        identifier === "no-amount" ? null : 500,
    );

    const shares = await getPayoutDashboardPendingShares(
      "guild",
      "Alice",
      exports,
      { "signup-channel": currentSheet },
    );

    expect(shares).toEqual([
      expect.objectContaining({
        id: combinedId,
        amount: 500,
        instanceEmojis: ["ET", "OGH"],
      }),
    ]);
  });

  it("uses only the matching instance metadata for a split export", async () => {
    const currentSheet = sheet({
      instanceType: ["Endless Tower", "Old Glast Heim"],
    });
    const splitId = getExportRunKey(currentSheet, "Endless Tower");

    const shares = await getPayoutDashboardPendingShares(
      "guild",
      "Alice",
      { [splitId]: entry("split", "ET 18/12") },
      { "signup-channel": currentSheet },
    );

    expect(shares[0]).toMatchObject({
      timestamp: currentSheet.timestamp! * 1_000,
      instanceEmojis: ["ET"],
    });
  });

  it("returns no shares when the guild has no payout worksheet", async () => {
    await expect(
      getPayoutDashboardPendingShares(
        "unknown-guild",
        "Alice",
        {},
        {},
      ),
    ).resolves.toEqual([]);
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
  });
});
