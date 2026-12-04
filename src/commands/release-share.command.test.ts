import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { MessageFlags } from "discord.js";
import type { PayoutDetails } from "../types/payout.js";

const releasePayoutShares =
  jest.fn<
    (
      guildId: string,
      tag: string,
      amount: number | "all",
    ) => Promise<{ details: PayoutDetails; released: number }>
  >();
const renderPayout = jest.fn<(...args: unknown[]) => Promise<void>>();
const hideCompletedPayoutColumns = jest
  .fn<(_client: unknown, _guildId: string) => Promise<void>>()
  .mockResolvedValue();
const logError = jest.fn();
jest.unstable_mockModule("../utils/logger.js", () => ({
  logger: { error: logError },
}));
jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS: { payoutToPingId: "contact" },
  PAYOUT_GUILD_IDS: ["guild"],
}));
jest.unstable_mockModule("../services/payout-sheet-export.service.js", () => ({
  releasePayoutShares,
  hideCompletedPayoutColumns,
}));
jest.unstable_mockModule("./payout.command.js", () => ({ renderPayout }));
const { releaseShareCommand } = await import("./release-share.command.js");
const user = { id: "member", tag: "alice" };
const interaction = () => ({
  user: { id: "contact", username: "invoker", globalName: "Pay*master" },
  guildId: "guild",
  client: {},
  options: {
    getUser: jest.fn().mockReturnValue(user),
    getString: jest.fn().mockReturnValue("all"),
  },
  reply: jest.fn(),
  deferReply: jest.fn(),
  editReply: jest.fn(),
});

describe("release share command", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    releasePayoutShares.mockResolvedValue({
      details: { pending: 1, shareReady: 2, distributed: 3, currency: "z" },
      released: 1000,
    });
    renderPayout.mockResolvedValue();
  });
  it("requires both slash options", () => {
    const options = releaseShareCommand.data.toJSON().options!;
    expect(options.map((option) => [option.name, option.required])).toEqual([
      ["user", true],
      ["amount", true],
    ]);
    expect(options[1]!.description).toBe(
      "Nonzero whole zeny amount, including negatives, or all",
    );
  });
  it("rejects unauthorized users before writing", async () => {
    const request = interaction();
    request.user.id = "other";
    await releaseShareCommand.execute(request as never);
    expect(request.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(releasePayoutShares).not.toHaveBeenCalled();
  });
  it("releases and displays the selected user's confirmed payout publicly", async () => {
    const request = interaction();
    request.options.getString.mockReturnValue("1,000");
    await releaseShareCommand.execute(request as never);
    expect(releasePayoutShares).toHaveBeenCalledWith("guild", "alice", 1000);
    expect(renderPayout).toHaveBeenCalledWith(
      request,
      false,
      user,
      "**Pay\\*master** has released shares for <@member> (`1,000 z`). Please double check.",
      expect.objectContaining({ distributed: 3 }),
    );
    expect(hideCompletedPayoutColumns).toHaveBeenCalledWith(
      request.client,
      "guild",
    );
  });
  it("reports the actual released total for all", async () => {
    const request = interaction();
    releasePayoutShares.mockResolvedValueOnce({
      details: {
        pending: 0,
        shareReady: 0,
        distributed: 123456789,
        currency: "z",
      },
      released: 123456789.99,
    });
    await releaseShareCommand.execute(request as never);
    expect(releasePayoutShares).toHaveBeenCalledWith("guild", "alice", "all");
    expect(renderPayout).toHaveBeenCalledWith(
      request,
      false,
      user,
      "**Pay\\*master** has released shares for <@member> (`123,456,789 z`). Please double check.",
      expect.anything(),
    );
  });
  it.each(["0", "-0", "1e3", "1,00", "2.5", "9007199254740992"])(
    "rejects invalid amount %s before writing",
    async (amount) => {
      const request = interaction();
      request.options.getString.mockReturnValue(amount);
      await releaseShareCommand.execute(request as never);
      expect(request.reply).toHaveBeenCalledWith(
        expect.objectContaining({ flags: MessageFlags.Ephemeral }),
      );
      expect(releasePayoutShares).not.toHaveBeenCalled();
    },
  );
  it("passes a negative amount to the payout balance validation", async () => {
    const request = interaction();
    request.options.getString.mockReturnValue("-1,000");
    await releaseShareCommand.execute(request as never);
    expect(releasePayoutShares).toHaveBeenCalledWith("guild", "alice", -1000);
  });
  it("normalizes all and rejects unsupported guilds", async () => {
    const request = interaction();
    request.options.getString.mockReturnValue(" All ");
    await releaseShareCommand.execute(request as never);
    expect(releasePayoutShares).toHaveBeenCalledWith("guild", "alice", "all");

    const unsupported = interaction();
    unsupported.guildId = "other-guild";
    await releaseShareCommand.execute(unsupported as never);
    expect(unsupported.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(releasePayoutShares).toHaveBeenCalledTimes(1);
  });
  it("reports a failed write without claiming success", async () => {
    const request = interaction();
    const error = new Error("Do not retry");
    releasePayoutShares.mockRejectedValueOnce(error);
    await releaseShareCommand.execute(request as never);
    expect(logError).toHaveBeenCalledWith("Could not release shares:", error);
    expect(request.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Do not retry"),
      }),
    );
    expect(renderPayout).not.toHaveBeenCalled();
    expect(hideCompletedPayoutColumns).not.toHaveBeenCalled();
  });
  it("logs payout display failures without claiming the release failed", async () => {
    const request = interaction();
    const error = new Error("display failed");
    renderPayout.mockRejectedValueOnce(error);
    await releaseShareCommand.execute(request as never);
    expect(logError).toHaveBeenCalledWith(
      "Could not display released payout:",
      error,
    );
    expect(request.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("has released shares for"),
      }),
    );
    expect(hideCompletedPayoutColumns).toHaveBeenCalledWith(
      request.client,
      "guild",
    );
  });
  it("does not change the release reply if the background completion check fails", async () => {
    const request = interaction();
    const error = new Error("completion failed");
    hideCompletedPayoutColumns.mockRejectedValueOnce(error);
    await releaseShareCommand.execute(request as never);
    await Promise.resolve();
    expect(renderPayout).toHaveBeenCalled();
    expect(request.editReply).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      "Could not check completed payout columns:",
      error,
    );
  });
});
