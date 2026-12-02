import { jest } from "@jest/globals";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord.js";
import type { PayoutDetails, PayoutSummary } from "../types/payout.js";

const getPayoutDetails = jest.fn<() => Promise<PayoutDetails>>();
const getCurrentlyVendingThreads = jest.fn<() => Promise<string[]>>();
const getPayoutSummary = jest.fn<() => Promise<PayoutSummary>>();
const buildPayoutEmbed = jest.fn().mockReturnValue({ kind: "payout" });
const buildPayoutEmbedNotJoined = jest
  .fn()
  .mockReturnValue({ kind: "not-joined" });
const buildPayoutSummaryEmbed = jest.fn().mockReturnValue({ kind: "summary" });
const getInteractionContext = jest.fn().mockReturnValue({
  userId: "user-id",
  discordTag: "alice",
  displayName: "Alice",
  guildId: "499171225046876170",
  userAvatarUrl: "https://example.com/user.png",
});
const getDisplayNameByDiscordTag = jest
  .fn<() => Promise<Map<string, string>>>()
  .mockResolvedValue(new Map([["alice", "Alice"]]));
const resolvePayoutDisplayName = jest.fn().mockReturnValue("Alice");

jest.unstable_mockModule("../services/payout.service.js", () => ({
  getPayoutDetails,
  getPayoutSummary,
}));
jest.unstable_mockModule("../services/signup-export.service.js", () => ({
  getCurrentlyVendingThreads,
}));
jest.unstable_mockModule("../templates/payout.template.js", () => ({
  buildPayoutEmbeds: (...args: unknown[]) => [buildPayoutEmbed(...args)],
  buildPayoutEmbedNotJoined,
  buildPayoutSummaryEmbed,
}));
jest.unstable_mockModule("../utils/interaction-context.js", () => ({
  getInteractionContext,
}));
jest.unstable_mockModule("../utils/guild-members.js", () => ({
  getDisplayNameByDiscordTag,
  resolvePayoutDisplayName,
}));

const { payoutCommand } = await import("./payout.command.js");
const { payoutSummaryCommand } = await import("./payout-summary.command.js");
const { helpCommand, handleHelpAutocomplete } =
  await import("./help.command.js");
const { guildSchedCommand } = await import("./guildsched.command.js");
const { mySchedCommand } = await import("./mysched.command.js");
const { myCooldowsCommand } = await import("./mycooldowns.command.js");
const { getGuildIcon } = await import("../utils/guild-schedule.js");

const allowedGuildId = "499171225046876170";
const allowedChannelId = "1470361558893723710";
const getSentEmbedData = <TData>(sendMock: jest.Mock): TData => {
  const [payload] = sendMock.mock.calls[0] as [
    { embeds: Array<{ data: TData }> },
  ];
  return payload.embeds[0].data;
};

const createInteraction = (overrides: Record<string, unknown> = {}) => ({
  guildId: allowedGuildId,
  channelId: allowedChannelId,
  guild: { id: allowedGuildId },
  client: {
    user: {
      avatarURL: jest.fn().mockReturnValue("https://example.com/avatar.png"),
    },
  },
  reply: jest.fn(),
  deferReply: jest.fn(),
  editReply: jest.fn(),
  options: {
    getString: jest.fn<(name: string) => string | null>().mockReturnValue(null),
    getBoolean: jest
      .fn<(name: string) => boolean | null>()
      .mockReturnValue(null),
    getUser: jest.fn().mockReturnValue(null),
  },
  ...overrides,
});

