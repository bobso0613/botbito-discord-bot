import { MessageFlags, PermissionFlagsBits } from "discord.js";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { SignupSheet } from "../types/signup-sheet.js";
import type { BotOperationRequest } from "./types.js";

const executeAdd =
  jest.fn<typeof import("../services/signup-actions.service.js").executeAdd>();
const executeCharNote =
  jest.fn<
    typeof import("../services/signup-actions.service.js").executeCharNote
  >();
const executeRemove =
  jest.fn<
    typeof import("../services/signup-actions.service.js").executeRemove
  >();
const executeRemoveCharNote =
  jest.fn<
    typeof import("../services/signup-actions.service.js").executeRemoveCharNote
  >();
const executeRemoveTbc =
  jest.fn<
    typeof import("../services/signup-actions.service.js").executeRemoveTbc
  >();
const executeSwap =
  jest.fn<typeof import("../services/signup-actions.service.js").executeSwap>();
const executeTbc =
  jest.fn<typeof import("../services/signup-actions.service.js").executeTbc>();
const resolveAddTarget =
  jest.fn<
    typeof import("../services/signup-actions.service.js").resolveAddTarget
  >();
const getSignupSheet =
  jest.fn<
    typeof import("../services/signup-sheet.service.js").getSignupSheet
  >();
const mutateSignupSheet =
  jest.fn<
    typeof import("../services/signup-sheet.service.js").mutateSignupSheet
  >();
const createSignupSheet =
  jest.fn<
    typeof import("../services/signup-sheet.service.js").createSignupSheet
  >();
const updateGuildSettings =
  jest.fn<
    typeof import("../services/guild-settings.service.js").updateGuildSettings
  >();
const getGuildSettings =
  jest.fn<
    typeof import("../services/guild-settings.service.js").getGuildSettings
  >();
const publishToChannel =
  jest.fn<
    typeof import("../services/signup-actions.service.js").publishToChannel
  >();
const publishGuildScheduleAnnouncement =
  jest.fn<
    typeof import("../services/guild-schedule-announcement.service.js").publishGuildScheduleAnnouncement
  >();
const refreshGuildScheduleAfterSignupSave =
  jest.fn<
    typeof import("../services/guild-schedule-announcement.service.js").refreshGuildScheduleAfterSignupSave
  >();
const settings = {
  payoutGuildIds: ["signup-guild"],
  payoutWorksheets: {},
  payoutSheetChannelIdByGuild: {},
  payoutToPingId: "ping",
  payoutToPingTag: "ping",
  guildScheduleBotIds: [],
  guildIcons: {},
  guildScheduleSourceByGuild: {},
  cooldownInstanceTypesByGuild: {},
  multiplierInstanceTypesByGuild: {},
};

jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS: settings,
  SIGNUP_GUILD_IDS: ["signup-guild"],
  PAYOUT_GUILD_IDS: ["payout-guild"],
}));
jest.unstable_mockModule("../services/signup-actions.service.js", () => ({
  executeAdd,
  executeCharNote,
  executeRemove,
  executeRemoveCharNote,
  executeRemoveTbc,
  executeSwap,
  executeTbc,
  publishToChannel,
  resolveAddTarget,
  sendActionNotices: jest.fn(),
  sendReplacementNotices: jest.fn(),
}));
jest.unstable_mockModule("../services/signup-sheet.service.js", () => ({
  getSignupSheet,
  mutateSignupSheet,
  createSignupSheet,
}));
jest.unstable_mockModule("../services/guild-settings.service.js", () => ({
  getGuildSettings,
  updateGuildSettings,
}));
jest.unstable_mockModule(
  "../services/guild-schedule-announcement.service.js",
  () => ({
    publishGuildScheduleAnnouncement,
    refreshGuildScheduleAfterSignupSave,
  }),
);

const {
  executeGuildSettingsOperation,
  executeSignupOperation,
  filterAccessibleSignupSheetChannels,
  getInteractionContext,
} = await import("./operation.service.js");

