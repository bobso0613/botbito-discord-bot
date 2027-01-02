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

const readTipLedger =
  jest.fn<typeof import("./tip.service.js").readTipLedger>();
jest.unstable_mockModule("./tip.service.js", () => ({
  readTipLedger,
}));
const getBackfilledPayoutIdentity =
  jest.fn<
    typeof import("./payout-identity.service.js").getBackfilledPayoutIdentity
  >();
jest.unstable_mockModule("./payout-identity.service.js", () => ({
  getBackfilledPayoutIdentity,
}));
const getPayoutDetails =
  jest.fn<typeof import("./payout.service.js").getPayoutDetails>();
jest.unstable_mockModule("./payout.service.js", () => ({
  getPayoutDetails,
}));
const getPayoutStatsPair =
  jest.fn<typeof import("./stats.service.js").getPayoutStatsPair>();
const getPayoutStats =
  jest.fn<typeof import("./stats.service.js").getPayoutStats>();
jest.unstable_mockModule("./stats.service.js", () => ({
  getPayoutStatsPair,
  getPayoutStats,
}));
const getGuildSignupExports =
  jest.fn<typeof import("./signup-export.service.js").getGuildSignupExports>();
jest.unstable_mockModule("./signup-export.service.js", () => ({
  getGuildSignupExports,
}));

const { getExportRunKey } = await import("../utils/signup-export.js");
const {
  getPayoutDashboardDetails,
  getPayoutDashboardPendingShares,
  getPayoutDashboardStats,
  PayoutIdentityUnavailableError,
} = await import("./payout-dashboard.service.js");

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
  signupChannelId: "signup-channel",
  sheetsSync: {
    identifier,
    title,
    vendor: "Vendor",
    userIds: ["user"],
    members: [
      {
        userId: "user",
        displayName: "Alice",
        discordTag: "Alice",
      },
    ],
    mode: "create",
    status: "synced",
  },
  ...overrides,
});

beforeEach(() => {
  readPayoutSpreadsheet.mockResolvedValue({} as never);
  readPendingPayoutShareAmount.mockReturnValue(1_000);
  readTipLedger.mockResolvedValue([]);
  getBackfilledPayoutIdentity.mockResolvedValue({
    userId: "user",
    currentTag: "Alice",
    tags: ["alice"],
    available: true,
  });
  getGuildSignupExports.mockResolvedValue({});
});

