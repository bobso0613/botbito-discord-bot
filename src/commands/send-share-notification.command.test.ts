import { describe, expect, it, jest } from "@jest/globals";
import { ApplicationIntegrationType, InteractionContextType } from "discord.js";

const sendShareNotification = jest
  .fn<() => Promise<void>>()
  .mockResolvedValue(undefined);
jest.unstable_mockModule("../services/share-status.service.js", () => ({
  sendShareNotification,
}));
jest.unstable_mockModule("../config/discord-settings.js", () => ({
  PAYOUT_GUILD_IDS: ["guild"],
}));

const { sendShareNotificationCommand } =
  await import("./send-share-notification.command.js");

describe("/sendsharenotification", () => {
  it("registers in payout guilds with required verification", () => {
    expect(sendShareNotificationCommand.guildIds).toEqual(["guild"]);
    expect(sendShareNotificationCommand.data.toJSON()).toMatchObject({
      name: "sendsharenotification",
      integration_types: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild],
      options: [{ name: "verified", required: true }],
    });
  });

  it("requires verification before invoking recovery", async () => {
    sendShareNotification.mockClear();
    const interaction = {
      deferReply: jest.fn(async () => undefined),
      editReply: jest.fn(async () => undefined),
      options: { getBoolean: jest.fn(() => false) },
    };
    await sendShareNotificationCommand.execute(interaction as never);
    expect(interaction.deferReply).toHaveBeenCalledWith();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("set verified to True"),
      }),
    );
    expect(sendShareNotification).not.toHaveBeenCalled();
  });

  it("dispatches confirmed recovery", async () => {
    sendShareNotification.mockClear();
    const interaction = {
      deferReply: jest.fn(async () => undefined),
      editReply: jest.fn(async () => undefined),
      options: { getBoolean: jest.fn(() => true) },
    };
    await sendShareNotificationCommand.execute(interaction as never);
    expect(interaction.deferReply).toHaveBeenCalledWith();
    expect(sendShareNotification).toHaveBeenCalledWith(interaction);
  });

  it("suppresses mentions when recovery rejects with a non-Error value", async () => {
    sendShareNotification.mockRejectedValueOnce("service unavailable");
    const interaction = {
      deferReply: jest.fn(async () => undefined),
      editReply: jest.fn(async () => undefined),
      options: { getBoolean: jest.fn(() => true) },
    };

    await sendShareNotificationCommand.execute(interaction as never);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "Could not send share notifications: service unavailable",
      allowedMentions: { parse: [] },
    });
  });
});