const requiredPermissions = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.UseApplicationCommands,
];
const sheet: SignupSheet = {
  guildId: "signup-guild",
  channelId: "channel-visible",
  title: "Run",
  organizerId: "actor",
  organizerName: "Actor",
  organizerAvatarUrl: "",
  partySizes: [2],
  slots: [
    {
      number: 1,
      role: "Party 1",
      signupUserId: null,
      signupDisplayName: null,
      charNote: null,
      isTbc: false,
    },
    {
      number: 2,
      role: "Party 1",
      signupUserId: null,
      signupDisplayName: null,
      charNote: null,
      isTbc: false,
    },
  ],
  reserves: [],
  notes: null,
  thumbnailUrl: null,
  color: null,
  instanceType: null,
  timestamp: null,
  scheduleTimezone: null,
  serverTimezone: "GMT+8",
  messageId: null,
};
const actor = {
  userId: "actor",
  username: "actor",
  displayName: "A*ctor",
  avatarUrl: null,
  owner: false,
  permissions: "0",
};
const operation = (
  overrides: Partial<BotOperationRequest> = {},
): BotOperationRequest => ({
  operationId: "operation",
  type: "signup-action",
  guildId: "signup-guild",
  actor,
  action: "add",
  channelId: "channel-visible",
  payload: { input: "1" },
  ...overrides,
});

const permissionSet = (visible = true) => ({
  has: (permission: bigint | bigint[]) =>
    visible &&
    (Array.isArray(permission)
      ? permission.every((item) => requiredPermissions.includes(item))
      : requiredPermissions.includes(permission)),
});

interface TestChannel {
  id: string;
  type: number;
  parentId: string | null;
  parent: TestChannel | null;
  send: jest.MockedFunction<
    (options?: unknown) => Promise<{ id: string; channel: null }>
  >;
  isTextBased(): boolean;
  isThread(): boolean;
  permissionsFor: jest.MockedFunction<() => ReturnType<typeof permissionSet>>;
}

const makeChannel = (
  id: string,
  options: {
    visible?: boolean;
    thread?: boolean;
    parent?: TestChannel;
    type?: number;
    textBased?: boolean;
  } = {},
): TestChannel => {
  const send = jest.fn<
    (options?: unknown) => Promise<{ id: string; channel: null }>
  >(async () => ({
    id: `${id}-message`,
    channel: null,
  }));
  const channel: TestChannel = {
    id,
    type: options.type ?? (options.thread ? 11 : 0),
    parentId: options.thread ? (options.parent?.id ?? "parent") : null,
    parent: options.parent ?? null,
    send,
    isTextBased: () => options.textBased ?? true,
    isThread: () => options.thread ?? false,
    permissionsFor: jest.fn(() => permissionSet(options.visible)),
  };
  return channel;
};
const makeClient = (
  channels: TestChannel[],
  options: { actorIsAdministrator?: boolean } = {},
) => {
  const channelById = new Map(channels.map((channel) => [channel.id, channel]));
  const members = {
    actor: {
      id: "actor",
      displayName: "A*ctor",
      displayAvatarURL: () => "https://cdn.invalid/actor.png",
      user: { id: "actor" },
      permissions: {
        has: () => options.actorIsAdministrator ?? true,
      },
    },
    owner: {
      id: "owner",
      displayName: "Owner",
      displayAvatarURL: () => "https://cdn.invalid/owner.png",
      user: { id: "owner" },
      permissions: { has: () => true },
    },
    target: {
      id: "target",
      displayName: "Target",
      displayAvatarURL: () => "https://cdn.invalid/target.png",
      user: { id: "target" },
    },
    outsider: {
      id: "outsider",
      displayName: "Outsider",
      displayAvatarURL: () => "https://cdn.invalid/outsider.png",
      user: { id: "outsider" },
    },
  };
  const guild = {
    id: "signup-guild",
    name: "Guild",
    ownerId: "owner",
    iconURL: () => null,
    channels: {
      fetch: jest.fn(async (id?: string) =>
        id === undefined ? channelById : (channelById.get(id) ?? null),
      ),
    },
    members: {
      fetch: jest.fn(async (id: string) => {
        if (id in members) return members[id as keyof typeof members];
        throw new Error("Unknown member");
      }),
    },
    roles: { fetch: jest.fn(async () => new Map()) },
  };
  return {
    client: {
      guilds: { fetch: jest.fn(async () => guild) },
      users: {
        fetch: jest.fn(async (id: string) => ({
          id,
          displayName: id === "actor" ? "A*ctor" : id,
          displayAvatarURL: () => "",
        })),
      },
      user: { id: "bot" },
    },
    guild,
  };
};

