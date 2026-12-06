import { describe, expect, it, jest, afterEach } from "@jest/globals";
import { ChannelType, MessageFlags, PermissionFlagsBits } from "discord.js";
import type {
  DiscordSettings,
  GuildSettings,
} from "../types/discord-settings.js";

const updateGuildScheduleSource =
  jest.fn<
    (
      guildId: string,
      update: (source: GuildSettings["guildScheduleSource"]) => void,
    ) => Promise<void>
  >();
const publishGuildScheduleAnnouncement = jest.fn();
const updateGuildPayoutChannel =
  jest.fn<
    typeof import("../services/guild-settings.service.js").updateGuildPayoutChannel
  >();
const updateGuildCooldownSettings =
  jest.fn<
    (
      guildId: string,
      update: (
        settings: Pick<
          GuildSettings,
          "cooldownInstanceTypes" | "multiplierInstanceTypes"
        >,
      ) => void,
    ) => Promise<void>
  >();
const DISCORD_SETTINGS: DiscordSettings = {
  payoutGuildIds: [],
  payoutToPingId: "",
  payoutToPingTag: "",
  guildScheduleBotIds: [],
  guildIcons: { DEV: {}, PROD: {} },
  guildScheduleSourceByGuild: {},
  cooldownInstanceTypesByGuild: {},
  multiplierInstanceTypesByGuild: {},
};

jest.unstable_mockModule("../services/guild-settings.service.js", () => ({
  updateGuildScheduleSource,
  updateGuildCooldownSettings,
  updateGuildPayoutChannel,
}));
jest.unstable_mockModule(
  "../services/guild-schedule-announcement.service.js",
  () => ({ publishGuildScheduleAnnouncement }),
);
jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS,
}));

const { guildSettingCommand } = await import("./guildsetting.command.js");

afterEach(() => {
  Object.assign(DISCORD_SETTINGS, {
    payoutGuildIds: [],
    cooldownInstanceTypesByGuild: {},
    multiplierInstanceTypesByGuild: {},
  });
});

const source: GuildSettings["guildScheduleSource"] = {
  categoryIds: [],
  excludedChannelIds: [],
  roleRestrictedChannels: {},
  scheduleTextChannelIds: [],
};
const mutableGuildScheduleSources =
  DISCORD_SETTINGS.guildScheduleSourceByGuild as unknown as Record<
    string,
    GuildSettings["guildScheduleSource"]
  >;
const guild = {
  name: "Test Guild",
  iconURL: jest.fn().mockReturnValue(null),
  channels: {
    cache: new Map([
      [
        "100000000000000001",
        {
          id: "100000000000000001",
          name: "run-signups",
          type: ChannelType.GuildCategory,
        },
      ],
      [
        "100000000000000002",
        {
          id: "100000000000000002",
          name: "schedule",
          type: ChannelType.GuildText,
        },
      ],
      [
        "100000000000000003",
        {
          id: "100000000000000003",
          name: "private-run",
          type: ChannelType.GuildText,
        },
      ],
    ]),
    fetch:
      jest.fn<
        (
          id?: string,
        ) => Promise<
          | Map<string, { id: string; name: string; type: ChannelType }>
          | { id: string; type: ChannelType }
        >
      >(),
  },
  roles: {
    cache: new Map([
      ["100000000000000004", { id: "100000000000000004", name: "Elite" }],
    ]),
    fetch: jest.fn(),
  },
};
guild.channels.fetch.mockImplementation(async () => guild.channels.cache);
guild.roles.fetch.mockImplementation(async () => guild.roles.cache);

const createInteraction = (
  subcommand: string,
  value: string,
  subcommandGroup: string | null = "set",
  isAdministrator = true,
  optionValues: Record<string, string> = {},
) => ({
  guildId: "guild-id",
  guild,
  user: {
    id: "user-id",
    username: "admin",
    tag: "admin#0001",
    displayName: "Admin",
    displayAvatarURL: jest.fn().mockReturnValue("avatar-url"),
  },
  memberPermissions: {
    has: jest.fn().mockReturnValue(isAdministrator),
  },
  options: {
    getSubcommand: jest.fn().mockReturnValue(subcommand),
    getSubcommandGroup: jest.fn().mockReturnValue(subcommandGroup),
    getString: jest.fn((name: string) =>
      name === "initials"
        ? (optionValues[name] ?? null)
        : (optionValues[name] ?? value),
    ),
    getChannel: jest.fn((_name: string, _required?: boolean) => ({
      id: value,
    })),
  },
  reply: jest.fn(),
});

