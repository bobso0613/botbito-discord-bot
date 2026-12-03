import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";
import { MessageFlags } from "discord.js";
import type { SignupExportHistoryEntry } from "../types/signup-export.js";

const key = JSON.stringify(["run", "2026-12-03"]);
const identifier = `-# Export ID: botbito-export:v1:${createHash("sha256")
  .update(JSON.stringify(["guild", key]))
  .digest("hex")}`;
const organizer = jest.fn<() => Promise<string | null>>();
const removeColumn = jest.fn<() => Promise<void>>();
const save = jest.fn<() => Promise<void>>();
const sheets = jest.fn<() => Promise<Record<string, never>>>();
const warn = jest.fn();
let entry: SignupExportHistoryEntry;
let history: Record<string, SignupExportHistoryEntry>;

class NoWriteError extends Error {}
jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS: {
    payoutWorksheets: { guild: "Payout" },
    payoutToPingId: "contact",
  },
  PAYOUT_GUILD_IDS: ["guild"],
}));
jest.unstable_mockModule("../utils/logger.js", () => ({ logger: { warn } }));
jest.unstable_mockModule("./payout-thread.command.js", () => ({
  getSharePost: async (
    _guild: unknown,
    _guildObject: unknown,
    channel: unknown,
  ) => ({
    thread: channel,
    starter: { content: `Roster\n${identifier}` },
  }),
  canEditShare: (
    organizerId: string | null,
    userId: string,
    manager: boolean,
  ) => manager || organizerId === userId,
}));
jest.unstable_mockModule("../services/signup-export.service.js", () => ({
  getSignupExportOrganizerId: organizer,
  withSignupExportHistory: async (
    _guild: string,
    _thread: string,
    action: (
      item: SignupExportHistoryEntry,
      persist: typeof save,
      all: typeof history,
    ) => Promise<unknown>,
  ) => action(entry, save, history),
}));
jest.unstable_mockModule("../services/signup-sheet.service.js", () => ({
  getGuildSignupSheets: sheets,
}));
jest.unstable_mockModule("../services/payout-sheet-export.service.js", () => ({
  PayoutSheetNoWriteAttemptError: NoWriteError,
  queuePayoutSheetOperation: async (action: () => Promise<unknown>) => action(),
  removePayoutExportColumn: removeColumn,
}));

const { removeExportCommand } = await import("./remove-export.command.js");

const harness = (choice = "remove-export-yes") => {
  const invokerSend = jest.fn<() => Promise<void>>().mockResolvedValue();
  const contactSend = jest.fn<() => Promise<void>>().mockResolvedValue();
  const channelSend = jest.fn<() => Promise<void>>().mockResolvedValue();
  const removeThread = jest.fn<() => Promise<void>>().mockResolvedValue();
  const deferUpdate = jest.fn<() => Promise<void>>().mockResolvedValue();
  const prompt = {
    awaitMessageComponent: jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ customId: choice, deferUpdate }),
  };
  const editReply = jest.fn<() => Promise<unknown>>().mockResolvedValue(prompt);
  const interaction = {
    guildId: "guild",
    guild: {
      name: "Server",
      channels: {
        fetch: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ isTextBased: () => true, send: channelSend }),
      },
    },
    channel: { id: "thread", name: "Test run", delete: removeThread },
    client: {
      user: { id: "bot" },
      users: {
        fetch: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ send: contactSend }),
      },
    },
    user: { id: "invoker", send: invokerSend },
    memberPermissions: { has: jest.fn(() => true) },
    deferReply: jest.fn<() => Promise<void>>().mockResolvedValue(),
    editReply,
  };
  return {
    interaction,
    prompt,
    editReply,
    removeThread,
    invokerSend,
    contactSend,
    channelSend,
  };
};

