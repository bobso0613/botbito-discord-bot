import type { Client } from "discord.js";
import {
  DISCORD_SETTINGS,
  PAYOUT_GUILD_IDS,
} from "../config/discord-settings.js";
import { executePayoutReleaseOperation } from "./payout-operations.service.js";
import type { BotOperationRequest } from "./types.js";

const payoutOperation = (
  amount: unknown,
): BotOperationRequest => ({
  operationId: "release-operation-1",
  type: "payout-release",
  guildId: PAYOUT_GUILD_IDS[0] ?? "configured-payout-guild",
  channelId: "channel-1",
  actor: {
    userId: DISCORD_SETTINGS.payoutToPingId,
    username: "payout-contact",
    displayName: "Payout Contact",
    avatarUrl: null,
    owner: false,
    permissions: "0",
  },
  payload: { userId: "member-1", amount },
});

describe("payout release operations", () => {
  const client = {} as Client;

  it("rejects releases outside configured payout guilds", async () => {
    const operation = payoutOperation(1);
    operation.guildId = `${operation.guildId}-other`;
    await expect(
      executePayoutReleaseOperation(client, operation),
    ).rejects.toThrow("Payout operations are not enabled for this guild.");
  });

  it("rejects callers other than the configured payout contact", async () => {
    const operation = payoutOperation(1);
    operation.actor.userId = `${operation.actor.userId}-other`;
    await expect(
      executePayoutReleaseOperation(client, operation),
    ).rejects.toThrow("Only the configured payout contact can release shares.");
  });

  it.each([0, -1, -100, 1.5, Number.NaN])(
    "rejects invalid release amount %p before Discord mutations",
    async (amount) => {
      await expect(
        executePayoutReleaseOperation(client, payoutOperation(amount)),
      ).rejects.toThrow("Amount must be a positive whole number or 'all'.");
    },
  );
});