describe("guild setting command", () => {
  it("rejects settings changes outside a guild", async () => {
    const interaction = {
      ...createInteraction("show", "", null),
      guildId: null,
      guild: null,
    };
    await guildSettingCommand.execute(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Guild settings can only be changed in a server.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("clears configured cooldown instance types", async () => {
    const settings = {
      cooldownInstanceTypes: [
        { name: "Run", keywords: [], emoji: "x", maxAttempts: 1 },
      ],
      multiplierInstanceTypes: [] as string[],
    };
    updateGuildCooldownSettings.mockImplementation(async (_guildId, update) =>
      update(settings),
    );
    const interaction = createInteraction(
      "cooldown-instance-types",
      "",
      "clear",
    );
    await guildSettingCommand.execute(interaction as never);
    expect(settings.cooldownInstanceTypes).toEqual([]);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Guild cooldown setting cleared." }),
    );
  });

  it("rejects a multiplier type that has not been configured", async () => {
    const settings = { cooldownInstanceTypes: [], multiplierInstanceTypes: [] };
    updateGuildCooldownSettings.mockImplementation(async (_guildId, update) =>
      update(settings),
    );
    const interaction = createInteraction(
      "multiplier-instance-types",
      "Missing",
    );
    await guildSettingCommand.execute(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Every multiplier type must be a configured instance type.",
      }),
    );
  });

  it("does not announce a schedule channel that was already configured", async () => {
    mutableGuildScheduleSources["guild-id"] = {
      categoryIds: [],
      scheduleTextChannelIds: ["100000000000000002"],
      excludedChannelIds: [],
      roleRestrictedChannels: {},
    };
    updateGuildScheduleSource.mockImplementation(async (_guildId, update) =>
      update(source),
    );
    publishGuildScheduleAnnouncement.mockClear();
    try {
      await guildSettingCommand.execute(
        createInteraction("schedule-channels", "#schedule") as never,
      );
      expect(publishGuildScheduleAnnouncement).not.toHaveBeenCalled();
    } finally {
      delete mutableGuildScheduleSources["guild-id"];
    }
  });
  it.each([
    [
      { name: " ", emoji: "x", keywords: "CR", maxattempts: "1" },
      "Name and emoji cannot be empty",
    ],
    [
      { name: "Run", emoji: " ", keywords: "CR", maxattempts: "1" },
      "Name and emoji cannot be empty",
    ],
    [
      { name: "Run", emoji: "x", keywords: "CR", maxattempts: "-1" },
      "non-negative integer",
    ],
    [
      { name: "Run", emoji: "x", keywords: "CR", maxattempts: "1.5" },
      "non-negative integer",
    ],
  ])("rejects invalid cooldown type metadata", async (options, message) => {
    const interaction = createInteraction(
      "cooldown-instance-types",
      "Run",
      "set",
      true,
      options,
    );
    await guildSettingCommand.execute(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(message),
        flags: MessageFlags.Ephemeral,
      }),
    );
  });

  it.each([
    "#missing=@Elite",
    "#private-run=@Missing",
    "#private-run=@Elite=extra",
    "#private-run=",
  ])("rejects invalid restricted-channel mapping %s", async (value) => {
    const interaction = createInteraction("role-restricted-channels", value);
    await guildSettingCommand.execute(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Could not resolve"),
        flags: MessageFlags.Ephemeral,
      }),
    );
  });

  it("reports unresolved channels and does not apply the channel list", async () => {
    const interaction = createInteraction("tracked-category", "#missing");
    const calls = updateGuildScheduleSource.mock.calls.length;
    await guildSettingCommand.execute(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Could not resolve: #missing" }),
    );
    expect(updateGuildScheduleSource).toHaveBeenCalledTimes(calls);
  });
  it("offers a forum-only Discord channel picker", () => {
    const set = guildSettingCommand.data
      .toJSON()
      .options?.find((option) => option.name === "set");
    expect(set).toMatchObject({
      options: expect.arrayContaining([
        expect.objectContaining({
          name: "payout-channel-id",
          options: [
            {
              name: "channel",
              description: "Forum channel in this server",
              type: 7,
              required: true,
              channel_types: [ChannelType.GuildForum],
            },
          ],
        }),
      ]),
    });
  });

  it("sets a selected payout forum for payout-enabled guilds", async () => {
    DISCORD_SETTINGS.payoutGuildIds = ["guild-id"];
    guild.channels.fetch.mockResolvedValueOnce({
      id: "123",
      type: ChannelType.GuildForum,
    });
    const interaction = createInteraction("payout-channel-id", "123");
    await guildSettingCommand.execute(interaction as never);
    expect(interaction.options.getChannel).toHaveBeenCalledWith(
      "channel",
      true,
    );
    expect(interaction.options.getString).not.toHaveBeenCalled();
    expect(updateGuildPayoutChannel).toHaveBeenCalledWith("guild-id", "123");
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Payout forum channel set to <#123>.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    ChannelType.GuildText,
    ChannelType.GuildVoice,
    ChannelType.GuildCategory,
  ])("rejects non-forum payout channels of type %s", async (type) => {
    DISCORD_SETTINGS.payoutGuildIds = ["guild-id"];
    guild.channels.fetch.mockResolvedValueOnce({ id: "123", type });
    const interaction = createInteraction("payout-channel-id", "123");
    await guildSettingCommand.execute(interaction as never);
    expect(updateGuildPayoutChannel).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Select a forum channel in this server.",
      }),
    );
  });

  it("rejects payout settings outside payout-enabled guilds", async () => {
    const interaction = createInteraction("payout-channel-id", "123");
    await guildSettingCommand.execute(interaction as never);
    expect(updateGuildPayoutChannel).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("payout-enabled"),
      }),
    );
  });

  it("rejects payout settings from non-administrators", async () => {
    DISCORD_SETTINGS.payoutGuildIds = ["guild-id"];
    const interaction = createInteraction(
      "payout-channel-id",
      "123",
      "set",
      false,
    );
    await guildSettingCommand.execute(interaction as never);
    expect(updateGuildPayoutChannel).not.toHaveBeenCalled();
  });

  it("rejects an unknown or inaccessible selected payout forum", async () => {
    DISCORD_SETTINGS.payoutGuildIds = ["guild-id"];
    guild.channels.fetch.mockRejectedValueOnce(new Error("Unknown channel"));
    const interaction = createInteraction("payout-channel-id", "123");
    await guildSettingCommand.execute(interaction as never);
    expect(updateGuildPayoutChannel).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Select a forum channel in this server.",
      }),
    );
  });

  it("sets tracked categories from channel links and names", async () => {
    updateGuildScheduleSource.mockImplementation(
      async (_guildId, update: (value: typeof source) => void) =>
        update(source),
    );
    const interaction = createInteraction(
      "tracked-category",
      "https://discord.com/channels/100000000000000000/100000000000000001, #run-signups",
    );

    await guildSettingCommand.execute(interaction as never);

    expect(source.categoryIds).toEqual(["100000000000000001"]);
    expect(updateGuildScheduleSource).toHaveBeenCalledWith(
      "guild-id",
      expect.any(Function),
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Guild schedule setting updated.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("sets tracked categories from a raw category ID", async () => {
    updateGuildScheduleSource.mockImplementation(
      async (_guildId, update: (value: typeof source) => void) =>
        update(source),
    );
    const interaction = createInteraction(
      "tracked-category",
      "100000000000000001",
    );

    await guildSettingCommand.execute(interaction as never);

    expect(source.categoryIds).toEqual(["100000000000000001"]);
  });

  it("sets role-restricted channel mappings from channel and role mentions", async () => {
    updateGuildScheduleSource.mockImplementation(
      async (_guildId, update: (value: typeof source) => void) =>
        update(source),
    );
    const interaction = createInteraction(
      "role-restricted-channels",
      "#private-run=<@&100000000000000004>",
    );

    await guildSettingCommand.execute(interaction as never);

    expect(source.roleRestrictedChannels).toEqual({
      "100000000000000003": "100000000000000004",
    });
  });

  it("publishes an embed to newly added schedule channels", async () => {
    updateGuildScheduleSource.mockImplementation(
      async (_guildId, update: (value: typeof source) => void) => {
        source.scheduleTextChannelIds = ["100000000000000002"];
        update(source);
      },
    );
    const interaction = createInteraction("schedule-channels", "#schedule");

    await guildSettingCommand.execute(interaction as never);

    expect(publishGuildScheduleAnnouncement).toHaveBeenCalledWith(
      guild,
      ["100000000000000002"],
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it.each([
    { initials: " CR ", expected: "CR" },
    { initials: undefined, expected: undefined },
    { initials: " ", expected: undefined },
  ])(
    "stores optional initials ($initials) when creating an instance type",
    async ({ initials, expected }) => {
      const settings: Pick<
        GuildSettings,
        "cooldownInstanceTypes" | "multiplierInstanceTypes"
      > = {
        cooldownInstanceTypes: [],
        multiplierInstanceTypes: [],
      };
      updateGuildCooldownSettings.mockImplementation(async (_guildId, update) =>
        update(settings),
      );
      const options: Record<string, string> = {
        name: "Custom Run",
        keywords: "CR, Custom Run",
        maxattempts: "2",
        emoji: "x",
      };
      if (initials !== undefined) options.initials = initials;
      await guildSettingCommand.execute(
        createInteraction(
          "cooldown-instance-types",
          "Custom Run",
          "set",
          true,
          options,
        ) as never,
      );
      expect(settings.cooldownInstanceTypes[0]?.initials).toBe(expected);
      if (expected === undefined) {
        expect(settings.cooldownInstanceTypes[0]).not.toHaveProperty(
          "initials",
        );
      }
    },
  );

  it.each([
    { initials: undefined, expected: "OLD" },
    { initials: "NEW", expected: "NEW" },
  ])(
    "preserves or updates existing initials ($initials)",
    async ({ initials, expected }) => {
      const settings: Pick<
        GuildSettings,
        "cooldownInstanceTypes" | "multiplierInstanceTypes"
      > = {
        cooldownInstanceTypes: [
          {
            name: "Custom Run",
            initials: "OLD",
            keywords: ["CR"],
            maxAttempts: 1,
            emoji: "x",
          },
        ],
        multiplierInstanceTypes: [],
      };
      updateGuildCooldownSettings.mockImplementation(async (_guildId, update) =>
        update(settings),
      );
      const options: Record<string, string> = {
        name: "Custom Run",
        keywords: "CR",
        maxattempts: "2",
        emoji: "x",
      };
      if (initials !== undefined) options.initials = initials;
      await guildSettingCommand.execute(
        createInteraction(
          "cooldown-instance-types",
          "Custom Run",
          "set",
          true,
          options,
        ) as never,
      );
      expect(settings.cooldownInstanceTypes).toHaveLength(1);
      expect(settings.cooldownInstanceTypes[0]?.initials).toBe(expected);
    },
  );

  it("registers initials as an optional string option", () => {
    const set = guildSettingCommand.data
      .toJSON()
      .options?.find((option) => option.name === "set");
    expect(set).toMatchObject({
      options: expect.arrayContaining([
        expect.objectContaining({
          name: "cooldown-instance-types",
          options: expect.arrayContaining([
            expect.objectContaining({
              name: "initials",
              type: 3,
              required: false,
            }),
          ]),
        }),
      ]),
    });
  });

  it("shows configured instance initials in the guild settings summary", async () => {
    Object.assign(DISCORD_SETTINGS.cooldownInstanceTypesByGuild, {
      "guild-id": [
        {
          name: "Custom Run",
          initials: "CR",
          keywords: ["CR"],
          emoji: "x",
          maxAttempts: 2,
        },
      ],
    });
    const interaction = createInteraction("show", "", null);
    await guildSettingCommand.execute(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Custom Run (CR) (max 2)"),
      }),
    );
  });

  it("shows channel IDs, restrictions, and multipliers in the settings summary", async () => {
    mutableGuildScheduleSources["guild-id"] = {
      categoryIds: ["missing-category"],
      scheduleTextChannelIds: ["100000000000000002"],
      excludedChannelIds: ["100000000000000003"],
      roleRestrictedChannels: { "100000000000000003": "100000000000000004" },
    };
    Object.assign(DISCORD_SETTINGS.multiplierInstanceTypesByGuild, {
      "guild-id": ["Tower"],
    });
    const interaction = createInteraction("show", "", null);
    try {
      await guildSettingCommand.execute(interaction as never);
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("<#missing-category>"),
        }),
      );
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining(
            "<#100000000000000003> -> <@&100000000000000004>",
          ),
        }),
      );
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining(
            "Multiplier instance types:** Tower",
          ),
        }),
      );
    } finally {
      delete mutableGuildScheduleSources["guild-id"];
    }
  });

  it("shows all categories when announcement channels exist without tracked categories", async () => {
    mutableGuildScheduleSources["guild-id"] = {
      categoryIds: [],
      scheduleTextChannelIds: ["100000000000000002"],
      excludedChannelIds: [],
      roleRestrictedChannels: {},
    };
    const interaction = createInteraction("show", "", null);
    try {
      await guildSettingCommand.execute(interaction as never);
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining(
            "Tracked categories:** All categories",
          ),
        }),
      );
    } finally {
      delete mutableGuildScheduleSources["guild-id"];
    }
  });

  it("sets one cooldown instance type from separate string options", async () => {
    updateGuildCooldownSettings.mockImplementation(
      async (
        _guildId,
        update: (
          value: Pick<
            GuildSettings,
            "cooldownInstanceTypes" | "multiplierInstanceTypes"
          >,
        ) => void,
      ) =>
        update({
          cooldownInstanceTypes: [],
          multiplierInstanceTypes: [],
        }),
    );
    const interaction = createInteraction(
      "cooldown-instance-types",
      "Custom Run",
      "set",
      true,
      {
        name: "Custom Run",
        keywords: "CR, Custom Run",
        maxattempts: "2",
        emoji: "✨",
      },
    );

    await guildSettingCommand.execute(interaction as never);

    expect(updateGuildCooldownSettings).toHaveBeenCalledWith(
      "guild-id",
      expect.any(Function),
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Guild cooldown setting updated.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("rejects aliases with punctuation before two alphanumeric characters", async () => {
    const interaction = createInteraction(
      "cooldown-instance-types",
      "Custom Run",
      "set",
      true,
      {
        name: "Custom Run",
        keywords: "E-C",
        maxattempts: "2",
        emoji: "✨",
      },
    );

    await guildSettingCommand.execute(interaction as never);
    expect(updateGuildCooldownSettings).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          "Aliases with punctuation must have at least two letters or numbers before the punctuation.",
      }),
    );
  });

  it("updates an existing cooldown instance type instead of erroring on a duplicate name", async () => {
    Object.assign(DISCORD_SETTINGS.cooldownInstanceTypesByGuild, {
      "guild-id": [
        { name: "Custom Run", keywords: ["CR"], maxAttempts: 1, emoji: "🌀" },
      ],
    });
    let savedTypes: GuildSettings["cooldownInstanceTypes"] = [];
    updateGuildCooldownSettings.mockImplementation(
      async (
        _guildId,
        update: (
          value: Pick<
            GuildSettings,
            "cooldownInstanceTypes" | "multiplierInstanceTypes"
          >,
        ) => void,
      ) => {
        const settings = {
          cooldownInstanceTypes: [],
          multiplierInstanceTypes: [],
        };
        update(settings);
        savedTypes = settings.cooldownInstanceTypes;
      },
    );
    const interaction = createInteraction(
      "cooldown-instance-types",
      "Custom Run",
      "set",
      true,
      {
        name: "Custom Run",
        keywords: "CR, Custom Run",
        maxattempts: "2",
        emoji: "✨",
      },
    );

    await guildSettingCommand.execute(interaction as never);

    expect(savedTypes).toEqual([
      {
        name: "Custom Run",
        keywords: ["CR", "Custom Run"],
        maxAttempts: 2,
        emoji: "✨",
      },
    ]);
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Guild cooldown setting updated.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("removes a single cooldown instance type by name", async () => {
    Object.assign(DISCORD_SETTINGS.cooldownInstanceTypesByGuild, {
      "guild-id": [
        { name: "Custom Run", keywords: ["CR"], maxAttempts: 1, emoji: "🌀" },
      ],
    });
    let savedSettings: Pick<
      GuildSettings,
      "cooldownInstanceTypes" | "multiplierInstanceTypes"
    > = { cooldownInstanceTypes: [], multiplierInstanceTypes: [] };
    updateGuildCooldownSettings.mockImplementation(
      async (
        _guildId,
        update: (
          value: Pick<
            GuildSettings,
            "cooldownInstanceTypes" | "multiplierInstanceTypes"
          >,
        ) => void,
      ) => {
        const settings = {
          cooldownInstanceTypes: [
            {
              name: "Custom Run",
              keywords: ["CR"],
              maxAttempts: 1,
              emoji: "🌀",
            },
          ],
          multiplierInstanceTypes: ["Custom Run"],
        };
        update(settings);
        savedSettings = settings;
      },
    );
    const interaction = createInteraction(
      "cooldown-instance-type",
      "",
      "remove",
      true,
      { name: "Custom Run" },
    );

    await guildSettingCommand.execute(interaction as never);

    expect(savedSettings).toEqual({
      cooldownInstanceTypes: [],
      multiplierInstanceTypes: [],
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Removed cooldown instance type "Custom Run".',
      flags: MessageFlags.Ephemeral,
    });
  });

  it("rejects removing a cooldown instance type that does not exist", async () => {
    updateGuildCooldownSettings.mockImplementation(
      async (
        _guildId,
        update: (
          value: Pick<
            GuildSettings,
            "cooldownInstanceTypes" | "multiplierInstanceTypes"
          >,
        ) => void,
      ) =>
        update({
          cooldownInstanceTypes: [],
          multiplierInstanceTypes: [],
        }),
    );
    const interaction = createInteraction(
      "cooldown-instance-type",
      "",
      "remove",
      true,
      { name: "Nonexistent" },
    );

    await guildSettingCommand.execute(interaction as never);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'No instance type named "Nonexistent" exists.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it("shows the current guild settings", async () => {
    const interaction = createInteraction("show", "", null);

    await guildSettingCommand.execute(interaction as never);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: expect.stringContaining("Tracked categories:"),
      flags: MessageFlags.Ephemeral,
    });
  });

  it("resolves tracked category IDs to names on show", async () => {
    mutableGuildScheduleSources["guild-id"] = {
      ...source,
      categoryIds: ["100000000000000001"],
    };
    try {
      const interaction = createInteraction("show", "", null);

      await guildSettingCommand.execute(interaction as never);

      expect(interaction.reply).toHaveBeenCalledWith({
        content: expect.stringContaining("**Tracked categories:** run-signups"),
        flags: MessageFlags.Ephemeral,
      });
    } finally {
      delete mutableGuildScheduleSources["guild-id"];
    }
  });

  it("shows all categories tracked when none are set but schedule channels are", async () => {
    mutableGuildScheduleSources["guild-id"] = {
      ...source,
      categoryIds: [],
      scheduleTextChannelIds: ["100000000000000002"],
    };
    try {
      const interaction = createInteraction("show", "", null);

      await guildSettingCommand.execute(interaction as never);

      expect(interaction.reply).toHaveBeenCalledWith({
        content: expect.stringContaining(
          "**Tracked categories:** All categories",
        ),
        flags: MessageFlags.Ephemeral,
      });
    } finally {
      delete mutableGuildScheduleSources["guild-id"];
    }
  });

  it("clears multiplier instance types", async () => {
    const interaction = createInteraction(
      "multiplier-instance-types",
      "",
      "clear",
    );

    await guildSettingCommand.execute(interaction as never);

    expect(updateGuildCooldownSettings).toHaveBeenCalledWith(
      "guild-id",
      expect.any(Function),
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Guild cooldown setting cleared.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    ["tracked-category", "categoryIds", ["category-id"]],
    ["excluded-channels", "excludedChannelIds", ["excluded-channel-id"]],
    ["schedule-channels", "scheduleTextChannelIds", ["schedule-channel-id"]],
    [
      "role-restricted-channels",
      "roleRestrictedChannels",
      { "private-channel-id": "role-id" },
    ],
  ])("clears %s", async (subcommand, setting, existingValue) => {
    Object.assign(source, {
      [setting]: existingValue,
    });
    updateGuildScheduleSource.mockImplementation(
      async (_guildId, update: (value: typeof source) => void) =>
        update(source),
    );
    const interaction = createInteraction(subcommand, "", "clear");

    await guildSettingCommand.execute(interaction as never);

    expect(source[setting as keyof typeof source]).toEqual(
      setting === "roleRestrictedChannels" ? {} : [],
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Guild schedule setting cleared.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("rejects members without Administrator permission", async () => {
    const interaction = createInteraction(
      "schedule-channels",
      "#schedule",
      "set",
      false,
    );

    await guildSettingCommand.execute(interaction as never);

    expect(updateGuildScheduleSource).not.toHaveBeenCalled();
    expect(interaction.memberPermissions.has).toHaveBeenCalledWith(
      PermissionFlagsBits.Administrator,
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        "You need the Administrator permission to change guild settings.",
      flags: MessageFlags.Ephemeral,
    });
  });
});
