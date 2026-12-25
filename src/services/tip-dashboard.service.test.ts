import { expect, jest, test } from "@jest/globals";
import type { TipRecord, TipUser } from "../types/tip.js";

const records: TipRecord[] = [];
const readTipLedger = jest.fn(async () => records);
const selectTips = jest.fn(() => records);
jest.unstable_mockModule("./tip.service.js", () => ({
  readTipLedger,
  selectTips,
}));

const { getDashboardTips } = await import("./tip-dashboard.service.js");

const user = (id: string, displayName: string): TipUser => ({
  id,
  displayName,
  discordTag: `${displayName}#0001`,
  username: displayName.toLowerCase(),
  globalName: null,
});

test("maps the exact default tip-show selection to dashboard tips", async () => {
  const milliseconds = Date.parse("2026-12-24T12:34:56.000Z");
  records.push({
    id: "tip-1",
    guildId: "guild-1",
    fromUser: user("user-1", "Alice"),
    toUser: user("user-2", "Bob"),
    amount: 123.9,
    tipDate: `<t:${Math.floor(milliseconds / 1000)}:R>`,
    status: "confirmed",
  });
  records.push({
    id: "tip-2",
    guildId: "guild-1",
    fromUser: user("user-2", "Bob"),
    toUser: user("user-1", "Alice"),
    amount: 456,
    tipDate: `<t:${Math.floor(milliseconds / 1000)}:R>`,
    status: "confirmed",
  });

  await expect(getDashboardTips("guild-1", "user-1")).resolves.toEqual({
    tips: [
      {
        id: "tip-1",
        from: {
          id: "user-1",
          displayName: "Alice",
          discordTag: "Alice#0001",
        },
        to: {
          id: "user-2",
          displayName: "Bob",
          discordTag: "Bob#0001",
        },
        amount: -123,
        timestamp: Math.floor(milliseconds / 1000) * 1000,
      },
      {
        id: "tip-2",
        from: {
          id: "user-2",
          displayName: "Bob",
          discordTag: "Bob#0001",
        },
        to: {
          id: "user-1",
          displayName: "Alice",
          discordTag: "Alice#0001",
        },
        amount: 456,
        timestamp: Math.floor(milliseconds / 1000) * 1000,
      },
    ],
  });
  expect(readTipLedger).toHaveBeenCalledWith("guild-1");
  expect(selectTips).toHaveBeenCalledTimes(1);
  expect(selectTips).toHaveBeenCalledWith(records, "user-1");
});