describe("/removeexport", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    organizer.mockResolvedValue("invoker");
    removeColumn.mockResolvedValue();
    save.mockResolvedValue();
    sheets.mockResolvedValue({});
    entry = { threadId: "thread", signupChannelId: "signup" };
    history = { [key]: entry };
  });

  it("confirms privately, removes the marked column and thread, and notifies all recipients", async () => {
    const test = harness();
    await removeExportCommand.execute(test.interaction as never);
    expect(test.interaction.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
    expect(test.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("final and irrevocable"),
      }),
    );
    expect(removeColumn).toHaveBeenCalledWith("Payout", identifier);
    expect(test.removeThread).toHaveBeenCalled();
    expect(test.editReply).toHaveBeenLastCalledWith({
      content:
        "Removed the Export ID column for **Test run**. The payout thread will now be deleted.",
      components: [],
      allowedMentions: { parse: [] },
    });
    expect(test.editReply.mock.invocationCallOrder.at(-1)).toBeLessThan(
      test.removeThread.mock.invocationCallOrder[0]!,
    );
    expect(test.removeThread.mock.invocationCallOrder[0]).toBeLessThan(
      test.invokerSend.mock.invocationCallOrder[0]!,
    );
    expect(history[key]).toBeUndefined();
    for (const send of [test.invokerSend, test.contactSend, test.channelSend]) {
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Test run"),
        }),
      );
    }
  });

  it("does nothing when declined or confirmation expires", async () => {
    const declined = harness("remove-export-no");
    await removeExportCommand.execute(declined.interaction as never);
    const expired = harness();
    expired.prompt.awaitMessageComponent.mockRejectedValueOnce(
      new Error("expired"),
    );
    await removeExportCommand.execute(expired.interaction as never);
    expect(removeColumn).not.toHaveBeenCalled();
    expect(declined.removeThread).not.toHaveBeenCalled();
    expect(expired.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining("expired") }),
    );
  });

  it("rejects unauthorized users before showing confirmation", async () => {
    const test = harness();
    organizer.mockResolvedValue("other");
    test.interaction.memberPermissions.has.mockReturnValue(false);
    await removeExportCommand.execute(test.interaction as never);
    expect(test.prompt.awaitMessageComponent).not.toHaveBeenCalled();
    expect(removeColumn).not.toHaveBeenCalled();
  });

  it("keeps the thread and blocks retry after an uncertain Sheets write", async () => {
    const test = harness();
    removeColumn.mockRejectedValueOnce(new Error("timeout"));
    await removeExportCommand.execute(test.interaction as never);
    expect(entry.removal?.sheets).toBe("manual");
    expect(test.removeThread).not.toHaveBeenCalled();
    await removeExportCommand.execute(harness().interaction as never);
    expect(removeColumn).toHaveBeenCalledTimes(1);
  });

  it.each(["manual", "in-progress"] as const)(
    "refuses removal when the Sheets outcome is %s",
    async (status) => {
      entry.removal = { sheets: status };
      const test = harness();
      await removeExportCommand.execute(test.interaction as never);
      expect(removeColumn).not.toHaveBeenCalled();
      expect(test.removeThread).not.toHaveBeenCalled();
      expect(test.editReply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("uncertain Sheets outcome"),
        }),
      );
    },
  );

  it("allows retry after preflight failure or a failed thread deletion", async () => {
    const first = harness();
    removeColumn.mockRejectedValueOnce(new NoWriteError("preflight"));
    await removeExportCommand.execute(first.interaction as never);
    expect(entry.removal).toBeUndefined();
    const second = harness();
    second.removeThread.mockRejectedValueOnce(new Error("missing permission"));
    await removeExportCommand.execute(second.interaction as never);
    expect(entry.removal?.sheets).toBe("confirmed");
    expect(history[key]).toBe(entry);
    expect(second.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("missing permission"),
      }),
    );
    const third = harness();
    await removeExportCommand.execute(third.interaction as never);
    expect(removeColumn).toHaveBeenCalledTimes(2);
    expect(third.removeThread).toHaveBeenCalled();
  });

  it("refuses an identifier that does not match saved history", async () => {
    history = { different: entry };
    const test = harness();
    await removeExportCommand.execute(test.interaction as never);
    expect(removeColumn).not.toHaveBeenCalled();
    expect(test.removeThread).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "blocks removal when share finalization exists (completed: %s)",
    async (completed) => {
      entry.shareFinalization = {
        status: "ready",
        sheets: "confirmed",
        completed,
      };
      const test = harness();
      await removeExportCommand.execute(test.interaction as never);
      expect(removeColumn).not.toHaveBeenCalled();
      expect(test.removeThread).not.toHaveBeenCalled();
    },
  );

  it("warns before deleting the thread if history cleanup fails", async () => {
    save
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("disk"));
    const test = harness();
    await removeExportCommand.execute(test.interaction as never);
    expect(test.removeThread).toHaveBeenCalled();
    expect(test.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("history cleanup failed"),
        allowedMentions: { parse: [] },
      }),
    );
    expect(test.editReply.mock.invocationCallOrder.at(-1)).toBeLessThan(
      test.removeThread.mock.invocationCallOrder[0]!,
    );
    expect(test.contactSend).toHaveBeenCalled();
    expect(test.channelSend).toHaveBeenCalled();
    expect(test.invokerSend).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("history cleanup failed"),
      }),
    );
  });

  it("restores history and keeps the thread if the final reply fails", async () => {
    const test = harness();
    test.editReply
      .mockResolvedValueOnce(test.prompt)
      .mockResolvedValueOnce(test.prompt)
      .mockRejectedValueOnce(new Error("reply failed"));
    await removeExportCommand.execute(test.interaction as never);
    expect(test.removeThread).not.toHaveBeenCalled();
    expect(history[key]).toBe(entry);
    expect(save).toHaveBeenCalledTimes(4);
    expect(test.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("reply failed"),
      }),
    );
  });

  it("reports a failed history restoration after thread deletion fails", async () => {
    save
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("disk"));
    const test = harness();
    test.removeThread.mockRejectedValueOnce(new Error("missing permission"));
    await removeExportCommand.execute(test.interaction as never);
    expect(test.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          "export history could not be restored",
        ),
        allowedMentions: { parse: [] },
      }),
    );
    expect(test.invokerSend).not.toHaveBeenCalled();
  });

  it("escapes the thread name and suppresses mentions in the confirmation", async () => {
    const test = harness();
    test.interaction.channel.name = "**<@everyone>**";
    await removeExportCommand.execute(test.interaction as never);
    expect(test.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("\\*\\*<@everyone>\\*\\*"),
        allowedMentions: { parse: [] },
      }),
    );
  });

  it("finds the original channel for an unambiguous legacy signup", async () => {
    delete entry.signupChannelId;
    sheets.mockResolvedValue({
      signup: {
        guildId: "guild",
        channelId: "signup",
        title: "Run",
        timestamp: 1796256000,
        serverTimezone: "GMT",
      } as never,
    });
    const test = harness();
    await removeExportCommand.execute(test.interaction as never);
    expect(test.interaction.guild.channels.fetch).toHaveBeenCalledWith(
      "signup",
    );
    expect(test.channelSend).toHaveBeenCalled();
  });

  it("confirms removal even when DMs and the signup channel are unavailable", async () => {
    delete entry.signupChannelId;
    const test = harness();
    test.invokerSend.mockRejectedValue(new Error("DMs closed"));
    await removeExportCommand.execute(test.interaction as never);
    expect(test.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Export ID column"),
        allowedMentions: { parse: [] },
      }),
    );
    expect(test.removeThread).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "original signup channel could not be identified",
      ),
    );
  });

  it("reports failed notifications to the invoker without undoing removal", async () => {
    const test = harness();
    test.contactSend.mockRejectedValueOnce(new Error("DMs closed"));
    test.channelSend.mockRejectedValueOnce(new Error("missing permission"));
    await removeExportCommand.execute(test.interaction as never);
    expect(test.removeThread).toHaveBeenCalled();
    expect(test.invokerSend).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("signup channel notification failed"),
      }),
    );
  });
});
