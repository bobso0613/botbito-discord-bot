import { jest } from "@jest/globals";
import type { SheetRow } from "../types/google-sheets.js";

const readCombinedPayoutSheetRows = jest.fn<() => Promise<SheetRow[]>>();

jest.unstable_mockModule("./google-sheets.service.js", () => ({
  readCombinedPayoutSheetRows,
}));

const {
  getPayoutDetails,
  getPayoutSummary,
  getClaimablePayoutBalance,
  getVerifiedClaimablePayout,
} = await import("./payout.service.js");

const sheetRows = [
  ["Discord Tag", "guild-a", "", "", "", "guild-b"],
  ["", "Pending", "Share Ready", "Distributed", "", "Share Ready"],
  ["@alice", "100", "200", "300", "", "400"],
  ["@bob", "0", "500", "0", "", "0"],
];

describe("payout service", () => {
  beforeEach(() => {
    readCombinedPayoutSheetRows.mockResolvedValue(sheetRows);
  });

  it("returns one user's payout amounts from the calling guild's columns", async () => {
    await expect(
      getPayoutDetails({ guildId: "guild-a", discordTag: "alice" }),
    ).resolves.toEqual({
      pending: 100,
      shareReady: 200,
      distributed: 300,
      currency: "z",
    });
  });
  it("sums case-insensitive aliases once from one Combined read", async () => {
    readCombinedPayoutSheetRows.mockResolvedValueOnce([
      ...sheetRows,
      ["Alice", "25", "50", "75", "", "0"],
      ["@ALICE-OLD", "5", "10", "15", "", "0"],
    ]);

    await expect(
      getPayoutDetails({
        guildId: "guild-a",
        discordTags: ["@alice", "ALICE", "alice-old"],
      }),
    ).resolves.toEqual({
      pending: 105,
      shareReady: 210,
      distributed: 315,
      currency: "z",
    });
    expect(readCombinedPayoutSheetRows).toHaveBeenCalledTimes(1);
  });
  it("preserves first-row behavior for existing single-tag lookups", async () => {
    readCombinedPayoutSheetRows.mockResolvedValueOnce([
      ...sheetRows,
      ["@Alice", "999", "999", "999", "", "0"],
    ]);

    await expect(
      getPayoutDetails({ guildId: "guild-a", discordTag: "alice" }),
    ).resolves.toEqual({
      pending: 100,
      shareReady: 200,
      distributed: 300,
      currency: "z",
    });
  });
  it.each(["Loading...", "#ERROR!", "#REF!", "#VALUE!"])(
      "does not display %s as a zero payout or omit it from a summary",
      async (value) => {
        const rows = sheetRows.map((row) => [...row]);
        rows[2]![2] = value;
        readCombinedPayoutSheetRows.mockResolvedValue(rows);
        await expect(getPayoutDetails({ guildId: "guild-a", discordTag: "alice" }))
          .rejects.toThrow("unavailable");
        await expect(getPayoutSummary("guild-a")).rejects.toThrow("unavailable");
      },
  );
  it("distinguishes missing Combined data from a genuine zero claimable balance", async () => {
    await expect(
      getClaimablePayoutBalance({ guildId: "guild-a", discordTag: "missing" }),
    ).rejects.toThrow("missing");
    await expect(
      getClaimablePayoutBalance({ guildId: "missing", discordTag: "alice" }),
    ).rejects.toThrow("missing");
    await expect(
      getClaimablePayoutBalance({ guildId: "guild-b", discordTag: "bob" }),
    ).resolves.toBe(0);
    const rows = sheetRows.map((row) => [...row]);
    rows[2]![2] = "#REF!";
    readCombinedPayoutSheetRows.mockResolvedValueOnce(rows);
    await expect(
      getClaimablePayoutBalance({ guildId: "guild-a", discordTag: "alice" }),
    ).rejects.toThrow("evaluated");
  });
  it("does not read another guild's Share Ready header", async () => {
    const rows = sheetRows.map((row) => [...row]);
    rows[1]![2] = "";
    readCombinedPayoutSheetRows.mockResolvedValueOnce(rows);
    await expect(
      getClaimablePayoutBalance({ guildId: "guild-a", discordTag: "alice" }),
    ).rejects.toThrow("missing");
  });
  it("polls stale Combined balances until they converge", async () => {
    jest.useFakeTimers();
    try {
      const after = sheetRows.map((row) => [...row]);
      after[2]![2] = "300";
      readCombinedPayoutSheetRows
        .mockResolvedValueOnce(sheetRows)
        .mockResolvedValueOnce(after);
      const operation = getVerifiedClaimablePayout(
        { guildId: "guild-a", discordTag: "alice" },
        300,
      );
      await jest.runAllTimersAsync();
      await expect(operation).resolves.toBe(300);
    } finally {
      jest.useRealTimers();
    }
  });
  it.each(["alice", "missing"])(
    "returns Unavailable when %s never converges",
    async (discordTag) => {
      jest.useFakeTimers();
      try {
        const operation = getVerifiedClaimablePayout(
          { guildId: "guild-a", discordTag },
          300,
        );
        await jest.runAllTimersAsync();
        await expect(operation).resolves.toBeNull();
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("returns zero balances when the guild or player is not in the sheet", async () => {
    await expect(
      getPayoutDetails({ guildId: "missing", discordTag: "missing" }),
    ).resolves.toEqual({
      pending: 0,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
  });

  it("returns empty results when the Combined sheet has no rows", async () => {
    readCombinedPayoutSheetRows
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await expect(
      getPayoutDetails({ guildId: "guild-a", discordTag: "alice" }),
    ).resolves.toEqual({
      pending: 0,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
    await expect(getPayoutSummary("guild-a")).resolves.toEqual({
      amount: "shareReady",
      payouts: [],
      total: 0,
      currency: "z",
    });
  });

  it("returns non-zero Share Ready payouts and their total for a guild", async () => {
    await expect(getPayoutSummary("guild-a")).resolves.toEqual({
      amount: "shareReady",
      payouts: [
        { displayName: "@bob", discordTag: "@bob", amount: 500 },
        { displayName: "@alice", discordTag: "@alice", amount: 200 },
      ],
      total: 700,
      currency: "z",
    });
  });

  it("skips untagged rows before parsing unavailable summary amounts", async () => {
    readCombinedPayoutSheetRows.mockResolvedValueOnce([
      ...sheetRows,
      ["", "0", "#REF!"],
      ["   ", "0", "Loading..."],
      [],
    ]);

    await expect(getPayoutSummary("guild-a")).resolves.toEqual({
      amount: "shareReady",
      payouts: [
        { displayName: "@bob", discordTag: "@bob", amount: 500 },
        { displayName: "@alice", discordTag: "@alice", amount: 200 },
      ],
      total: 700,
      currency: "z",
    });
  });

  it.each([
    ["pending", 100, 0, 100],
    ["distributed", 300, 0, 300],
  ] as const)(
    "selects the %s column",
    async (amount, aliceAmount, bobAmount, total) => {
      await expect(getPayoutSummary("guild-a", amount)).resolves.toEqual({
        amount,
        payouts: [
          { displayName: "@alice", discordTag: "@alice", amount: aliceAmount },
          ...(bobAmount
            ? [{ displayName: "@bob", discordTag: "@bob", amount: bobAmount }]
            : []),
        ],
        total,
        currency: "z",
      });
    },
  );

  it("sorts payouts by name in ascending order when requested", async () => {
    await expect(
      getPayoutSummary("guild-a", "shareReady", "name", "asc"),
    ).resolves.toEqual(
      expect.objectContaining({
        payouts: [
          { displayName: "@alice", discordTag: "@alice", amount: 200 },
          { displayName: "@bob", discordTag: "@bob", amount: 500 },
        ],
      }),
    );
  });

  it("ignores non-numeric payout values", async () => {
    readCombinedPayoutSheetRows.mockResolvedValueOnce([
      ...sheetRows,
      ["@invalid", "-", "-", "-"],
    ]);

    await expect(getPayoutSummary("guild-a", "pending")).resolves.toMatchObject(
      {
        payouts: [{ displayName: "@alice", discordTag: "@alice", amount: 100 }],
        total: 100,
      },
    );
  });

  it("treats a missing payout cell as zero", async () => {
    const rows = sheetRows.map((row) => [...row]);
    delete rows[2]![1];
    readCombinedPayoutSheetRows.mockResolvedValueOnce(rows);

    await expect(
      getPayoutDetails({ guildId: "guild-a", discordTag: "alice" }),
    ).resolves.toMatchObject({ pending: 0, shareReady: 200, distributed: 300 });
  });
});