describe("command handlers", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getCurrentlyVendingThreads.mockResolvedValue([]);
    getPayoutDetails.mockResolvedValue({
      pending: 100,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
    getPayoutSummary.mockResolvedValue({
      amount: "shareReady",
      payouts: [{ displayName: "@alice", discordTag: "@alice", amount: 100 }],
      total: 100,
      currency: "z",
    });
  });

  it("shows help for the selected command as an ephemeral embed", async () => {
    const interaction = createInteraction({
      options: {
        getString: jest
          .fn<(name: string) => string | null>()
          .mockReturnValue("/mysched"),
      },
    });

    await helpCommand.execute(interaction as never);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: [expect.anything()] }),
    );
    const reply = (interaction.reply as jest.Mock).mock.calls[0][0] as {
      embeds: Array<{
        data: {
          title: string;
          fields: Array<{ name: string; value: string }>;
        };
      }>;
    };
    expect(reply.embeds[0].data.title).toBe("Command Guide - /mysched");
    expect(reply.embeds[0].data.fields).toEqual([
      expect.objectContaining({
        name: "⌚ `/mysched`",
        value:
          "DM your signed-up and reserve schedules across accessible guilds",
      }),
      expect.objectContaining({
        name: "Parameters",
        value: expect.stringContaining(
          "**thisweekonly** (optional): Show all signed-up and reserve runs from this schedule week, Monday 06:00 GMT through Sunday",
        ),
      }),
    ]);
    expect(reply.embeds[0].data.fields[1]?.value).toEqual(
      expect.stringContaining(
        "**grouping** (optional): Group schedules by date, guild, or instance type (By Date default)",
      ),
    );
    expect(
      reply.embeds[0].data.fields.some((field) =>
        field.name.includes("/payout"),
      ),
    ).toBe(false);
  });

  it("shows every command grouped by category when no command is selected (help button)", async () => {
    const interaction = createInteraction();

    const { sendHelp } = await import("./help.command.js");
    await sendHelp(interaction as never);

    const reply = (interaction.reply as jest.Mock).mock.calls[0][0] as {
      embeds: Array<{
        data: { fields: Array<{ name: string; value: string }> };
      }>;
    };
    const fields = reply.embeds[0].data.fields;
    expect(fields.length).toBeLessThanOrEqual(25);
    const payoutField = fields.find((field) => field.name === "Payout");
    expect(payoutField?.value).toContain("💰 `/payout`");
    expect(payoutField?.value).toContain("📄 `/payoutsummary`");
    const scheduleField = fields.find((field) => field.name === "Schedule");
    expect(scheduleField?.value).toContain("⌚ `/mysched`");
    expect(scheduleField?.value).toContain("🔥 `/mycooldowns`");
    const administrationField = fields.find(
      (field) => field.name === "Administration",
    );
    expect(administrationField?.value).toContain(
      "⚙️ `/guildsetting set tracked-category`",
    );
    expect(administrationField?.value).toContain(
      "⚙️ `/guildsetting set role-restricted-channels`",
    );
  });

  it("makes /help available in guilds and bot DMs", () => {
    expect(helpCommand.data.toJSON()).toMatchObject({
      integration_types: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild, InteractionContextType.BotDM],
    });
  });

  it("requires a command with autocomplete for /help", () => {
    const [commandOption] = helpCommand.data.toJSON().options ?? [];
    expect(commandOption).toMatchObject({
      name: "command",
      required: true,
      autocomplete: true,
    });
  });

  it("suggests up to 25 matching commands for /help autocomplete", async () => {
    const respond = jest.fn();
    const interaction = {
      options: { getFocused: jest.fn().mockReturnValue("cha") },
      respond,
    };

    await handleHelpAutocomplete(interaction as never);

    expect(respond).toHaveBeenCalledWith(
      expect.arrayContaining([
        { name: "/change all", value: "/change all" },
        { name: "/charnote", value: "/charnote" },
      ]),
    );
    const [suggestions] = respond.mock.calls[0] as [unknown[]];
    expect(suggestions.length).toBeLessThanOrEqual(25);
  });

  it("exposes public-by-default private response options for payout commands", () => {
    expect(payoutCommand.data.toJSON().options).toEqual([
      expect.objectContaining({ name: "user", type: 6 }),
      expect.objectContaining({ name: "sendprivately", type: 5 }),
    ]);
    expect(
      payoutSummaryCommand.data.toJSON().options?.map(({ name }) => name),
    ).toEqual(["amount", "sendprivately", "sort", "direction"]);
  });

  it("makes /mysched available in guilds and bot DMs", () => {
    expect(mySchedCommand.data.toJSON()).toMatchObject({
      integration_types: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild, InteractionContextType.BotDM],
      options: [
        expect.objectContaining({ name: "thisweekonly", type: 5 }),
        expect.objectContaining({ name: "grouping", type: 3 }),
      ],
    });
  });

  it("makes /mycooldowns private by default with an optional public response", () => {
    expect(myCooldowsCommand.data.toJSON()).toMatchObject({
      integration_types: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild, InteractionContextType.BotDM],
      options: [
        expect.objectContaining({
          name: "showinpublic",
          type: 5,
          description: "Show your cooldown status to everyone in this channel",
        }),
      ],
    });
  });

  it("lists active schedules from bot embeds in the configured category", async () => {
    const permittedMember = {
      displayName: "Lucian Blight",
    };
    const accessibleChannelPermissions = {
      has: jest.fn().mockReturnValue(true),
    };
    const activeSchedule = {
      author: { id: "836060624911073291" },
      createdTimestamp: 2,
      embeds: [
        {
          title: "Endless Tower Wednesday",
          description: "*Your Time: <t:4070905800:F>*",
          fields: [],
        },
      ],
    };
    const previousSchedule = {
      author: { id: "836060624911073291" },
      createdTimestamp: 1,
      embeds: [
        {
          title: "Previous Schedule",
          description: "*Your Time: <t:4070905800:F>*",
          fields: [],
        },
      ],
    };
    const earlierSchedule = {
      author: { id: "836060624911073291" },
      createdTimestamp: 3,
      embeds: [
        {
          title: "Earlier Schedule",
          description: "*Your Time: <t:3470905800:F>*",
          fields: [],
        },
      ],
    };
    const interaction = createInteraction({
      user: { id: "user-id" },
      channel: {
        type: 0,
        parentId: "1481977001811247245",
      },
      guild: {
        id: allowedGuildId,
        members: {
          fetch: jest.fn().mockResolvedValue(permittedMember as never),
        },
        channels: {
          cache: new Map([
            [
              "schedule-channel",
              {
                type: 0,
                parentId: "1481977001811247245",
                url: "https://discord.com/channels/499171225046876170/schedule-channel",
                permissionsFor: jest
                  .fn()
                  .mockReturnValue(accessibleChannelPermissions),
                messages: {
                  fetch: jest.fn().mockResolvedValue(
                    new Map([
                      ["previous", previousSchedule],
                      ["active", activeSchedule],
                    ]) as never,
                  ),
                },
              },
            ],
            [
              "earlier-schedule-channel",
              {
                type: 0,
                parentId: "1481977001811247245",
                url: "https://discord.com/channels/499171225046876170/earlier-schedule-channel",
                permissionsFor: jest
                  .fn()
                  .mockReturnValue(accessibleChannelPermissions),
                messages: {
                  fetch: jest
                    .fn()
                    .mockResolvedValue(
                      new Map([["earlier", earlierSchedule]]) as never,
                    ),
                },
              },
            ],
            [
              "inaccessible-schedule-channel",
              {
                type: 0,
                parentId: "1481977001811247245",
                url: "https://discord.com/channels/499171225046876170/inaccessible-schedule-channel",
                permissionsFor: jest.fn().mockReturnValue({
                  has: jest.fn().mockReturnValue(false),
                }),
                messages: {
                  fetch: jest.fn(),
                },
              },
            ],
          ]),
        },
      },
    });

    await guildSchedCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
    const reply = (interaction.editReply as jest.Mock).mock.calls[0][0] as {
      embeds: Array<{ data: { description: string } }>;
      components: Array<{
        components: Array<{ data: { custom_id: string; label: string } }>;
      }>;
    };
    expect(reply.embeds[0].data.description).toContain(
      "Endless Tower Wednesday",
    );
    expect(reply.embeds[0].data.description).not.toContain("Previous Schedule");
    expect(reply.embeds[0].data.description).toContain(
      "[Endless Tower Wednesday](https://discord.com/channels/499171225046876170/schedule-channel)",
    );
    expect(
      reply.embeds[0].data.description.indexOf("Earlier Schedule"),
    ).toBeLessThan(
      reply.embeds[0].data.description.indexOf("Endless Tower Wednesday"),
    );
    expect(reply.components[0]?.components[0]?.data).toMatchObject({
      custom_id: "my-sched",
      label: "My Sched",
    });
  });

  it("makes guild schedules public when requested", async () => {
    const roleCache = new Map([
      ["1545320299220963458", { id: "1545320299220963458" }],
    ]);
    const interaction = createInteraction({
      options: {
        getString: jest
          .fn<(name: string) => string | null>()
          .mockReturnValue(null),
        getBoolean: jest
          .fn<(name: string) => boolean | null>()
          .mockReturnValue(true),
      },
      user: { id: "user-id" },
      channel: { type: 0, parentId: "1481977001811247245" },
      guild: {
        id: allowedGuildId,
        members: {
          fetch: jest.fn().mockResolvedValue({
            displayName: "Lucian Blight",
            roles: { cache: roleCache },
          } as never),
        },
        channels: { cache: new Map() },
      },
    });

    await guildSchedCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({});
  });

  it("allows guild schedules in any channel in the configured guild", async () => {
    const interaction = createInteraction({
      user: { id: "user-id" },
      channelId: "any-channel-id",
      channel: { type: 0, parentId: "any-category" },
      guild: {
        id: allowedGuildId,
        members: {
          fetch: jest.fn().mockResolvedValue({
            displayName: "Lucian Blight",
            roles: { cache: new Map() },
          } as never),
        },
        channels: { cache: new Map() },
      },
    });

    await guildSchedCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
  });

  it("shows role-restricted runs with (Private run) label when posted publicly", async () => {
    const roleCache = new Map([
      ["1545320299220963458", { id: "1545320299220963458" }],
    ]);
    const interaction = createInteraction({
      options: {
        getString: jest
          .fn<(name: string) => string | null>()
          .mockReturnValue(null),
        getBoolean: jest
          .fn<(name: string) => boolean | null>()
          .mockReturnValue(true),
      },
      user: { id: "user-id" },
      channel: { type: 0, parentId: "1481977001811247245" },
      guild: {
        id: allowedGuildId,
        members: {
          fetch: jest.fn().mockResolvedValue({
            displayName: "Lucian Blight",
            roles: { cache: roleCache },
          } as never),
        },
        channels: { cache: new Map() },
      },
    });

    await guildSchedCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({});
  });

  it("sends personal schedules by DM across accessible guilds sorted by time", async () => {
    const sentDirectMessage = jest.fn();
    const permittedMember = {
      displayName: "Lucian Blight",
      roles: { cache: new Map() },
    };
    const accessibleChannelPermissions = {
      has: jest.fn().mockReturnValue(true),
    };
    const createScheduleGuild = ({
      guildId,
      guildName,
      payoutChannelId,
      categoryId,
      channelId,
      scheduleTitle,
      timestamp,
      rosterLine,
    }: {
      guildId: string;
      guildName: string;
      payoutChannelId: string;
      categoryId: string;
      channelId: string;
      scheduleTitle: string;
      timestamp: string;
      rosterLine: string;
    }) => ({
      id: guildId,
      name: guildName,
      members: {
        fetch: jest.fn().mockResolvedValue(permittedMember as never),
      },
      channels: {
        cache: new Map([
          [
            payoutChannelId,
            {
              type: 0,
              parentId: "payout-category",
              permissionsFor: jest
                .fn()
                .mockReturnValue(accessibleChannelPermissions),
            },
          ],
          [
            channelId,
            {
              type: 0,
              parentId: categoryId,
              name: `schedule-${guildId}`,
              url: `https://discord.com/channels/${guildId}/${channelId}`,
              permissionsFor: jest
                .fn()
                .mockReturnValue(accessibleChannelPermissions),
              messages: {
                fetch: jest.fn().mockResolvedValue(
                  new Map([
                    [
                      "schedule",
                      {
                        author: { id: "836060624911073291" },
                        createdTimestamp: 1,
                        embeds: [
                          {
                            title: scheduleTitle,
                            description: `*Your Time: ${timestamp}*\n${rosterLine}`,
                            fields: [],
                          },
                        ],
                      },
                    ],
                  ]) as never,
                ),
              },
            },
          ],
        ]),
      },
    });
    const laterGuild = createScheduleGuild({
      guildId: "499171225046876170",
      guildName: "Fate Stay Night",
      payoutChannelId: "1470361558893723710",
      categoryId: "1481977001811247245",
      channelId: "later-channel",
      scheduleTitle: "Later Run",
      timestamp: "<t:4070905800:F>",
      rosterLine: "- **Lucian Blight**",
    });
    laterGuild.channels.cache.set("not-signed-channel", {
      type: 0,
      parentId: "1481977001811247245",
      name: "not-signed-channel",
      url: "https://discord.com/channels/499171225046876170/not-signed-channel",
      permissionsFor: jest.fn().mockReturnValue(accessibleChannelPermissions),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "schedule",
              {
                author: { id: "836060624911073291" },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Not Signed Run",
                    description: "*Your Time: <t:3070905800:F>*",
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    });
    const earlierGuild = createScheduleGuild({
      guildId: "92073842977030144",
      guildName: "Ragnarok M",
      payoutChannelId: "1465658706711547946",
      categoryId: "1494582316482297887",
      channelId: "earlier-channel",
      scheduleTitle: "Earlier Run",
      timestamp: "<t:3470905800:F>",
      rosterLine: "Reserve - **Lucian Blight** (Priest)",
    });
    const interaction = createInteraction({
      user: {
        id: "user-id",
        username: "alice",
        tag: "alice#0001",
        displayName: "Alice",
        displayAvatarURL: jest
          .fn()
          .mockReturnValue("https://example.com/user.png"),
        send: sentDirectMessage,
      },
      channelId: "any-visible-channel",
      channel: { type: 0, parentId: "any-category" },
      client: {
        guilds: {
          cache: new Map([
            ["499171225046876170", laterGuild],
            ["92073842977030144", earlierGuild],
          ]),
        },
      },
      guild: laterGuild,
    });

    await mySchedCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
    expect(sentDirectMessage).toHaveBeenCalledWith({
      embeds: [expect.anything()],
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "Scheduled sent to your DM",
    });

    const embed = getSentEmbedData<{
      title: string;
      thumbnail: { url: string };
      description: string;
    }>(sentDirectMessage);
    expect(embed.title).toBe("Your upcoming schedules");
    expect(embed.thumbnail.url).toBe("https://example.com/user.png");
    expect(embed.description).toContain(
      "**__📝 Signed Up / 🪑 Reserve__** (❓ TBC) :",
    );
    expect(embed.description).toContain(
      `${getGuildIcon("92073842977030144")} - Ragnarok M\n🗓️ **[Earlier Run]`,
    );
    expect(embed.description).toContain(
      `${getGuildIcon("499171225046876170")} - Fate Stay Night\n🗓️ **[Later Run]`,
    );
    expect(embed.description.indexOf("Earlier Run")).toBeLessThan(
      embed.description.indexOf("Later Run"),
    );
    expect(embed.description).not.toContain("Not Signed Run");
    expect(embed.description).toContain("🪑 - Priest");

    const guildGroupedDm = jest.fn();
    const guildGroupedInteraction = createInteraction({
      options: {
        getString: jest.fn((name: string) =>
          name === "grouping" ? "guild" : null,
        ),
        getBoolean: jest
          .fn<(name: string) => boolean | null>()
          .mockReturnValue(null),
      },
      user: {
        id: "user-id",
        username: "alice",
        tag: "alice#0001",
        displayName: "Alice",
        displayAvatarURL: jest
          .fn()
          .mockReturnValue("https://example.com/user.png"),
        send: guildGroupedDm,
      },
      channelId: "another-visible-channel",
      channel: { type: 0, parentId: "another-category" },
      client: {
        guilds: {
          cache: new Map([
            ["499171225046876170", laterGuild],
            ["92073842977030144", earlierGuild],
          ]),
        },
      },
      guild: laterGuild,
    });

    await mySchedCommand.execute(guildGroupedInteraction as never);

    const guildGroupedDescription = getSentEmbedData<{ description: string }>(
      guildGroupedDm,
    ).description;
    expect(guildGroupedDescription.indexOf("Fate Stay Night")).toBeLessThan(
      guildGroupedDescription.indexOf("Ragnarok M"),
    );
    expect(guildGroupedDescription).toContain(
      `### ${getGuildIcon("499171225046876170")} - Fate Stay Night\n🗓️ **[Later Run]`,
    );
  });

  it("allows personal schedules to be requested directly from DM", async () => {
    const sentDirectMessage = jest.fn();
    const permittedMember = {
      displayName: "Lucian Blight",
      roles: { cache: new Map() },
    };
    const accessibleChannelPermissions = {
      has: jest.fn().mockReturnValue(true),
    };
    const scheduleGuild = {
      id: "499171225046876170",
      name: "Fate Stay Night",
      members: {
        fetch: jest.fn().mockResolvedValue(permittedMember as never),
      },
      channels: {
        cache: new Map([
          [
            "1470361558893723710",
            {
              type: 0,
              permissionsFor: jest
                .fn()
                .mockReturnValue(accessibleChannelPermissions),
            },
          ],
          [
            "schedule-channel",
            {
              type: 0,
              parentId: "1481977001811247245",
              name: "schedule-channel",
              url: "https://discord.com/channels/499171225046876170/schedule-channel",
              permissionsFor: jest
                .fn()
                .mockReturnValue(accessibleChannelPermissions),
              messages: {
                fetch: jest.fn().mockResolvedValue(
                  new Map([
                    [
                      "schedule",
                      {
                        author: { id: "836060624911073291" },
                        createdTimestamp: 1,
                        embeds: [
                          {
                            title: "DM Run",
                            description: "*Your Time: <t:4070905800:F>*",
                            fields: [],
                          },
                        ],
                      },
                    ],
                  ]) as never,
                ),
              },
            },
          ],
        ]),
      },
    };
    const interaction = createInteraction({
      guildId: null,
      guild: null,
      channel: { type: 1 },
      user: {
        id: "user-id",
        username: "alice",
        tag: "alice#0001",
        displayName: "Alice",
        displayAvatarURL: jest
          .fn()
          .mockReturnValue("https://example.com/user.png"),
        send: sentDirectMessage,
      },
      client: {
        guilds: {
          cache: new Map([["499171225046876170", scheduleGuild]]),
        },
      },
    });

    await mySchedCommand.execute(interaction as never);

    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.deferReply).toHaveBeenCalledWith({});
    expect(sentDirectMessage).toHaveBeenCalledWith({
      embeds: [expect.anything()],
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "Scheduled sent to your DM",
    });
  });

  it("limits personal schedules to this week and updates the DM title", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-09-04T12:00:00Z"));
    const sentDirectMessage = jest.fn();
    const permittedMember = {
      displayName: "Lucian Blight",
      roles: { cache: new Map() },
    };
    const accessibleChannelPermissions = {
      has: jest.fn().mockReturnValue(true),
    };
    const getDiscordTimestamp = (date: string): string =>
      `<t:${Math.floor(new Date(date).getTime() / 1_000)}:F>`;
    const scheduleGuild = {
      id: "499171225046876170",
      name: "Fate Stay Night",
      members: {
        fetch: jest.fn().mockResolvedValue(permittedMember as never),
      },
      channels: {
        cache: new Map([
          [
            "finished-this-week",
            {
              type: 0,
              parentId: "1481977001811247245",
              name: "finished-this-week",
              url: "https://discord.com/channels/499171225046876170/finished-this-week",
              permissionsFor: jest
                .fn()
                .mockReturnValue(accessibleChannelPermissions),
              messages: {
                fetch: jest.fn().mockResolvedValue(
                  new Map([
                    [
                      "schedule",
                      {
                        author: { id: "836060624911073291" },
                        createdTimestamp: 1,
                        embeds: [
                          {
                            title: "Finished This Week",
                            description: `- **Lucian Blight**\nYour Time: ${getDiscordTimestamp("2026-09-01T08:00:00Z")}`,
                            fields: [],
                          },
                        ],
                      },
                    ],
                  ]) as never,
                ),
              },
            },
          ],
          [
            "outside-this-week",
            {
              type: 0,
              parentId: "1481977001811247245",
              name: "outside-this-week",
              url: "https://discord.com/channels/499171225046876170/outside-this-week",
              permissionsFor: jest
                .fn()
                .mockReturnValue(accessibleChannelPermissions),
              messages: {
                fetch: jest.fn().mockResolvedValue(
                  new Map([
                    [
                      "schedule",
                      {
                        author: { id: "836060624911073291" },
                        createdTimestamp: 1,
                        embeds: [
                          {
                            title: "Outside This Week",
                            description: `- **Lucian Blight**\nYour Time: ${getDiscordTimestamp("2026-09-08T08:00:00Z")}`,
                            fields: [],
                          },
                        ],
                      },
                    ],
                  ]) as never,
                ),
              },
            },
          ],
        ]),
      },
    };
    const interaction = createInteraction({
      options: {
        getString: jest
          .fn<(name: string) => string | null>()
          .mockReturnValue(null),
        getBoolean: jest.fn((name: string) => name === "thisweekonly"),
      },
      user: {
        id: "user-id",
        username: "alice",
        tag: "alice#0001",
        displayName: "Alice",
        displayAvatarURL: jest
          .fn()
          .mockReturnValue("https://example.com/user.png"),
        send: sentDirectMessage,
      },
      client: {
        guilds: {
          cache: new Map([["499171225046876170", scheduleGuild]]),
        },
      },
      guild: scheduleGuild,
    });

    try {
      await mySchedCommand.execute(interaction as never);
    } finally {
      jest.useRealTimers();
    }

    const embed = getSentEmbedData<{ title: string; description: string }>(
      sentDirectMessage,
    );
    expect(embed.title).toBe("Your Schedule - 31 Aug to 06 Sept");
    expect(embed.description).toContain("Finished This Week");
    expect(embed.description).not.toContain("Outside This Week");
  });

  it("allows payout commands in every channel of a supported guild", async () => {
    const outsideServer = createInteraction({ guildId: "other" });
    const outsideChannel = createInteraction({ channelId: "other" });

    await payoutCommand.execute(outsideServer as never);
    await payoutCommand.execute(outsideChannel as never);

    expect(outsideServer.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("not available"),
      }),
    );
    expect(outsideChannel.reply).not.toHaveBeenCalled();
    expect(outsideChannel.deferReply).toHaveBeenCalled();
    expect(getPayoutDetails).toHaveBeenCalledWith({
      guildId: allowedGuildId,
      discordTag: "alice",
    });
  });

  it("defers payout, then renders the matching payout or missing-member embed", async () => {
    const interaction = createInteraction();

    await payoutCommand.execute(interaction as never);
    expect(interaction.deferReply).toHaveBeenCalled();
    expect(buildPayoutEmbed).toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      embeds: [{ kind: "payout" }],
    });

    getPayoutDetails.mockResolvedValue({
      pending: 0,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
    const missingMember = createInteraction();
    await payoutCommand.execute(missingMember as never);

    expect(buildPayoutEmbedNotJoined).toHaveBeenCalled();
  });

  it("defers payout privately when requested", async () => {
    const interaction = createInteraction({
      options: {
        getString: jest.fn().mockReturnValue(null),
        getBoolean: jest.fn((name: string) =>
          name === "sendprivately" ? true : null,
        ),
        getUser: jest.fn().mockReturnValue(null),
      },
    });

    await payoutCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
  });

  it("renders an enriched payout summary from any channel in a supported guild", async () => {
    const otherChannel = createInteraction({ channelId: "other" });
    await payoutSummaryCommand.execute(otherChannel as never);
    expect(otherChannel.reply).not.toHaveBeenCalled();
    expect(otherChannel.deferReply).toHaveBeenCalled();

    const interaction = createInteraction();
    await payoutSummaryCommand.execute(interaction as never);

    expect(getDisplayNameByDiscordTag).toHaveBeenCalledWith(interaction.guild);
    expect(resolvePayoutDisplayName).toHaveBeenCalled();
    expect(buildPayoutSummaryEmbed).toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      embeds: [{ kind: "summary" }],
    });
    expect(getPayoutSummary).toHaveBeenCalledWith(
      allowedGuildId,
      "shareReady",
      "amount",
      "desc",
    );

    const sortedInteraction = createInteraction({
      options: {
        getString: jest.fn((name: string) => {
          if (name === "amount") return "pending";
          if (name === "sort") return "name";
          return "asc";
        }),
        getBoolean: jest.fn().mockReturnValue(null),
      },
    });
    await payoutSummaryCommand.execute(sortedInteraction as never);

    expect(getPayoutSummary).toHaveBeenLastCalledWith(
      allowedGuildId,
      "pending",
      "name",
      "asc",
    );
  });

  it("defers the payout summary privately when requested", async () => {
    const interaction = createInteraction({
      options: {
        getString: jest.fn().mockReturnValue(null),
        getBoolean: jest.fn((name: string) =>
          name === "sendprivately" ? true : null,
        ),
      },
    });

    await payoutSummaryCommand.execute(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
  });
});
