import { describe, expect, it, jest } from "@jest/globals";
import { MessageFlags } from "discord.js";
import type { SignupSheet } from "../types/signup-sheet.js";

const getSignupSheet =
  jest.fn<
    (guildId: string, channelId: string) => Promise<SignupSheet | null>
  >();
const mutateSignupSheet =
  jest.fn<
    (
      guildId: string,
      channelId: string,
      mutate: (sheet: SignupSheet) => string | null,
    ) => Promise<{ sheet: SignupSheet | null; error: string | null }>
  >();
const buildSignupSheetEmbed = jest.fn().mockReturnValue({ data: {} });

jest.unstable_mockModule("./signup-sheet.service.js", () => ({
  getSignupSheet,
  mutateSignupSheet,
}));
jest.unstable_mockModule("../templates/signup-sheet.template.js", () => ({
  buildSignupSheetEmbed,
  formatSignupSchedule: jest.fn(),
}));

const {
  buildSignupSheetComponents,
  cleanupStaleSheetComponents,
  executeAdd,
  getSheet,
  publish,
  publishToChannel,
  replyMissing,
  resolveTargetUser,
  sendActionNotices,
  sendReplacementNotices,
  update,
} = await import("./signup-actions.service.js");

const createSheet = (): SignupSheet => ({
  guildId: "guild-id",
  channelId: "channel-id",
  title: "Test run",
  organizerName: "Organizer",
  organizerAvatarUrl: "https://example.com/organizer.png",
  partySizes: [1],
  slots: [],
  reserves: [],
  notes: null,
  thumbnailUrl: null,
  color: null,
  instanceType: null,
  timestamp: null,
  scheduleTimezone: null,
  serverTimezone: null,
});