describe("operation service authorization and validation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    executeAdd.mockReset();
    resolveAddTarget.mockReset();
    publishToChannel.mockReset();
    getSignupSheet.mockResolvedValue(structuredClone(sheet));
    mutateSignupSheet.mockImplementation(
      async (_guildId, _channelId, mutate) => {
        const next = structuredClone(sheet);
        const error = mutate(next);
        return { sheet: next, error };
      },
    );
    createSignupSheet.mockResolvedValue(true);
    updateGuildSettings.mockResolvedValue(undefined);
  });

  it("filters inaccessible channels and checks a fetched thread parent", async () => {
    const visible = makeChannel("visible");
    const hidden = makeChannel("hidden", { visible: false });
    const parent = makeChannel("parent", { visible: false });
    const thread = makeChannel("thread", { thread: true });
    const { client, guild } = makeClient([visible, hidden, thread, parent]);

    const result = await filterAccessibleSignupSheetChannels(
      client as never,
      "signup-guild",
      "actor",
      ["visible", "hidden", "thread"],
    );

    expect(result).toEqual(["visible"]);
    expect(guild.members.fetch).toHaveBeenCalledWith("actor");
    expect(guild.channels.fetch).toHaveBeenCalledWith("parent");
  });

  it("rejects a hidden channel before creating an interaction", async () => {
    const hidden = makeChannel("channel-hidden", { visible: false });
    const { client } = makeClient([hidden]);

    await expect(
      getInteractionContext(
        client as never,
        operation({ channelId: "channel-hidden" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(hidden.send).not.toHaveBeenCalled();
  });

  it("turns a rejected ephemeral web add into the operation error without channel.send", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);
    executeAdd.mockImplementation(async (interaction) => {
      await interaction.reply({
        content: "These slot numbers do not exist: nope.",
        flags: MessageFlags.Ephemeral,
      });
    });

    await expect(
      executeSignupOperation(
        client as never,
        operation({ payload: { input: "nope" } }),
      ),
    ).rejects.toThrow("These slot numbers do not exist: nope.");
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("routes every simple web signup action to its Discord handler", async () => {
    const { client } = makeClient([makeChannel("channel-visible")]);
    const cases = [
      ["remove", { position: "1" }, executeRemove],
      ["swap", { first: "1", second: "2" }, executeSwap],
      ["tbc", { input: "1" }, executeTbc],
      ["removetbc", { input: "1" }, executeRemoveTbc],
      ["charnote", { note: "SN", position: "1" }, executeCharNote],
      ["removecharnote", { input: "1" }, executeRemoveCharNote],
    ] as const;

    for (const [action, payload, handler] of cases) {
      await executeSignupOperation(
        client as never,
        operation({ action, payload }),
      );
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("turns replies made after deleteReply into private operation errors", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);
    executeAdd.mockImplementationOnce(async (interaction) => {
      await interaction.deleteReply();
      await interaction.reply({ content: "Private action result." });
    });

    await expect(
      executeSignupOperation(client as never, operation()),
    ).rejects.toThrow("Private action result.");
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("supports public edit and follow-up replies from web interactions", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);
    executeAdd.mockImplementationOnce(async (interaction) => {
      expect(interaction.memberPermissions?.has).toBeDefined();
      await interaction.deferReply();
      await interaction.editReply({ content: "Edited" });
      await interaction.followUp({ content: "Followed" });
      await expect(interaction.fetchReply()).resolves.toMatchObject({
        channel: null,
      });
    });

    await executeSignupOperation(client as never, operation());

    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["missing channel", operation({ channelId: undefined })],
    [
      "non-text channel",
      operation({ channelId: "channel-non-text", payload: { input: "1" } }),
    ],
  ])("rejects a %s interaction context", async (name, request) => {
    const channels =
      name === "non-text channel"
        ? [makeChannel("channel-non-text", { textBased: false })]
        : [];
    const { client } = makeClient(channels);

    await expect(
      getInteractionContext(client as never, request),
    ).rejects.toThrow("Discord channel");
  });

  it("rejects stale signup sheet revisions", async () => {
    const { client } = makeClient([makeChannel("channel-visible")]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({ expectedUpdatedAt: "stale-revision" }),
      ),
    ).rejects.toThrow("The signup sheet changed.");
    expect(executeAdd).not.toHaveBeenCalled();
  });

  it("rejects an occupied add without explicit replacement confirmation", async () => {
    const occupied = structuredClone(sheet);
    occupied.slots[0]!.signupUserId = "existing";
    occupied.slots[0]!.signupDisplayName = "Existing";
    getSignupSheet.mockResolvedValue(occupied);
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({ payload: { input: "1" } }),
      ),
    ).rejects.toThrow(
      "An occupied slot needs explicit replacement confirmation.",
    );
    expect(executeAdd).not.toHaveBeenCalled();
    expect(mutateSignupSheet).not.toHaveBeenCalled();
  });

  it.each([
    ["own occupied plus open", false],
    ["all occupied by target", true],
  ])(
    "updates %s slots without opening a Discord add confirmation",
    async (_description, secondOccupied) => {
      const occupied = structuredClone(sheet);
      occupied.slots[0]!.signupUserId = "actor";
      occupied.slots[0]!.signupDisplayName = "Actor";
      if (secondOccupied) {
        occupied.slots[1]!.signupUserId = "actor";
        occupied.slots[1]!.signupDisplayName = "Actor";
      }
      getSignupSheet.mockResolvedValue(occupied);
      resolveAddTarget.mockResolvedValue({
        id: "actor",
        displayName: "A*ctor",
      });
      const channel = makeChannel("channel-visible");
      publishToChannel.mockResolvedValue({
        id: "sheet-message",
        channel,
      } as never);
      const { client } = makeClient([channel]);
      let saved: SignupSheet | undefined;
      mutateSignupSheet.mockImplementation(
        async (_guildId, _channelId, mutate) => {
          const next = structuredClone(occupied);
          const error = mutate(next);
          saved = next;
          return { sheet: next, error };
        },
      );

      await executeSignupOperation(
        client as never,
        operation({
          payload: { input: "1,2", char: "BR82", tbc: true },
        }),
      );

      expect(saved?.slots[0]).toMatchObject({
        signupUserId: "actor",
        charNote: "BR82",
        isTbc: true,
      });
      expect(saved?.slots[1]).toMatchObject({
        signupUserId: "actor",
        charNote: "BR82",
        isTbc: true,
      });
      expect(executeAdd).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["1 4", false],
    ["1 4", true],
    ["1 2Fast", false],
    ["1 2Fast", true],
  ])(
    "rejects whitespace-separated slot numbers %p (occupied: %p)",
    async (input, occupied) => {
      const current = structuredClone(sheet);
      if (occupied) {
        current.slots[0]!.signupUserId = "existing";
        current.slots[0]!.signupDisplayName = "Existing";
      }
      getSignupSheet.mockResolvedValue(current);
      const { client } = makeClient([makeChannel("channel-visible")]);

      await expect(
        executeSignupOperation(
          client as never,
          operation({ payload: { input } }),
        ),
      ).rejects.toThrow("Separate slot numbers with commas.");
      expect(resolveAddTarget).not.toHaveBeenCalled();
      expect(executeAdd).not.toHaveBeenCalled();
    },
  );

  it("guards a no-space member name on an occupied slot", async () => {
    const occupied = structuredClone(sheet);
    occupied.slots[0]!.signupUserId = "existing";
    occupied.slots[0]!.signupDisplayName = "Existing";
    getSignupSheet.mockResolvedValue(occupied);
    resolveAddTarget.mockResolvedValue({
      id: "target",
      displayName: "Target",
    });
    const { client } = makeClient([makeChannel("channel-visible")]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({ payload: { input: "1target" } }),
      ),
    ).rejects.toThrow(
      "An occupied slot needs explicit replacement confirmation.",
    );
    expect(executeAdd).not.toHaveBeenCalled();
  });

  it("leaves trailing-comma add input to the standard validator", async () => {
    const occupied = structuredClone(sheet);
    occupied.slots[0]!.signupUserId = "existing";
    occupied.slots[0]!.signupDisplayName = "Existing";
    getSignupSheet.mockResolvedValue(occupied);
    const { client } = makeClient([makeChannel("channel-visible")]);

    await executeSignupOperation(
      client as never,
      operation({ payload: { input: "1," } }),
    );

    expect(executeAdd).toHaveBeenCalledWith(expect.anything(), "1,", {
      char: null,
      tbc: false,
    });
  });

  it("rejects a mixed add when another requested slot is occupied", async () => {
    const occupied = structuredClone(sheet);
    occupied.slots[0]!.signupUserId = "actor";
    occupied.slots[0]!.signupDisplayName = "Actor";
    occupied.slots[1]!.signupUserId = "existing";
    occupied.slots[1]!.signupDisplayName = "Existing";
    getSignupSheet.mockResolvedValue(occupied);
    resolveAddTarget.mockResolvedValue({
      id: "actor",
      displayName: "A*ctor",
    });
    const { client } = makeClient([makeChannel("channel-visible")]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({ payload: { input: "1,2" } }),
      ),
    ).rejects.toThrow(
      "An occupied slot needs explicit replacement confirmation.",
    );
  });

  it("replaces an occupied slot when replaceOccupied is confirmed", async () => {
    const occupied = structuredClone(sheet);
    occupied.slots[0]!.signupUserId = "existing";
    occupied.slots[0]!.signupDisplayName = "Existing";
    getSignupSheet.mockResolvedValue(occupied);
    resolveAddTarget.mockResolvedValue({
      id: "target",
      displayName: "Target",
    });
    const channel = makeChannel("channel-visible");
    publishToChannel.mockResolvedValue({
      id: "sheet-message",
      channel,
    } as never);
    const { client } = makeClient([channel]);
    let saved: SignupSheet | undefined;
    mutateSignupSheet.mockImplementation(
      async (_guildId, _channelId, mutate) => {
        const next = structuredClone(occupied);
        const error = mutate(next);
        saved = next;
        return { sheet: next, error };
      },
    );

    await executeSignupOperation(
      client as never,
      operation({
        payload: {
          input: "1 <@target>",
          replaceOccupied: true,
        },
      }),
    );

    expect(saved?.slots[0]).toMatchObject({
      signupUserId: "target",
      signupDisplayName: "Target",
    });
    expect(executeAdd).not.toHaveBeenCalled();
  });

  it("authorizes setup channels before signup persistence", async () => {
    const hidden = makeChannel("channel-hidden", { visible: false });
    const { client } = makeClient([hidden]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({
          action: "setup",
          channelId: "channel-hidden",
          payload: {
            title: "Run",
            datetime: "TBD",
            partySizes: [2],
            serverTimezone: "GMT+8",
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(createSignupSheet).not.toHaveBeenCalled();
  });

  it("reports a setup conflict when a signup sheet already exists", async () => {
    const { client } = makeClient([makeChannel("channel-visible")]);
    createSignupSheet.mockResolvedValue(false);

    await expect(
      executeSignupOperation(
        client as never,
        operation({
          action: "setup",
          payload: {
            title: "Run",
            datetime: "TBD",
            partySizes: [2],
            serverTimezone: "GMT+8",
          },
        }),
      ),
    ).rejects.toThrow("A signup sheet already exists. Use the change action.");
    expect(publishToChannel).not.toHaveBeenCalled();
  });

  it("rejects disabled guilds at the signup bot boundary", async () => {
    const { client } = makeClient([]);
    await expect(
      executeSignupOperation(
        client as never,
        operation({ guildId: "other-guild" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(client.guilds.fetch).not.toHaveBeenCalled();
  });

  it("rejects managed signup changes from users outside the organizer and roster", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({
          actor: { ...actor, userId: "outsider", username: "outsider" },
          action: "change",
          payload: { title: "Changed" },
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mutateSignupSheet).not.toHaveBeenCalled();
  });

  it("allows an administrator to update guild settings outside static signup guilds", async () => {
    const { client } = makeClient([], { actorIsAdministrator: true });
    getGuildSettings.mockResolvedValue({
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await expect(
      executeGuildSettingsOperation(
        client as never,
        operation({
          type: "guild-settings",
          guildId: "settings-only-guild",
          actor: {
            ...actor,
            permissions: PermissionFlagsBits.Administrator.toString(),
          },
          payload: {},
        }),
      ),
    ).resolves.toEqual({ guildId: "settings-only-guild", updated: [] });
    expect(updateGuildSettings).toHaveBeenCalledWith(
      "settings-only-guild",
      expect.any(Function),
    );
  });

  it("allows the Discord guild owner to update guild settings", async () => {
    const { client } = makeClient([], { actorIsAdministrator: false });
    getGuildSettings.mockResolvedValue({
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await expect(
      executeGuildSettingsOperation(
        client as never,
        operation({
          type: "guild-settings",
          actor: { ...actor, userId: "owner", owner: true },
          payload: {},
        }),
      ),
    ).resolves.toMatchObject({ guildId: "signup-guild" });
  });

  it("rejects non-administrators from updating guild settings", async () => {
    const { client } = makeClient([], { actorIsAdministrator: false });

    await expect(
      executeGuildSettingsOperation(
        client as never,
        operation({ type: "guild-settings", payload: {} }),
      ),
    ).rejects.toMatchObject({
      message: "Administrator permission is required.",
      code: "FORBIDDEN",
    });
    expect(getGuildSettings).not.toHaveBeenCalled();
    expect(updateGuildSettings).not.toHaveBeenCalled();
  });

  it("rejects guild settings updates before initialization", async () => {
    const { client } = makeClient([]);
    getGuildSettings.mockResolvedValue(null);

    await expect(
      executeGuildSettingsOperation(
        client as never,
        operation({ type: "guild-settings", payload: {} }),
      ),
    ).rejects.toThrow("Guild settings are not initialized.");
  });

  it.each([
    ["non-string", 123, "payoutSheetChannelId must be a string or null."],
    ["cleared", null, "Clearing the payout channel is not supported safely."],
    ["non-forum", "channel-visible", "Select a forum channel."],
  ])("rejects a %s payout channel", async (_name, value, message) => {
    const { client } = makeClient([makeChannel("channel-visible")]);
    getGuildSettings.mockResolvedValue({
      payoutSheetChannelId: "existing-forum",
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await expect(
      executeGuildSettingsOperation(
        client as never,
        operation({
          type: "guild-settings",
          payload: { payoutSheetChannelId: value },
        }),
      ),
    ).rejects.toThrow(message);
  });

  it("persists a valid payout forum channel", async () => {
    const forum = makeChannel("forum", { type: 15 });
    const { client } = makeClient([forum]);
    getGuildSettings.mockResolvedValue({
      payoutSheetChannelId: null,
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await executeGuildSettingsOperation(
      client as never,
      operation({
        type: "guild-settings",
        payload: { payoutSheetChannelId: "forum" },
      }),
    );

    expect(updateGuildSettings).toHaveBeenCalled();
  });

  it.each([
    [
      "non-array cooldown values",
      { name: "Run", keywords: [], emoji: "x", maxAttempts: 1 },
      [],
    ],
    [
      "blank names",
      [{ name: " ", keywords: [], emoji: "x", maxAttempts: 1 }],
      [],
    ],
    [
      "zero attempts",
      [{ name: "Run", keywords: [], emoji: "x", maxAttempts: 0 }],
      [],
    ],
    [
      "non-string keywords",
      [{ name: "Run", keywords: [1], emoji: "x", maxAttempts: 1 }],
      [],
    ],
    [
      "duplicate names",
      [
        { name: "Run", keywords: [], emoji: "x", maxAttempts: 1 },
        { name: "Run", keywords: [], emoji: "y", maxAttempts: 2 },
      ],
      [],
    ],
  ])(
    "rejects %s in guild instance settings",
    async (_name, types, multipliers) => {
      const { client } = makeClient([]);
      getGuildSettings.mockResolvedValue({
        guildScheduleSource: {
          categoryIds: [],
          scheduleTextChannelIds: [],
          excludedChannelIds: [],
          roleRestrictedChannels: {},
        },
        cooldownInstanceTypes: [],
        multiplierInstanceTypes: [],
        guildIcons: {},
      });

      await expect(
        executeGuildSettingsOperation(
          client as never,
          operation({
            type: "guild-settings",
            actor: {
              ...actor,
              permissions: PermissionFlagsBits.Administrator.toString(),
            },
            payload: {
              cooldownInstanceTypes: types,
              multiplierInstanceTypes: multipliers,
            },
          }),
        ),
      ).rejects.toThrow();
      expect(updateGuildSettings).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "unconfigured", multipliers: ["Missing"] },
    { label: "duplicate", multipliers: ["Run", "Run"] },
    { label: "blank", multipliers: [" "] },
  ])("rejects $label multiplier types", async ({ multipliers }) => {
    const { client } = makeClient([]);
    getGuildSettings.mockResolvedValue({
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [
        { name: "Run", keywords: [], emoji: "x", maxAttempts: 1 },
      ],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await expect(
      executeGuildSettingsOperation(
        client as never,
        operation({
          type: "guild-settings",
          actor: {
            ...actor,
            permissions: PermissionFlagsBits.Administrator.toString(),
          },
          payload: { multiplierInstanceTypes: multipliers },
        }),
      ),
    ).rejects.toThrow("Every multiplier type must be configured.");
  });

  it("rejects cooldown removal when a configured multiplier still depends on it", async () => {
    const { client } = makeClient([]);
    getGuildSettings.mockResolvedValue({
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [
        { name: "Run", keywords: [], emoji: "x", maxAttempts: 1 },
      ],
      multiplierInstanceTypes: ["Run"],
      guildIcons: {},
    });

    await expect(
      executeGuildSettingsOperation(
        client as never,
        operation({
          type: "guild-settings",
          actor: {
            ...actor,
            permissions: PermissionFlagsBits.Administrator.toString(),
          },
          payload: { cooldownInstanceTypes: [] },
        }),
      ),
    ).rejects.toThrow("Every multiplier type must be configured.");
  });

  it("persists valid instance settings", async () => {
    const { client } = makeClient([]);
    const instanceTypes = [
      { name: "Run", keywords: ["run"], emoji: "x", maxAttempts: 1 },
    ];
    getGuildSettings.mockResolvedValue({
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await executeGuildSettingsOperation(
      client as never,
      operation({
        type: "guild-settings",
        actor: {
          ...actor,
          permissions: PermissionFlagsBits.Administrator.toString(),
        },
        payload: {
          cooldownInstanceTypes: instanceTypes,
          multiplierInstanceTypes: ["Run"],
        },
      }),
    );

    expect(updateGuildSettings).toHaveBeenCalledWith(
      "signup-guild",
      expect.any(Function),
    );
  });

  it("validates and publishes newly added schedule channels", async () => {
    const channel = makeChannel("schedule-channel");
    const { client, guild } = makeClient([channel]);
    getGuildSettings.mockResolvedValue({
      guildScheduleSource: {
        categoryIds: [],
        scheduleTextChannelIds: [],
        excludedChannelIds: [],
        roleRestrictedChannels: {},
      },
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await executeGuildSettingsOperation(
      client as never,
      operation({
        type: "guild-settings",
        actor: {
          ...actor,
          permissions: PermissionFlagsBits.Administrator.toString(),
        },
        payload: {
          guildScheduleSource: { scheduleTextChannelIds: ["schedule-channel"] },
        },
      }),
    );

    expect(guild.channels.fetch).toHaveBeenCalledWith();
    expect(guild.channels.fetch).toHaveBeenCalledWith("schedule-channel");
    expect(publishGuildScheduleAnnouncement).toHaveBeenCalledWith(
      guild as never,
      ["schedule-channel"],
      [],
      [],
      {},
      expect.objectContaining({ guildId: "signup-guild" }),
    );
  });

  it("does not republish unchanged schedule source values", async () => {
    const source = {
      categoryIds: [],
      scheduleTextChannelIds: [],
      excludedChannelIds: [],
      roleRestrictedChannels: {},
    };
    const { client } = makeClient([]);
    getGuildSettings.mockResolvedValue({
      guildScheduleSource: source,
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
      guildIcons: {},
    });

    await executeGuildSettingsOperation(
      client as never,
      operation({
        type: "guild-settings",
        actor: {
          ...actor,
          permissions: PermissionFlagsBits.Administrator.toString(),
        },
        payload: { guildScheduleSource: structuredClone(source) },
      }),
    );
    expect(publishGuildScheduleAnnouncement).not.toHaveBeenCalled();
  });

  it("applies managed schedule actions and clears the roster on next", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);
    const scheduled = structuredClone(sheet);
    scheduled.timestamp = 1_800_000_000;
    scheduled.slots[0]!.signupUserId = "actor";
    scheduled.slots[0]!.signupDisplayName = "Actor";
    scheduled.reserves = [
      {
        userId: "target",
        displayName: "Target",
        charNote: null,
        isTbc: false,
      },
    ];
    getSignupSheet.mockResolvedValue(scheduled);
    publishToChannel.mockResolvedValue({
      id: "sheet-message",
      channel,
    } as never);
    let saved: SignupSheet | undefined;
    mutateSignupSheet.mockImplementation(
      async (_guildId, _channelId, mutate) => {
        const next = structuredClone(scheduled);
        const error = mutate(next);
        saved = next;
        return { sheet: next, error };
      },
    );

    await executeSignupOperation(
      client as never,
      operation({ action: "sdt", payload: { datetime: "TBD" } }),
    );
    expect(saved).toMatchObject({ timestamp: null, scheduleTimezone: null });

    await executeSignupOperation(
      client as never,
      operation({ action: "postpone", payload: { value: "2 mins" } }),
    );
    expect(saved?.timestamp).toBe(1_800_000_120);

    await executeSignupOperation(
      client as never,
      operation({ action: "gonow", payload: {} }),
    );
    expect(saved?.timestamp).toBeGreaterThan(1_700_000_000);

    await executeSignupOperation(
      client as never,
      operation({ action: "next", payload: { value: "1 hour" } }),
    );
    expect(saved?.timestamp).toBe(1_800_003_600);
    expect(saved?.slots[0]).toMatchObject({
      signupUserId: null,
      signupDisplayName: null,
      isTbc: false,
    });
    expect(saved?.reserves).toEqual([]);
  });

  it("reports invalid managed schedule values before persistence", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({ action: "sdt", payload: { datetime: "tomorrow-ish" } }),
      ),
    ).rejects.toThrow("Use date/time format");
    await expect(
      executeSignupOperation(
        client as never,
        operation({ action: "postpone", payload: { value: "soon" } }),
      ),
    ).rejects.toThrow("Invalid time shift.");
  });

  it.each([
    [{ title: " " }, "The run title cannot be empty."],
    [{ serverTimezone: "nope" }, "Invalid server timezone."],
    [{ partySizes: [0] }, "partySizes must contain positive integers."],
    [
      { instanceType: 1 },
      "instanceType must be a string, string array, or null.",
    ],
    [
      { instanceType: "Missing" },
      "An instance type is not configured for this guild.",
    ],
  ])("rejects invalid managed change payload %p", async (payload, message) => {
    const { client } = makeClient([makeChannel("channel-visible")]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({ action: "change", payload }),
      ),
    ).rejects.toThrow(message as string);
    expect(publishToChannel).not.toHaveBeenCalled();
  });

  it("rejects shrinking party sizes over occupied slots", async () => {
    const occupied = structuredClone(sheet);
    occupied.slots[1]!.signupUserId = "actor";
    occupied.slots[1]!.signupDisplayName = "Actor";
    getSignupSheet.mockResolvedValue(occupied);
    mutateSignupSheet.mockImplementation(
      async (_guildId, _channelId, mutate) => {
        const next = structuredClone(occupied);
        const error = mutate(next);
        return { sheet: next, error };
      },
    );
    const { client } = makeClient([makeChannel("channel-visible")]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({ action: "change", payload: { partySizes: [1] } }),
      ),
    ).rejects.toThrow("Cannot shrink party sizes over occupied slots.");
  });

  it("resolves a swapped organizer from Discord instead of trusting identity payload", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);
    let saved: SignupSheet | undefined;
    mutateSignupSheet.mockImplementation(
      async (_guildId, _channelId, mutate) => {
        const next = structuredClone(sheet);
        mutate(next);
        saved = next;
        return { sheet: next, error: null };
      },
    );
    publishToChannel.mockImplementation(
      async () =>
        ({
          id: "sheet-message",
          channel,
        }) as never,
    );

    await executeSignupOperation(
      client as never,
      operation({
        action: "swaporganizer",
        payload: {
          userId: "target",
          displayName: "Spoofed Name",
          avatarUrl: "https://spoof.invalid/avatar.png",
        },
      }),
    );

    expect(saved).toMatchObject({
      organizerId: "target",
      organizerName: "Target",
      organizerAvatarUrl: "https://cdn.invalid/target.png",
    });
    expect(channel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("A\\*ctor"),
      }),
    );
  });

  it("rejects an empty title update", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);

    await expect(
      executeSignupOperation(
        client as never,
        operation({
          action: "change",
          payload: { title: "   " },
        }),
      ),
    ).rejects.toThrow("The run title cannot be empty.");
    expect(publishToChannel).not.toHaveBeenCalled();
  });
});