describe("getPayoutDashboardPendingShares", () => {
  it("returns verified payout details through the current identity mapping", async () => {
    const exports: ExportHistory = {
      run: entry("run"),
    };
    getGuildSignupExports.mockResolvedValue(exports);
    readTipLedger.mockResolvedValue([]);
    getBackfilledPayoutIdentity.mockResolvedValue({
      userId: "user",
      currentTag: "new-name",
      tags: ["new-name", "old-name"],
      available: true,
    });
    getPayoutDetails.mockResolvedValue({
      pending: 1,
      shareReady: 2,
      distributed: 3,
      currency: "z",
    });

    await expect(
      getPayoutDashboardDetails("guild", "user"),
    ).resolves.toEqual({
      pending: 1,
      shareReady: 2,
      distributed: 3,
      currency: "z",
    });
    expect(getBackfilledPayoutIdentity).toHaveBeenCalledWith(
      "guild",
      "user",
      expect.arrayContaining([
        expect.objectContaining({ userId: "user", discordTag: "Alice" }),
      ]),
    );
    expect(getPayoutDetails).toHaveBeenCalledWith({
      guildId: "guild",
      discordTags: ["new-name", "old-name"],
    });
  });

  it("backfills tip-only recipients and fails closed for unmapped users", async () => {
    readTipLedger.mockResolvedValue([
      {
        id: "tip",
        guildId: "guild",
        fromUser: {
          id: "sender",
          discordTag: "Sender",
          username: "sender",
          globalName: null,
          displayName: "Sender",
        },
        toUser: {
          id: "recipient",
          discordTag: "Recipient",
          username: "recipient",
          globalName: null,
          displayName: "Recipient",
        },
        amount: 1,
        tipDate: "<t:1:R>",
        status: "confirmed",
      },
    ]);
    getBackfilledPayoutIdentity.mockResolvedValue({
      userId: "missing",
      currentTag: null,
      tags: [],
      available: false,
    });

    await expect(
      getPayoutDashboardDetails("guild", "missing"),
    ).rejects.toBeInstanceOf(PayoutIdentityUnavailableError);
    expect(getBackfilledPayoutIdentity).toHaveBeenCalledWith(
      "guild",
      "missing",
      expect.arrayContaining([
        { userId: "sender", discordTag: "Sender" },
        { userId: "recipient", discordTag: "Recipient" },
      ]),
    );
    expect(getPayoutDetails).not.toHaveBeenCalled();
  });

  it("calculates personal and guild stats from one verified-tag snapshot", async () => {
    getBackfilledPayoutIdentity.mockResolvedValue({
      userId: "user",
      currentTag: "new-name",
      tags: ["new-name", "old-name"],
      available: true,
    });
    getPayoutStatsPair.mockResolvedValue({
      personal: {
        amount: "overall",
        categories: [],
        overall: { amount: 1, joinedRuns: 1, totalRuns: 2 },
      },
      guild: {
        amount: "overall",
        categories: [],
        overall: { amount: 3, joinedRuns: 2, totalRuns: 2 },
      },
    });

    await expect(getPayoutDashboardStats("guild", "user")).resolves.toMatchObject(
      {
        personal: { overall: { amount: 1, joinedRuns: 1, totalRuns: 2 } },
        guild: { overall: { amount: 3, joinedRuns: 2, totalRuns: 2 } },
      },
    );
    expect(getPayoutStatsPair).toHaveBeenCalledWith({
      worksheet: "Payouts",
      amount: "overall",
      instanceTypes,
      discordTags: ["new-name", "old-name"],
    });
  });

  it("skips completed or removed history", async () => {
    const currentSheet = sheet();
    const validId = getExportRunKey(currentSheet, "Endless Tower");
    const exports: ExportHistory = {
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

    const shares = await getPayoutDashboardPendingShares(
      "guild",
      "user",
      exports,
      { "signup-channel": currentSheet },
    );

    expect(shares).toEqual({
      personalAvailable: true,
      pendingShares: [
      expect.objectContaining({
        id: validId,
        amount: 1_000,
        timestamp: currentSheet.timestamp! * 1_000,
        instanceEmojis: ["ET"],
      }),
      ],
    });
    expect(readPendingPayoutShareAmount).toHaveBeenCalledTimes(1);
  });

  it("skips a broken export without hiding valid pending shares", async () => {
    readPendingPayoutShareAmount.mockImplementation(
      (_spreadsheet, _worksheet, identifier) => {
        if (identifier === "broken") throw new Error("Malformed payout column");
        return 2_000;
      },
    );

    await expect(
      getPayoutDashboardPendingShares(
        "guild",
        "user",
        {
          broken: entry("broken"),
          valid: entry("valid"),
        },
        {},
      ),
    ).resolves.toEqual({
      personalAvailable: true,
      pendingShares: [expect.objectContaining({ id: "valid", amount: 2_000 })],
    });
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
      "user",
      { [staleId]: entry("old") },
      { "signup-channel": newSheet },
    );

    expect(shares.pendingShares[0]).toMatchObject({
      timestamp: null,
      instanceEmojis: ["ET"],
    });
  });

  it("uses a safe historical alias for an export pending behind a rename", async () => {
    getBackfilledPayoutIdentity.mockResolvedValue({
      userId: "user",
      currentTag: "new-name",
      tags: ["new-name", "alice"],
      available: true,
    });
    const renamed = entry("old");
    renamed.sheetsSync!.members = undefined;
    readPendingPayoutShareAmount.mockImplementation(
      (_spreadsheet, _worksheet, _identifier, discordTag) =>
        discordTag === "new-name" ? 250 : null,
    );

    const shares = await getPayoutDashboardPendingShares(
      "guild",
      "user",
      {
        old: renamed,
        later: {
          ...entry("later"),
          sheetsSync: {
            ...entry("later").sheetsSync!,
            members: [
              {
                userId: "user",
                displayName: "Alice",
                discordTag: "new-name",
              },
            ],
          },
        },
      },
      {},
    );

    expect(shares.pendingShares[0]?.amount).toBe(250);
    expect(readPendingPayoutShareAmount).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      "Payouts",
      "old",
      "new-name",
    );
  });

  it("uses an administrative mapping for a legacy export without members", async () => {
    getBackfilledPayoutIdentity.mockResolvedValue({
      userId: "user",
      currentTag: "admin-name",
      tags: ["admin-name"],
      available: true,
    });
    const legacy = entry("legacy");
    legacy.sheetsSync!.members = undefined;
    readPendingPayoutShareAmount.mockImplementation(
      (_spreadsheet, _worksheet, _identifier, discordTag) =>
        discordTag === "admin-name" ? 75 : null,
    );

    const result = await getPayoutDashboardPendingShares(
      "guild",
      "user",
      { legacy },
      {},
    );

    expect(result).toEqual({
      personalAvailable: true,
      pendingShares: [expect.objectContaining({ id: "legacy", amount: 75 })],
    });
  });

  it("returns unavailable pending shares for an unmapped user", async () => {
    getBackfilledPayoutIdentity.mockResolvedValue({
      userId: "missing",
      currentTag: null,
      tags: [],
      available: false,
    });

    await expect(
      getPayoutDashboardPendingShares(
        "guild",
        "missing",
        { old: entry("old") },
        {},
      ),
    ).resolves.toEqual({ personalAvailable: false, pendingShares: [] });
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
  });

  it("keeps guild stats when a personal identity is unavailable", async () => {
    getBackfilledPayoutIdentity.mockResolvedValue({
      userId: "missing",
      currentTag: null,
      tags: [],
      available: false,
    });
    getPayoutStats.mockResolvedValue({
      amount: "overall",
      categories: [],
      overall: { amount: 12, joinedRuns: 2, totalRuns: 3 },
    });

    await expect(
      getPayoutDashboardStats("guild", "missing"),
    ).resolves.toEqual({
      personal: null,
      guild: expect.objectContaining({
        overall: { amount: 12, joinedRuns: 2, totalRuns: 3 },
      }),
    });
    expect(getPayoutStats).toHaveBeenCalledWith({
      worksheet: "Payouts",
      amount: "overall",
      instanceTypes,
    });
  });

  it("propagates unexpected personal stats failures", async () => {
    getPayoutStatsPair.mockRejectedValue(new Error("Stats snapshot failed"));

    await expect(getPayoutDashboardStats("guild", "user")).rejects.toThrow(
      "Stats snapshot failed",
    );
    expect(getPayoutStats).not.toHaveBeenCalled();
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
      "user",
      exports,
      { "signup-channel": currentSheet },
    );

    expect(shares).toEqual({
      personalAvailable: true,
      pendingShares: [
      expect.objectContaining({
        id: combinedId,
        amount: 500,
        instanceEmojis: ["ET", "OGH"],
      }),
      ],
    });
  });

  it("uses only the matching instance metadata for a split export", async () => {
    const currentSheet = sheet({
      instanceType: ["Endless Tower", "Old Glast Heim"],
    });
    const splitId = getExportRunKey(currentSheet, "Endless Tower");

    const shares = await getPayoutDashboardPendingShares(
      "guild",
      "user",
      { [splitId]: entry("split", "ET 18/12") },
      { "signup-channel": currentSheet },
    );

    expect(shares.pendingShares[0]).toMatchObject({
      timestamp: currentSheet.timestamp! * 1_000,
      instanceEmojis: ["ET"],
    });
  });

  it("returns no shares when the guild has no payout worksheet", async () => {
    await expect(
      getPayoutDashboardPendingShares(
        "unknown-guild",
        "user",
        {},
        {},
      ),
    ).resolves.toEqual({ pendingShares: [], personalAvailable: true });
    expect(readPayoutSpreadsheet).not.toHaveBeenCalled();
  });
});