describe("signup actions service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    { deferred: false, replied: false },
    { deferred: true, replied: false },
    { deferred: false, replied: true },
  ])(
    "acknowledges before mutation for deferred=$deferred, replied=$replied",
    async (state) => {
      const events: string[] = [];
      const sheet = createSheet();
      const interaction = {
        ...state,
        guildId: "guild-id",
        channelId: "channel-id",
        deferReply: jest.fn(async () => {
          events.push("defer");
          interaction.deferred = true;
        }),
        editReply: jest.fn(async () => {
          events.push("edit");
        }),
        reply: jest.fn(),
      };
      mutateSignupSheet.mockImplementationOnce(async () => {
        events.push("mutate");
        return { sheet, error: null };
      });

      await expect(update(interaction as never, () => null)).resolves.toBe(
        sheet,
      );

      expect(events).toEqual(
        state.deferred || state.replied
          ? ["mutate", "edit"]
          : ["defer", "mutate", "edit"],
      );
      expect(interaction.reply).not.toHaveBeenCalled();
    },
  );

  it("does not mutate when acknowledgement fails", async () => {
    const error = Object.assign(new Error("Unknown interaction"), {
      code: 10062,
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      deferred: false,
      replied: false,
      deferReply: jest.fn(async () => {
        throw error;
      }),
    };

    await expect(update(interaction as never, () => null)).rejects.toBe(error);
    expect(mutateSignupSheet).not.toHaveBeenCalled();
  });

  it.each(["Already signed up.", "MISSING_SHEET"])(
    "sends %s privately after its own public deferral",
    async (error) => {
      mutateSignupSheet.mockResolvedValueOnce({ sheet: null, error });
      const interaction = {
        guildId: "guild-id",
        channelId: "channel-id",
        deferred: false,
        replied: false,
        deferReply: jest.fn(),
        deleteReply: jest.fn(async () => {
          throw new Error("already deleted");
        }),
        followUp: jest.fn(),
        editReply: jest.fn(),
      };

      await update(interaction as never, () => null);

      expect(interaction.deleteReply).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith({
        content:
          error === "MISSING_SHEET"
            ? "There is no signup sheet in this text channel. Use `/newrun` first."
            : error,
        flags: MessageFlags.Ephemeral,
      });
      expect(interaction.editReply).not.toHaveBeenCalled();
    },
  );

  it("edits an acknowledgement created by the caller on validation failure", async () => {
    mutateSignupSheet.mockResolvedValueOnce({ sheet: null, error: "Invalid." });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      deferred: true,
      replied: false,
      deferReply: jest.fn(),
      editReply: jest.fn(),
    };
    await update(interaction as never, () => null);
    expect(interaction.editReply).toHaveBeenCalledWith("Invalid.");
    expect(interaction.deferReply).not.toHaveBeenCalled();
  });

  it.each([
    { input: "999", deferred: false },
    { input: "999", deferred: true },
    { input: "random", deferred: false },
    { input: "random", deferred: true },
  ])(
    "awaits validation reply failures for $input (deferred=$deferred)",
    async ({ input, deferred }) => {
      getSignupSheet.mockResolvedValue(createSheet());
      const error = new Error("Discord API request timed out");
      const send = jest.fn(async () => {
        throw error;
      });
      const interaction = {
        guildId: "guild-id",
        channelId: "channel-id",
        user: { id: "user-id", displayName: "User" },
        deferred,
        replied: false,
        reply: send,
        editReply: send,
      };

      await expect(executeAdd(interaction as never, input)).rejects.toBe(error);

      expect(send).toHaveBeenCalledTimes(1);
      expect(mutateSignupSheet).not.toHaveBeenCalled();
    },
  );

  it.each(["action", "replacement"])(
    "sends %s notices sequentially and skips empty labels",
    async (kind) => {
      const events: string[] = [];
      const followUp = jest.fn(async ({ content }: { content: string }) => {
        const userId = content.includes("<@first>") ? "first" : "second";
        events.push(`start ${userId}`);
        await Promise.resolve();
        events.push(`end ${userId}`);
      });
      const interaction = {
        user: { id: "invoker", displayName: "Invoker" },
        followUp,
      };
      const notices = [
        { userId: "first", labels: ["01: Tank"] },
        { userId: "empty", labels: [] },
        { userId: "second", labels: ["02: DPS"] },
      ];
      if (kind === "action") {
        await sendActionNotices(interaction as never, "added", notices, "Run");
      } else {
        await sendReplacementNotices(
          interaction as never,
          notices,
          "invoker",
          "Invoker",
          "Run",
        );
      }
      expect(events).toEqual([
        "start first",
        "end first",
        "start second",
        "end second",
      ]);
      expect(followUp).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["action", "replacement"])(
    "stops %s notices after a send failure",
    async (kind) => {
      const followUp = jest.fn(async () => {
        throw new Error("send failed");
      });
      const interaction = {
        user: { id: "invoker", displayName: "Invoker" },
        followUp,
      };
      const notices = [
        { userId: "first", labels: ["01: Tank"] },
        { userId: "second", labels: ["02: DPS"] },
      ];
      const sending =
        kind === "action"
          ? sendActionNotices(interaction as never, "added", notices, "Run")
          : sendReplacementNotices(
              interaction as never,
              notices,
              "invoker",
              "Invoker",
              "Run",
            );
      await expect(sending).rejects.toThrow("send failed");
      expect(followUp).toHaveBeenCalledTimes(1);
    },
  );

  it("builds the two expected rows of signup sheet action buttons", () => {
    const components = buildSignupSheetComponents();

    expect(components).toHaveLength(2);
    expect(
      components[0]?.components.map(
        (button) => (button.data as { label?: string }).label,
      ),
    ).toEqual(["Add", "Remove", "TBC", "Swap"]);
    expect(
      components[1]?.components.map(
        (button) => (button.data as { label?: string }).label,
      ),
    ).toEqual(["Char", "Remove Char", "Schedule", "Command List"]);
  });

  it("loads a sheet only when the interaction identifies a guild and channel", async () => {
    getSignupSheet.mockResolvedValue(createSheet());

    await expect(
      getSheet({ guildId: "guild-id", channelId: "channel-id" } as never),
    ).resolves.toMatchObject({
      title: "Test run",
    });
    await expect(
      getSheet({ guildId: null, channelId: "channel-id" } as never),
    ).resolves.toBeNull();

    expect(getSignupSheet).toHaveBeenCalledTimes(1);
    expect(getSignupSheet).toHaveBeenCalledWith("guild-id", "channel-id");
  });

  it("replies ephemerally when no sheet exists and edits a deferred response", async () => {
    const reply = jest.fn();
    await replyMissing({ deferred: false, replied: false, reply } as never);

    expect(reply).toHaveBeenCalledWith({
      content:
        "There is no signup sheet in this text channel. Use `/newrun` first.",
      flags: MessageFlags.Ephemeral,
    });

    const editReply = jest.fn();
    await replyMissing({ deferred: true, replied: false, editReply } as never);
    expect(editReply).toHaveBeenCalledWith(
      "There is no signup sheet in this text channel. Use `/newrun` first.",
    );
  });

  it("removes stale action components without failing when the message cannot be found", async () => {
    const edit = jest.fn();
    const fetch = jest.fn(async (_messageId: string) => ({ edit }));
    await cleanupStaleSheetComponents(
      { channel: { messages: { fetch } } } as never,
      "old-message-id",
    );

    expect(fetch).toHaveBeenCalledWith("old-message-id");
    expect(edit).toHaveBeenCalledWith({ components: [] });
  });

  it("publishes through an interaction reply and persists the returned message ID", async () => {
    const sheet = createSheet();
    const reply = jest.fn(async () => ({ id: "new-message-id" }));

    await publish(
      {
        guildId: "guild-id",
        channelId: "channel-id",
        reply,
        guild: { name: "Guild", iconURL: jest.fn().mockReturnValue(null) },
      } as never,
      sheet,
    );

    expect(sheet.messageId).toBe("new-message-id");
    expect(mutateSignupSheet).toHaveBeenCalledWith(
      "guild-id",
      "channel-id",
      expect.any(Function),
    );
  });

  it("publishes directly to the channel for an ephemeral action", async () => {
    const sheet = createSheet();
    const send = jest.fn(async () => ({ id: "channel-message-id" }));

    await expect(
      publishToChannel(
        {
          guildId: "guild-id",
          channelId: "channel-id",
          channel: { send },
          guild: { name: "Guild", iconURL: jest.fn().mockReturnValue(null) },
        } as never,
        sheet,
      ),
    ).resolves.toMatchObject({ id: "channel-message-id" });

    expect(sheet.messageId).toBe("channel-message-id");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("resolves a directly mentioned user", async () => {
    const user = { id: "100000000000000001", displayName: "Alice" };
    const fetch = jest.fn(async (_userId: string) => user);

    await expect(
      resolveTargetUser(
        { client: { users: { fetch } } } as never,
        "<@100000000000000001>",
      ),
    ).resolves.toBe(user);
    expect(fetch).toHaveBeenCalledWith("100000000000000001");
  });

  it("resolves the only guild member returned for a username search", async () => {
    const user = { id: "100000000000000002", displayName: "Alice" };
    const fetch = jest.fn(
      async (_options: { query: string; limit: number }) =>
        new Map([[user.id, { user, displayName: "Alice", nickname: null }]]),
    );

    await expect(
      resolveTargetUser({ guild: { members: { fetch } } } as never, "Alice"),
    ).resolves.toBe(user);
    expect(fetch).toHaveBeenCalledWith({ query: "Alice", limit: 100 });
  });
});
