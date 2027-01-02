import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import type { TipRecord, TipUser } from "../types/tip.js";
import { formatTipTimestamp } from "../utils/tip.js";

let ledger: string | undefined;
let temporary: string;
const readFile = jest.fn(async () => {
  if (ledger === undefined)
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  return ledger;
});
const writeFile = jest.fn(async (_path: string, content: string) => {
  temporary = content;
});
const rename = jest.fn(async () => {
  ledger = temporary;
});
jest.unstable_mockModule("node:fs/promises", () => ({
  readFile,
  writeFile,
  rename,
  mkdir: jest.fn(async () => undefined),
}));
let outcome: "confirmed" | "rejected" | "uncertain";
const transferPayoutTip = jest.fn(
  async (
    _guild: string,
    _from: string,
    _to: string,
    _amount: number,
    _id: string,
    persist: (
      status: "pending" | "confirmed" | "rejected" | "uncertain",
    ) => Promise<void>,
    _recipient?: { userId: string; displayName: string; discordTag: string },
  ) => {
    await persist("pending");
    await persist(outcome);
    return { fromUser: 500, toUser: 600 };
  },
);
jest.unstable_mockModule("./payout-sheet-export.service.js", () => ({
  transferPayoutTip,
  getTipClaimableBalance: jest.fn(),
}));
const updatePayoutIdentities =
  jest.fn<typeof import("./payout-identity.service.js").updatePayoutIdentities>();
jest.unstable_mockModule("./payout-identity.service.js", () => ({
  updatePayoutIdentities,
}));
const { giveTip, readTipLedger, selectTips } = await import("./tip.service.js");
const user = (id: string): TipUser => ({
  id,
  discordTag: id,
  username: id,
  globalName: null,
  displayName: id,
});
const record = (
  id: string,
  days: number,
  overrides: Partial<TipRecord> = {},
): TipRecord => ({
  id,
  guildId: "123",
  fromUser: user("1"),
  toUser: user("2"),
  amount: 100,
  tipDate: new Date(Date.UTC(2026, 11, 5) - days * 86_400_000).toISOString(),
  status: "confirmed",
  ...overrides,
});
beforeEach(() => {
  jest.clearAllMocks();
  ledger = undefined;
  outcome = "confirmed";
});
describe("tip ledger", () => {
  test("stores raw amounts, identity snapshots and UTC dates with two atomic saves", async () => {
    await giveTip("123", "tip1", user("1"), user("2"), 100);
    expect(transferPayoutTip.mock.calls[0]![6]).toEqual({
      userId: "2",
      displayName: "2",
      discordTag: "2",
    });
    expect(updatePayoutIdentities).toHaveBeenCalledWith("123", [
      { userId: "1", discordTag: "1" },
      { userId: "2", discordTag: "2" },
    ]);
    expect(await readTipLedger("123")).toEqual([
      expect.objectContaining({
        id: "tip1",
        amount: 100,
        status: "confirmed",
        fromUser: user("1"),
        toUser: user("2"),
        tipDate: expect.stringMatching(/^<t:\d+:R>$/),
      }),
    ]);
    expect(rename).toHaveBeenCalledTimes(2);
    expect(writeFile.mock.calls[0]![0]).toContain("tip-ledgers");
  });
  test("blocks duplicate interactions and uncertain prior transfers", async () => {
    await giveTip("123", "tip1", user("1"), user("2"), 100);
    await expect(
      giveTip("123", "tip1", user("1"), user("2"), 100),
    ).rejects.toThrow("already");
    outcome = "uncertain";
    await giveTip("123", "tip2", user("1"), user("2"), 100);
    await expect(
      giveTip("123", "tip3", user("1"), user("2"), 100),
    ).rejects.toThrow("unconfirmed");
  });
  test("does not allow a transfer to proceed when the pending ledger cannot be saved", async () => {
    writeFile.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      giveTip("123", "tip1", user("1"), user("2"), 100),
    ).rejects.toThrow("disk full");
    expect(rename).not.toHaveBeenCalled();
  });
  test("continues a tip when the best-effort identity update fails", async () => {
    updatePayoutIdentities.mockRejectedValueOnce(new Error("identity disk"));

    await expect(
      giveTip("123", "tip1", user("1"), user("2"), 100),
    ).resolves.toEqual({ fromUser: 500, toUser: 600 });
    expect((await readTipLedger("123"))[0]!.status).toBe("confirmed");
    expect(updatePayoutIdentities).toHaveBeenCalledTimes(1);
  });
  test("keeps rejected attempts out of history without blocking new tips", async () => {
    outcome = "rejected";
    await giveTip("123", "tip1", user("1"), user("2"), 100);
    expect(selectTips(await readTipLedger("123"), "1", "all")).toEqual([]);
    outcome = "confirmed";
    await giveTip("123", "tip2", user("1"), user("2"), 100);
    expect((await readTipLedger("123"))[1]!.status).toBe("confirmed");
  });
  test("fails closed on malformed or foreign-guild ledgers", async () => {
    ledger = "{}";
    await expect(readTipLedger("123")).rejects.toThrow("invalid");
    ledger = JSON.stringify([record("tip1", 1, { guildId: "456" })]);
    await expect(readTipLedger("123")).rejects.toThrow("invalid");
  });
  test("filters both sent and received tips, defaults to 30 days and sorts dates", () => {
    const records = [
      record("old", 31),
      record("boundary", 30),
      record("recent", 1),
      record("received", 2, { fromUser: user("2"), toUser: user("1") }),
      record("other", 1, { fromUser: user("3"), toUser: user("4") }),
      record("pending", 1, { status: "pending" }),
    ];
    const now = Date.UTC(2026, 11, 5);
    expect(
      selectTips(records, "1", undefined, undefined, now).map(
        (entry) => entry.id,
      ),
    ).toEqual(["recent", "received", "boundary"]);
    expect(selectTips(records, "1", "all", "asc", now)[0]!.id).toBe("old");
    expect(
      selectTips(records, "1", "7", "asc", now).map((entry) => entry.id),
    ).toEqual(["received", "recent"]);
  });
  test("reads and filters Discord timestamps alongside legacy UTC dates", async () => {
    const now = Date.UTC(2026, 11, 5);
    const recent = record("recent", 1);
    recent.tipDate = formatTipTimestamp(recent.tipDate);
    const records = [record("old", 31), recent, record("legacy", 2)];
    ledger = JSON.stringify(records);
    expect(await readTipLedger("123")).toEqual(records);
    expect(
      selectTips(records, "1", "30", "asc", now).map((entry) => entry.id),
    ).toEqual(["legacy", "recent"]);
  });
});
