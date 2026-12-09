import { describe, expect, it, jest } from "@jest/globals";
import { MessageFlags } from "discord.js";
import type { PayoutDetails, PayoutLookup } from "../types/payout.js";
import { PayoutFinalizationAmountsNotReadyError } from "../utils/payout-sheet-export.js";

const getPayoutDetails =
  jest.fn<(lookup: PayoutLookup) => Promise<PayoutDetails>>();
const getCurrentlyVendingThreads =
  jest.fn<
    typeof import("../services/signup-export.service.js").getCurrentlyVendingThreads
  >();
const buildPayoutEmbed = jest.fn().mockReturnValue([{ kind: "payout" }]);
const buildPayoutEmbedNotJoined = jest
  .fn()
  .mockReturnValue({ kind: "missing" });

jest.unstable_mockModule("../services/payout.service.js", () => ({
  getPayoutDetails,
}));
jest.unstable_mockModule("../services/signup-export.service.js", () => ({
  getCurrentlyVendingThreads,
}));
jest.unstable_mockModule("../templates/payout.template.js", () => ({
  buildPayoutEmbeds: buildPayoutEmbed,
  buildPayoutEmbedNotJoined,
}));
jest.unstable_mockModule("../utils/interaction-context.js", () => ({
  getInteractionContext: () => ({ discordTag: "alice", userId: "11111" }),
}));

const { payoutCommand } = await import("./payout.command.js");
const guildId = "499171225046876170";
const createInteraction = (guildIdValue: string | null = guildId) => ({
  guildId: guildIdValue,
  client: { channels: {} },
  reply: jest.fn(),
  deferReply: jest.fn(),
  editReply: jest.fn(),
  followUp: jest.fn(),
  guild: { members: { fetch: jest.fn().mockResolvedValue(undefined) } },
  options: {
    getBoolean: jest.fn().mockReturnValue(false),
    getUser: jest.fn().mockReturnValue(null),
  },
});

describe("payout command", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    buildPayoutEmbed.mockReturnValue([{ kind: "payout" }]);
    getCurrentlyVendingThreads.mockResolvedValue([]);
    getPayoutDetails.mockResolvedValue({
      pending: 1,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
  });

  it("rejects guilds without configured payout data", async () => {
    const interaction = createInteraction("unsupported-guild");
    await payoutCommand.execute(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
  });

  it("loads and renders the invoking member's payout", async () => {
    const interaction = createInteraction();
    await payoutCommand.execute(interaction as never);
    expect(getPayoutDetails).toHaveBeenCalledWith({
      guildId,
      discordTag: "alice",
    });
    expect(getCurrentlyVendingThreads).toHaveBeenCalledWith(
      expect.objectContaining(interaction.client),
      guildId,
      "11111",
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      embeds: [{ kind: "payout" }],
    });
  });

  it.each([false, true])(
    "reports unavailable totals without changing private=%s",
    async (privately) => {
      getPayoutDetails.mockRejectedValueOnce(
        new PayoutFinalizationAmountsNotReadyError("Loading... @everyone"),
      );
      const interaction = createInteraction();
      interaction.options.getBoolean.mockReturnValue(privately);

      await payoutCommand.execute(interaction as never);

      expect(interaction.deferReply).toHaveBeenCalledWith(
        privately ? { flags: MessageFlags.Ephemeral } : {},
      );
      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: "Payout totals are unavailable right now. Please try again shortly.",
        allowedMentions: { parse: [] },
      });
      expect(getCurrentlyVendingThreads).not.toHaveBeenCalled();
      expect(buildPayoutEmbed).not.toHaveBeenCalled();
      expect(interaction.reply).not.toHaveBeenCalled();
      expect(interaction.followUp).not.toHaveBeenCalled();
    },
  );

  it("propagates unrelated failures to the command error handler", async () => {
    const error = new Error("Sheets request failed");
    getPayoutDetails.mockRejectedValueOnce(error);
    const interaction = createInteraction();

    await expect(payoutCommand.execute(interaction as never)).rejects.toBe(error);

    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it("shows a selected user's payout publicly even when sendprivately is true", async () => {
    buildPayoutEmbed.mockReturnValue([
      { kind: "payout" },
      { kind: "continued" },
    ]);
    const selectedUser = {
      id: "22222",
      username: "bob",
      globalName: "Bobby",
      tag: "bob#0001",
      displayAvatarURL: jest.fn().mockReturnValue("avatar-url"),
    };
    const interaction = createInteraction();
    interaction.options.getBoolean.mockReturnValue(true);
    interaction.options.getUser.mockReturnValue(selectedUser as never);
    interaction.guild.members.fetch.mockResolvedValue({
      displayName: "Bob Member",
    } as never);

    await payoutCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({});
    expect(getPayoutDetails).toHaveBeenCalledWith({
      guildId,
      discordTag: "bob#0001",
    });
    expect(getCurrentlyVendingThreads).toHaveBeenCalledWith(
      expect.objectContaining(interaction.client),
      guildId,
      "22222",
    );
    expect(buildPayoutEmbed).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: "22222",
        displayName: "Bob Member",
        userAvatarUrl: "avatar-url",
      }),
      [],
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      embeds: [{ kind: "continued" }],
    });
  });

  it("shows vending threads even when all sheet balances are zero", async () => {
    getPayoutDetails.mockResolvedValue({
      pending: 0,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
    getCurrentlyVendingThreads.mockResolvedValue(["<#thread>"]);
    const interaction = createInteraction();
    await payoutCommand.execute(interaction as never);
    expect(buildPayoutEmbed).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "11111" }),
      ["<#thread>"],
    );
    expect(buildPayoutEmbedNotJoined).not.toHaveBeenCalled();
  });

  it("keeps the not-joined response when balances and vending threads are empty", async () => {
    getPayoutDetails.mockResolvedValue({
      pending: 0,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
    await payoutCommand.execute(createInteraction() as never);
    expect(buildPayoutEmbedNotJoined).toHaveBeenCalled();
  });

  it.each([false, true])(
    "sends overflow in separate messages with private=%s",
    async (privately) => {
      buildPayoutEmbed.mockReturnValue([
        { kind: "payout" },
        { kind: "continued" },
      ]);
      const interaction = createInteraction();
      interaction.options.getBoolean.mockReturnValue(privately);
      await payoutCommand.execute(interaction as never);
      expect(interaction.editReply).toHaveBeenCalledWith({
        embeds: [{ kind: "payout" }],
      });
      expect(interaction.followUp).toHaveBeenCalledWith({
        embeds: [{ kind: "continued" }],
        ...(privately ? { flags: MessageFlags.Ephemeral } : {}),
      });
    },
  );
});
