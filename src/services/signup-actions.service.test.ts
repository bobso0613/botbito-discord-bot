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
  executeRemove,
  executeSwap,
  executeTbc,
  executeRemoveTbc,
  executeRemoveCharNote,
  executeCharNote,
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

const prepareAction = (sheet: SignupSheet) => {
  getSignupSheet.mockResolvedValue(sheet);
  mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
    const error = mutate(sheet);
    return { sheet: error ? null : sheet, error };
  });
  return {
    guildId: "guild-id",
    channelId: "channel-id",
    user: { id: "user", displayName: "User" },
    deferred: true,
    editReply: jest.fn(),
    followUp: jest.fn(),
  };
};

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

  it("resolves a raw Discord ID before searching guild members", async () => {
    const user = { id: "100000000000000001", displayName: "Alice" };
    const fetch = jest.fn(async (_id: string) => user);
    await expect(
      resolveTargetUser({ client: { users: { fetch } } } as never, user.id),
    ).resolves.toBe(user);
    expect(fetch).toHaveBeenCalledWith(user.id);
  });

  it("uses the only member returned by a partial name search", async () => {
    const user = { id: "1", username: "alice" };
    const fetch = jest.fn(
      async () => new Map([["1", { displayName: "Alice", user }]]),
    );
    await expect(
      resolveTargetUser({ guild: { members: { fetch } } } as never, "ali"),
    ).resolves.toBe(user);
  });

  it("reports a missing guild before mutating a sheet", async () => {
    const interaction = {
      guildId: null,
      channelId: "channel",
      deferred: false,
      replied: false,
      reply: jest.fn(),
    };
    await expect(update(interaction as never, () => null)).resolves.toBeNull();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(mutateSignupSheet).not.toHaveBeenCalled();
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

  it("rejects blank and ambiguous member searches", async () => {
    const fetch = jest.fn(
      async () =>
        new Map([
          ["1", { displayName: "Alice", user: { username: "alice" } }],
          ["2", { displayName: "Alison", user: { username: "alison" } }],
        ]),
    );
    const interaction = { guild: { members: { fetch } } };
    await expect(
      resolveTargetUser(interaction as never, "  "),
    ).resolves.toBeNull();
    await expect(
      resolveTargetUser(interaction as never, "@"),
    ).resolves.toBeNull();
    await expect(
      resolveTargetUser(interaction as never, "ali"),
    ).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("resolves exact guild nicknames and falls back after a failed ID lookup", async () => {
    const user = {
      id: "2",
      username: "other",
      displayName: "Other",
      globalName: null,
    };
    const membersFetch = jest.fn(
      async () =>
        new Map([
          [
            "1",
            {
              displayName: "First",
              nickname: null,
              user: { username: "first" },
            },
          ],
          [
            "2",
            { displayName: "Second", nickname: "100000000000000001", user },
          ],
        ]),
    );
    const usersFetch = jest.fn(async () => {
      throw new Error("not found");
    });
    const guildFetch = jest.fn(async (_guildId: string) => ({
      members: { fetch: membersFetch },
    }));
    const interaction = {
      guildId: "guild-id",
      client: { users: { fetch: usersFetch }, guilds: { fetch: guildFetch } },
    };
    await expect(
      resolveTargetUser(interaction as never, "100000000000000001"),
    ).resolves.toBe(user);
    expect(usersFetch).toHaveBeenCalledTimes(1);
    expect(guildFetch).toHaveBeenCalledWith("guild-id");
  });

  it("returns null when mention, guild, or member lookup fails", async () => {
    const failed = jest.fn(async () => {
      throw new Error("unavailable");
    });
    await expect(
      resolveTargetUser(
        { client: { users: { fetch: failed } } } as never,
        "<@123>",
      ),
    ).resolves.toBeNull();
    await expect(
      resolveTargetUser(
        { guildId: "guild", client: { guilds: { fetch: failed } } } as never,
        "name",
      ),
    ).resolves.toBeNull();
    await expect(
      resolveTargetUser(
        { guild: { members: { fetch: failed } } } as never,
        "name",
      ),
    ).resolves.toBeNull();
    await expect(
      resolveTargetUser({ guild: {} } as never, "name"),
    ).resolves.toBeNull();
  });

  it("cleans stale components through a fetched channel and tolerates failures", async () => {
    const edit = jest.fn(async (_payload: { components: unknown[] }) => {
      throw new Error("deleted");
    });
    const channelFetch = jest.fn(async () => ({
      messages: { fetch: jest.fn(async () => ({ edit })) },
    }));
    const interaction = {
      channelId: "channel",
      client: { channels: { fetch: channelFetch } },
    };
    await expect(
      cleanupStaleSheetComponents(interaction as never, "old"),
    ).resolves.toBeUndefined();
    expect(edit).toHaveBeenCalledWith({ components: [] });
    await expect(
      cleanupStaleSheetComponents(interaction as never, null),
    ).resolves.toBeUndefined();
    await expect(
      cleanupStaleSheetComponents({ channel: {} } as never, "old"),
    ).resolves.toBeUndefined();
  });

  it("uses follow-up publication when the channel is unavailable", async () => {
    const sheet = createSheet();
    sheet.messageId = "old";
    const followUp = jest.fn(async () => ({ id: "new" }));
    const oldEdit = jest.fn();
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      followUp,
      channel: {
        messages: { fetch: jest.fn(async () => ({ edit: oldEdit })) },
      },
    };
    await expect(
      publishToChannel(interaction as never, sheet),
    ).resolves.toMatchObject({ id: "new" });
    expect(oldEdit).toHaveBeenCalledWith({ components: [] });
    expect(sheet.messageId).toBe("new");
  });

  it("does not persist a failed channel publication", async () => {
    const sheet = createSheet();
    const send = jest.fn(async () => {
      throw new Error("unavailable");
    });
    await expect(
      publishToChannel({ channel: { send } } as never, sheet),
    ).resolves.toBeNull();
    expect(mutateSignupSheet).not.toHaveBeenCalled();
  });

  it("falls back to a follow-up when channel lookup fails", async () => {
    const sheet = createSheet();
    const followUp = jest.fn(async () => ({ id: "follow-up" }));
    const interaction = {
      channelId: "channel-id",
      client: {
        channels: {
          fetch: jest.fn(async () => {
            throw new Error("unavailable");
          }),
        },
      },
      followUp,
    };
    await expect(
      publishToChannel(interaction as never, sheet),
    ).resolves.toMatchObject({ id: "follow-up" });
    expect(sheet.messageId).toBe("follow-up");
  });

  it("returns null when no channel or follow-up can publish", async () => {
    await expect(
      publishToChannel({} as never, createSheet()),
    ).resolves.toBeNull();
    const followUp = jest.fn(async () => {
      throw new Error("unavailable");
    });
    await expect(
      publishToChannel({ followUp } as never, createSheet()),
    ).resolves.toBeNull();
  });

  it("ignores a failed stale-message lookup", async () => {
    const fetch = jest.fn(async () => {
      throw new Error("unknown message");
    });
    await expect(
      cleanupStaleSheetComponents(
        { channel: { messages: { fetch } } } as never,
        "old",
      ),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses a fetched reply when the initial response has no message", async () => {
    const sheet = createSheet();
    const fetchReply = jest.fn(async () => ({ id: "message" }));
    await publish(
      { reply: jest.fn(async () => undefined), fetchReply } as never,
      sheet,
    );
    expect(sheet.messageId).toBe("message");
    expect(mutateSignupSheet).not.toHaveBeenCalled();
  });

  it("removes a caller's slot and reserve together", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: "Note",
        isTbc: true,
      },
    ];
    sheet.reserves = [{ userId: "user", displayName: "User", charNote: null }];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeRemove(interaction as never);
    expect(sheet.slots[0]).toMatchObject({
      signupUserId: null,
      charNote: null,
      isTbc: false,
    });
    expect(sheet.reserves).toEqual([]);
  });

  it("moves a slot signup to reserve through swap", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: null,
        charNote: "Note",
        isTbc: true,
      },
    ];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeSwap(interaction as never, "reserve");
    expect(sheet.reserves).toEqual([
      {
        userId: "user",
        displayName: "Unknown user",
        charNote: "Note",
        isTbc: true,
      },
    ]);
    expect(sheet.slots[0]!.signupUserId).toBeNull();
  });

  it.each([
    ["reserve", "2", "without a second slot"],
    ["reserve", undefined, "must be signed up"],
    ["99", undefined, "slots does not exist"],
    ["1", "reserve", "does not have a signup"],
    ["1", "99", "slots does not exist"],
  ])("rejects invalid swap %s / %s", async (first, second, message) => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: null,
        signupDisplayName: null,
        charNote: null,
      },
    ];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeSwap(interaction as never, first, second);
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining(message),
    );
  });

  it("swaps a reserve into an occupied slot and preserves both notes", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "first",
        signupDisplayName: "First",
        charNote: "A",
        isTbc: true,
      },
    ];
    sheet.reserves = [
      { userId: "second", displayName: "Second", charNote: "B", isTbc: false },
    ];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeSwap(interaction as never, "1", "2");
    expect(sheet.slots[0]).toMatchObject({
      signupUserId: "second",
      charNote: "B",
      isTbc: false,
    });
    expect(sheet.reserves[0]).toMatchObject({
      userId: "first",
      charNote: "A",
      isTbc: true,
    });
  });

  it("toggles and clears selected slot and reserve TBC statuses", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: null,
        isTbc: false,
      },
    ];
    sheet.reserves = [
      { userId: "other", displayName: "Other", charNote: null, isTbc: true },
    ];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeTbc(interaction as never, "1,2");
    expect(sheet.slots[0]!.isTbc).toBe(true);
    expect(sheet.reserves[0]!.isTbc).toBe(false);
    await executeRemoveTbc(interaction as never, "1,2");
    expect(sheet.slots[0]!.isTbc).toBe(false);
    expect(sheet.reserves[0]!.isTbc).toBe(false);
  });

  it("removes selected character notes and rejects invalid positions", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: "A",
      },
    ];
    sheet.reserves = [{ userId: "other", displayName: "Other", charNote: "B" }];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeRemoveCharNote(interaction as never, "1,2");
    expect(sheet.slots[0]!.charNote).toBeNull();
    expect(sheet.reserves[0]!.charNote).toBeNull();
    await executeRemoveCharNote(interaction as never, "bad,99");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "These slot numbers do not exist: bad, 99.",
    );
  });

  it("moves an invoker from reserve to an occupied slot", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "other",
        signupDisplayName: "Other",
        charNote: "old",
      },
    ];
    sheet.reserves = [
      { userId: "user", displayName: "User", charNote: "mine", isTbc: true },
    ];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeSwap(interaction as never, "1");
    expect(sheet.slots[0]).toMatchObject({
      signupUserId: "user",
      charNote: "mine",
      isTbc: true,
    });
    expect(sheet.reserves).toEqual([
      {
        userId: "other",
        displayName: "Other",
        charNote: "old",
        isTbc: undefined,
      },
    ]);
  });

  it("moves a replaced slot signup into the invoker's previous slot", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "other",
        signupDisplayName: null,
        charNote: "old",
      },
      {
        number: 2,
        role: "DPS",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: "mine",
      },
    ];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeSwap(interaction as never, "1");
    expect(sheet.slots[0]).toMatchObject({
      signupUserId: "user",
      charNote: "mine",
    });
    expect(sheet.slots[1]).toMatchObject({
      signupUserId: "other",
      signupDisplayName: "Unknown user",
      charNote: "old",
    });
  });

  it("refuses an ambiguous swap for a user with multiple signups", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: null,
      },
      {
        number: 2,
        role: "DPS",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: null,
      },
    ];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeSwap(interaction as never, "1");
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("multiple signups"),
    );
    await executeSwap(interaction as never, "reserve");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      expect.stringContaining("multiple slot signups"),
    );
  });

  it("updates character notes on a reserve and rejects absent positions", async () => {
    const sheet = createSheet();
    sheet.reserves = [{ userId: "user", displayName: "User", charNote: null }];
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeCharNote(interaction as never, "  Mage  ");
    expect(sheet.reserves[0]!.charNote).toBe("Mage");
    await executeCharNote(interaction as never, "Priest", "1");
    expect(sheet.reserves[0]!.charNote).toBe("Priest");
    await executeCharNote(interaction as never, "Priest", "bad");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "That slot does not exist.",
    );
  });

  it("adds a reserve and reports a duplicate without changing the existing signup", async () => {
    const sheet = createSheet();
    getSignupSheet.mockResolvedValue(sheet);
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "user", displayName: "User" },
      deferred: true,
      editReply: jest.fn(),
      followUp: jest.fn(),
    };
    await executeAdd(interaction as never, "reserve", {
      char: " Mage ",
      tbc: true,
    });
    expect(sheet.reserves).toEqual([
      { userId: "user", displayName: "User", charNote: "Mage", isTbc: true },
    ]);
    await executeAdd(interaction as never, "reserve");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "That user is already a reserve.",
    );
  });

  it("joins multiple open slots with deduplicated inputs and character details", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: null,
        signupDisplayName: null,
        charNote: null,
      },
      {
        number: 2,
        role: "DPS",
        signupUserId: null,
        signupDisplayName: null,
        charNote: null,
      },
    ];
    const interaction = prepareAction(sheet);
    await executeAdd(interaction as never, "1,2,1", {
      char: " Mage ",
      tbc: true,
    });
    expect(sheet.slots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          number: 1,
          signupUserId: "user",
          charNote: "Mage",
          isTbc: true,
        }),
        expect.objectContaining({
          number: 2,
          signupUserId: "user",
          charNote: "Mage",
          isTbc: true,
        }),
      ]),
    );
  });

  it("does not overwrite a slot occupied between validation and mutation", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: null,
        signupDisplayName: null,
        charNote: null,
      },
    ];
    const interaction = prepareAction(sheet);
    mutateSignupSheet.mockImplementation(async (_guild, _channel, mutate) => {
      sheet.slots[0]!.signupUserId = "other";
      const error = mutate(sheet);
      return { sheet: error ? null : sheet, error };
    });
    await executeAdd(interaction as never, "1");
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("just signed up by someone else"),
    );
    expect(sheet.slots[0]!.signupUserId).toBe("other");
  });

  it("rejects missing input and an unresolved target without mutating", async () => {
    const interaction = {
      ...prepareAction(createSheet()),
      guild: { members: { fetch: jest.fn(async () => new Map()) } },
    };
    await executeAdd(interaction as never, "  ");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      expect.stringContaining("Provide a slot number"),
    );
    await executeAdd(interaction as never, "reserve @missing");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      expect.stringContaining("valid user mention"),
    );
    expect(mutateSignupSheet).not.toHaveBeenCalled();
  });

  it("removes selected party and reserve positions while preserving unrelated entries", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: "A",
      },
      {
        number: 2,
        role: "DPS",
        signupUserId: "other",
        signupDisplayName: "Other",
        charNote: "B",
      },
    ];
    sheet.reserves = [{ userId: "third", displayName: "Third", charNote: "C" }];
    const interaction = prepareAction(sheet);
    await executeRemove(interaction as never, "1,3");
    expect(sheet.slots[0]!.signupUserId).toBeNull();
    expect(sheet.slots[1]!.signupUserId).toBe("other");
    expect(sheet.reserves).toEqual([]);
  });

  it.each(["bad", "0", "3"])(
    "rejects nonexistent removal position %s",
    async (position) => {
      const sheet = createSheet();
      sheet.slots = [
        {
          number: 1,
          role: "Tank",
          signupUserId: "user",
          signupDisplayName: "User",
          charNote: null,
        },
      ];
      const interaction = prepareAction(sheet);
      await executeRemove(interaction as never, position);
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.stringContaining("positions do not exist"),
      );
      expect(sheet.slots[0]!.signupUserId).toBe("user");
    },
  );

  it("removes only the invoker's reserve and handles an absent reserve", async () => {
    const sheet = createSheet();
    sheet.reserves = [
      { userId: "user", displayName: "User", charNote: null },
      { userId: "other", displayName: "Other", charNote: null },
    ];
    const interaction = prepareAction(sheet);
    await executeRemove(interaction as never, "reserve");
    expect(sheet.reserves.map((reserve) => reserve.userId)).toEqual(["other"]);
    await executeRemove(interaction as never, "reserve");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "You are not a reserve.",
    );
  });

  it("clears the invoker's character notes from all of their signups", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: "A",
      },
    ];
    sheet.reserves = [{ userId: "user", displayName: "User", charNote: "B" }];
    const interaction = prepareAction(sheet);
    await executeRemoveCharNote(interaction as never);
    expect(sheet.slots[0]!.charNote).toBeNull();
    expect(sheet.reserves[0]!.charNote).toBeNull();
    sheet.slots[0]!.signupUserId = "other";
    sheet.reserves = [];
    await executeRemoveCharNote(interaction as never);
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "You are not signed up or a reserve.",
    );
  });

  it("toggles the invoker's own TBC flags and rejects an unsigned user", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: null,
        isTbc: false,
      },
    ];
    sheet.reserves = [
      { userId: "user", displayName: "User", charNote: null, isTbc: true },
    ];
    const interaction = prepareAction(sheet);
    await executeTbc(interaction as never);
    expect(sheet.slots[0]!.isTbc).toBe(true);
    expect(sheet.reserves[0]!.isTbc).toBe(false);
    await executeRemoveTbc(interaction as never);
    expect(sheet.slots[0]!.isTbc).toBe(false);
    sheet.slots[0]!.signupUserId = null;
    sheet.reserves = [];
    await executeTbc(interaction as never);
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "You are not signed up or a reserve.",
    );
    await executeRemoveTbc(interaction as never);
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "You are not signed up or a reserve.",
    );
  });

  it("reports self-removal when the user has no signups", async () => {
    const sheet = createSheet();
    const interaction = prepareAction(sheet);
    await executeRemove(interaction as never);
    expect(interaction.editReply).toHaveBeenCalledWith(
      "You are not signed up or a reserve.",
    );
  });

  it("clears an empty slot without notifying a participant", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: null,
        signupDisplayName: null,
        charNote: "old",
        isTbc: true,
      },
    ];
    const interaction = prepareAction(sheet);
    await executeRemove(interaction as never, "1");
    expect(sheet.slots[0]).toMatchObject({
      signupUserId: null,
      charNote: null,
      isTbc: false,
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("rejects moving an already-reserved user to reserve again", async () => {
    const sheet = createSheet();
    sheet.slots = [
      {
        number: 1,
        role: "Tank",
        signupUserId: "user",
        signupDisplayName: "User",
        charNote: null,
      },
    ];
    sheet.reserves = [{ userId: "user", displayName: "User", charNote: null }];
    const interaction = prepareAction(sheet);
    await executeSwap(interaction as never, "reserve");
    expect(interaction.editReply).toHaveBeenCalledWith(
      "You are already a reserve.",
    );
    await executeSwap(interaction as never, "1", "reserve");
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "That user is already a reserve.",
    );
  });
});
