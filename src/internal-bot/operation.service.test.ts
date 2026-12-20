import { MessageFlags, PermissionFlagsBits } from "discord.js";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { SignupSheet } from "../types/signup-sheet.js";
import type { BotOperationRequest } from "./types.js";

const executeAdd = jest.fn();
const resolveAddTarget = jest.fn();
const getSignupSheet = jest.fn();
const mutateSignupSheet = jest.fn();
const createSignupSheet = jest.fn();
const updateGuildSettings = jest.fn();
const getGuildSettings = jest.fn();
const publishToChannel = jest.fn();
const publishGuildScheduleAnnouncement = jest.fn();
const refreshGuildScheduleAfterSignupSave = jest.fn();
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
  executeCharNote: jest.fn(),
  executeRemove: jest.fn(),
  executeRemoveCharNote: jest.fn(),
  executeRemoveTbc: jest.fn(),
  executeSwap: jest.fn(),
  executeTbc: jest.fn(),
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
const makeChannel = (
  id: string,
  options: {
    visible?: boolean;
    thread?: boolean;
    parent?: ReturnType<typeof makeChannel>;
  } = {},
) => {
  const send = jest.fn(async () => ({ id: `${id}-message`, channel: null }));
  const channel = {
    id,
    type: options.thread ? 11 : 0,
    parentId: options.thread ? options.parent?.id ?? "parent" : null,
    parent: options.parent ?? null,
    send,
    isTextBased: () => true,
    isThread: () => options.thread ?? false,
    permissionsFor: jest.fn(() => permissionSet(options.visible)),
  };
  return channel;
};
const makeClient = (
  channels: ReturnType<typeof makeChannel>[],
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
    channels: { fetch: jest.fn(async (id: string) => channelById.get(id) ?? null) },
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

  it("filters inaccessible channels and checks a thread parent", async () => {
    const visible = makeChannel("visible");
    const hidden = makeChannel("hidden", { visible: false });
    const parent = makeChannel("parent", { visible: false });
    const thread = makeChannel("thread", { thread: true, parent });
    const { client, guild } = makeClient([visible, hidden, thread, parent]);

    const result = await filterAccessibleSignupSheetChannels(
      client as never,
      "signup-guild",
      "actor",
      ["visible", "hidden", "thread"],
    );

    expect(result).toEqual(["visible"]);
    expect(guild.members.fetch).toHaveBeenCalledWith("actor");
  });

  it("rejects a hidden channel before creating an interaction", async () => {
    const hidden = makeChannel("channel-hidden", { visible: false });
    const { client } = makeClient([hidden]);

    await expect(getInteractionContext(
      client as never,
      operation({ channelId: "channel-hidden" }),
    )).rejects.toMatchObject({ code: "FORBIDDEN" });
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

    await expect(executeSignupOperation(
      client as never,
      operation({ payload: { input: "nope" } }),
    )).rejects.toThrow("These slot numbers do not exist: nope.");
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("rejects stale signup sheet revisions", async () => {
    const { client } = makeClient([makeChannel("channel-visible")]);

    await expect(executeSignupOperation(
      client as never,
      operation({ expectedUpdatedAt: "stale-revision" }),
    )).rejects.toThrow("The signup sheet changed.");
    expect(executeAdd).not.toHaveBeenCalled();
  });

  it("rejects an occupied add without explicit replacement confirmation", async () => {
    const occupied = structuredClone(sheet);
    occupied.slots[0]!.signupUserId = "existing";
    occupied.slots[0]!.signupDisplayName = "Existing";
    getSignupSheet.mockResolvedValue(occupied);
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);

    await expect(executeSignupOperation(
      client as never,
      operation({ payload: { input: "1" } }),
    )).rejects.toThrow(
      "An occupied slot needs explicit replacement confirmation.",
    );
    expect(executeAdd).not.toHaveBeenCalled();
    expect(mutateSignupSheet).not.toHaveBeenCalled();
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
    });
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

    await expect(executeSignupOperation(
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
    )).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(createSignupSheet).not.toHaveBeenCalled();
  });

  it("reports a setup conflict when a signup sheet already exists", async () => {
    const { client } = makeClient([makeChannel("channel-visible")]);
    createSignupSheet.mockResolvedValue(false);

    await expect(executeSignupOperation(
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
    )).rejects.toThrow(
      "A signup sheet already exists. Use the change action.",
    );
    expect(publishToChannel).not.toHaveBeenCalled();
  });

  it("rejects disabled guilds at the signup bot boundary", async () => {
    const { client } = makeClient([]);
    await expect(executeSignupOperation(
      client as never,
      operation({ guildId: "other-guild" }),
    )).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(client.guilds.fetch).not.toHaveBeenCalled();
  });

  it("rejects managed signup changes from users outside the organizer and roster", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);

    await expect(executeSignupOperation(
      client as never,
      operation({
        actor: { ...actor, userId: "outsider", username: "outsider" },
        action: "change",
        payload: { title: "Changed" },
      }),
    )).rejects.toMatchObject({ code: "FORBIDDEN" });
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

    await expect(executeGuildSettingsOperation(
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
    )).resolves.toEqual({ guildId: "settings-only-guild", updated: [] });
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

    await expect(executeGuildSettingsOperation(
      client as never,
      operation({
        type: "guild-settings",
        actor: { ...actor, userId: "owner", owner: true },
        payload: {},
      }),
    )).resolves.toMatchObject({ guildId: "signup-guild" });
  });

  it("rejects non-administrators from updating guild settings", async () => {
    const { client } = makeClient([], { actorIsAdministrator: false });

    await expect(executeGuildSettingsOperation(
      client as never,
      operation({ type: "guild-settings", payload: {} }),
    )).rejects.toMatchObject({
      message: "Administrator permission is required.",
      code: "FORBIDDEN",
    });
    expect(getGuildSettings).not.toHaveBeenCalled();
    expect(updateGuildSettings).not.toHaveBeenCalled();
  });

  it.each([
    [
      "zero attempts",
      [{ name: "Run", keywords: [], emoji: "x", maxAttempts: 0 }],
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
  ])("rejects %s in guild instance settings", async (_name, types, multipliers) => {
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

    await expect(executeGuildSettingsOperation(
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
    )).rejects.toThrow();
    expect(updateGuildSettings).not.toHaveBeenCalled();
  });

  it("rejects multiplier types that are not configured", async () => {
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

    await expect(executeGuildSettingsOperation(
      client as never,
      operation({
        type: "guild-settings",
        actor: {
          ...actor,
          permissions: PermissionFlagsBits.Administrator.toString(),
        },
        payload: { multiplierInstanceTypes: ["Missing"] },
      }),
    )).rejects.toThrow("Every multiplier type must be configured.");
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
    publishToChannel.mockImplementation(async () => ({
      id: "sheet-message",
      channel,
    }));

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
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("A\\*ctor"),
    }));
  });

  it("rejects an empty title update", async () => {
    const channel = makeChannel("channel-visible");
    const { client } = makeClient([channel]);

    await expect(executeSignupOperation(
      client as never,
      operation({
        action: "change",
        payload: { title: "   " },
      }),
    )).rejects.toThrow("The run title cannot be empty.");
    expect(publishToChannel).not.toHaveBeenCalled();
  });
});
