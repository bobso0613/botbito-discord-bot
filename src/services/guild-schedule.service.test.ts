import { describe, expect, it, jest } from "@jest/globals";
import { ChannelType } from "discord.js";
import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import { COOLDOWN_INSTANCE_TYPES } from "../constants/cooldowns.js";
import type { GuildScheduleTimeWindow } from "../types/guild-schedule.js";
import { countCooldowns } from "../utils/cooldowns.js";
import type { SignupSheet } from "../types/signup-sheet.js";

const getGuildSignupSheets = jest
  .fn<(guildId: string) => Promise<Record<string, SignupSheet>>>()
  .mockResolvedValue({});
jest.unstable_mockModule("./signup-sheet.service.js", () => ({
  getGuildSignupSheets,
}));
const { getActiveGuildSchedules } = await import("./guild-schedule.service.js");

const getDiscordTimestamp = (date: string): string =>
  `<t:${Math.floor(new Date(date).getTime() / 1_000)}:F>`;

describe("getActiveGuildSchedules", () => {
  it.each([null, new Error("read failed"), new SyntaxError("invalid JSON")])(
    "reads storage once for multiple channels and falls back on errors: %s",
    async (error) => {
      getGuildSignupSheets.mockClear();
      if (error) getGuildSignupSheets.mockRejectedValueOnce(error);
      else getGuildSignupSheets.mockResolvedValueOnce({});
      const channels = ["first", "second"].map(
        (id) =>
          [
            id,
            {
              id,
              type: ChannelType.GuildText,
              parentId: "category",
              name: id,
              url: `https://discord.com/channels/guild/${id}`,
              permissionsFor: () => ({ has: () => true }),
              messages: {
                fetch: jest.fn().mockResolvedValue(
                  new Map([
                    [
                      "message",
                      {
                        author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                        createdTimestamp: 1,
                        embeds: [
                          {
                            title: "Endless Tower",
                            description:
                              "Tank - **Alice**\nYour Time: <t:4070905800:F>",
                            fields: [],
                          },
                        ],
                      },
                    ],
                  ]) as never,
                ),
              },
            },
          ] as const,
      );
      const schedules = await getActiveGuildSchedules(
        { id: "guild", channels: { cache: new Map(channels) } } as never,
        { displayName: "Alice" } as never,
        ["category"],
      );
      expect(getGuildSignupSheets).toHaveBeenCalledTimes(1);
      expect(getGuildSignupSheets).toHaveBeenCalledWith("guild");
      expect(schedules).toHaveLength(2);
      expect(schedules.every((schedule) => schedule.isSignedUp)).toBe(true);
    },
  );

  it.each([
    {
      reserve: false,
      memberId: "member",
      messageId: "sheet-message",
      expected: 2,
      instanceType: "Endless Tower",
    },
    {
      reserve: false,
      memberId: "member",
      messageId: "sheet-message",
      expected: 2,
      instanceType: null,
    },
    {
      reserve: false,
      memberId: "member",
      messageId: "sheet-message",
      expected: 2,
    },
    {
      reserve: true,
      memberId: "member",
      messageId: "sheet-message",
      expected: 2,
    },
    {
      reserve: false,
      memberId: "someone-else",
      messageId: "sheet-message",
      expected: 0,
    },
    {
      reserve: false,
      memberId: "member",
      messageId: "historical-message",
      expected: 0,
    },
  ])(
    "counts persisted signups by ID without relying on names: reserve=$reserve, member=$memberId, message=$messageId",
    async ({
      reserve,
      memberId,
      messageId,
      expected,
      instanceType = ["Endless Tower"],
    }) => {
      const sheet = {
        messageId: "sheet-message",
        instanceType,
        timestamp: 4070905800,
        slots: reserve
          ? []
          : [
              {
                signupUserId: "member",
                signupDisplayName: "Old Nickname",
                charNote: "Dancer 3x",
                isTbc: true,
              },
            ],
        reserves: reserve
          ? [
              {
                userId: "member",
                displayName: "Old Nickname",
                charNote: "Dancer 3x",
                isTbc: true,
              },
            ]
          : [],
      } as SignupSheet;
      getGuildSignupSheets.mockResolvedValueOnce({ channel: sheet });
      const channel = {
        guild: { id: "guild" },
        type: ChannelType.GuildText,
        id: "channel",
        parentId: "category",
        name: "signup",
        url: "https://discord.com/channels/guild/channel",
        permissionsFor: jest.fn().mockReturnValue({ has: () => true }),
        messages: {
          fetch: jest.fn().mockResolvedValue(
            new Map([
              [
                messageId,
                {
                  id: messageId,
                  author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                  createdTimestamp: 1,
                  embeds: [
                    {
                      title: "Endless Tower 2x",
                      description: "Your Time: <t:4070905800:F>",
                      footer: { text: "Organizer - Alice | Endless Cellar" },
                      fields: [
                        {
                          name: reserve ? "Reserves:" : "Party 1:",
                          value: "`01`: **Old Nickname** (Dancer 3x)",
                        },
                      ],
                    },
                  ],
                },
              ],
            ]) as never,
          ),
        },
      };
      const schedules = await getActiveGuildSchedules(
        {
          id: "guild",
          channels: { cache: new Map([["channel", channel]]) },
        } as never,
        {
          id: memberId,
          displayName: "New Nickname",
          user: { globalName: "Discord Name" },
        } as never,
        ["category"],
        [],
        {
          start: new Date("2098-12-31T00:00:00Z"),
          end: new Date("2099-01-03T00:00:00Z"),
        },
      );
      const personalSchedules = schedules.filter(
        (schedule) => schedule.isSignedUp || schedule.isReserve,
      );
      expect(personalSchedules).toHaveLength(
        memberId === "member" && messageId === "sheet-message" ? 1 : 0,
      );
      expect(schedules[0]?.instanceTypes).toEqual(
        messageId === "sheet-message"
          ? instanceType
            ? [instanceType].flat()
            : undefined
          : ["Endless Cellar"],
      );
      if (expected)
        expect(personalSchedules[0]).toMatchObject({
          isSignedUp: !reserve,
          isReserve: reserve,
          isTbc: true,
          charNote: "Dancer 3x",
        });
      const counts = countCooldowns(
        personalSchedules.map((schedule) => ({
          ...schedule,
          guildName: "Guild",
        })),
        COOLDOWN_INSTANCE_TYPES,
        ["Endless Tower"],
      );
      expect(counts.get("Endless Tower")?.count).toBe(expected);
      expect(counts.get("Others")?.count ?? 0).toBe(0);
    },
  );

  it.each([
    { name: "Keiriatus", role: "High Priest", signedUp: true, reserve: false },
    { name: "Keira", role: "High Priest", signedUp: true, reserve: false },
    { name: "keira.user", role: "Reserve", signedUp: false, reserve: true },
    {
      name: "Keira** (wrong note)\nReserve - **Keiriatus",
      role: "High Priest",
      signedUp: false,
      reserve: true,
    },
    {
      name: "Keira** (wrong note)\nReserve - **<@123456789012345678>",
      role: "High Priest",
      signedUp: false,
      reserve: true,
    },
    {
      name: "<@123456789012345678>",
      role: "High Priest",
      signedUp: true,
      reserve: false,
    },
    {
      name: "<@!123456789012345678>",
      role: "Reserve",
      signedUp: false,
      reserve: true,
    },
    {
      name: "<@123456789012345679>",
      role: "High Priest",
      signedUp: false,
      reserve: false,
    },
    {
      name: "keiraXuser",
      role: "High Priest",
      signedUp: false,
      reserve: false,
    },
  ])(
    "matches guild and Discord names in roster entries: $name",
    async ({ name, role, signedUp, reserve }) => {
      const channel = {
        type: ChannelType.GuildText,
        id: "channel",
        parentId: "category",
        name: "signup",
        url: "https://discord.com/channels/guild/channel",
        permissionsFor: jest.fn().mockReturnValue({ has: () => true }),
        messages: {
          fetch: jest.fn().mockResolvedValue(
            new Map([
              [
                "message",
                {
                  author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                  createdTimestamp: 1,
                  embeds: [
                    {
                      title: "Endless Tower 2x",
                      description: `${role} - **${name}** (Dancer 3x)\nYour Time: <t:4070905800:F>`,
                      fields: [],
                    },
                  ],
                },
              ],
            ]) as never,
          ),
        },
      };
      const schedules = await getActiveGuildSchedules(
        { channels: { cache: new Map([["channel", channel]]) } } as never,
        {
          id: "123456789012345678",
          displayName: "Keiriatus",
          user: { globalName: "Keira", username: "keira.user" },
        } as never,
        ["category"],
        [],
        {
          start: new Date("2098-12-31T00:00:00Z"),
          end: new Date("2099-01-03T00:00:00Z"),
        },
      );
      expect(schedules[0]).toMatchObject({
        isSignedUp: signedUp,
        isReserve: reserve,
        charNote: signedUp || reserve ? "Dancer 3x" : undefined,
      });
      const counts = countCooldowns(
        schedules
          .filter((schedule) => schedule.isSignedUp || schedule.isReserve)
          .map((schedule) => ({ ...schedule, guildName: "Guild" })),
        COOLDOWN_INSTANCE_TYPES,
        ["Endless Tower"],
      );
      expect(counts.get("Endless Tower")?.count).toBe(
        signedUp || reserve ? 2 : 0,
      );
    },
  );

  it.each([
    {
      fields: [{ name: "Instance Types:", value: "ET | EC" }],
      footer: undefined,
      expected: ["ET | EC"],
    },
    {
      fields: [],
      footer: { text: "Organizer - Alice | ET | EC" },
      expected: ["ET", "EC"],
    },
    {
      fields: [],
      footer: { text: "Organizer - Alice" },
      expected: undefined,
    },
    {
      fields: [{ name: "Instance Type", value: "None" }],
      footer: undefined,
      expected: [],
    },
    { fields: [], footer: undefined, expected: undefined },
  ])(
    "reads instance metadata while preserving legacy title-only schedules: $expected",
    async ({ fields, footer, expected }) => {
      const channel = {
        type: ChannelType.GuildText,
        id: "channel",
        parentId: "category",
        name: "signup",
        url: "https://discord.com/channels/guild/channel",
        permissionsFor: jest.fn().mockReturnValue({ has: () => true }),
        messages: {
          fetch: jest.fn().mockResolvedValue(
            new Map([
              [
                "message",
                {
                  author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                  createdTimestamp: 1,
                  embeds: [
                    {
                      title: "Unrelated title",
                      description:
                        "Tank - **Alice**\nYour Time: <t:4070905800:F>",
                      fields,
                      footer,
                    },
                  ],
                },
              ],
            ]) as never,
          ),
        },
      };
      const schedules = await getActiveGuildSchedules(
        { channels: { cache: new Map([["channel", channel]]) } } as never,
        { displayName: "Alice" } as never,
        ["category"],
      );
      expect(schedules[0]?.instanceTypes).toEqual(expected);
    },
  );

  it("recognizes configured custom emoji prefixes in legacy footer metadata", async () => {
    const guildId = "custom-emoji-test";
    const types = COOLDOWN_INSTANCE_TYPES.map((type) =>
      type.name === "Endless Tower" ? { ...type, emoji: "<:et:123>" } : type,
    );
    const settings = DISCORD_SETTINGS.cooldownInstanceTypesByGuild as Record<
      string,
      typeof types
    >;
    settings[guildId] = types;
    try {
      const channel = {
        type: ChannelType.GuildText,
        id: "channel",
        parentId: "category",
        name: "signup",
        url: "https://discord.com/channels/guild/channel",
        permissionsFor: jest.fn().mockReturnValue({ has: () => true }),
        messages: {
          fetch: jest.fn().mockResolvedValue(
            new Map([
              [
                "message",
                {
                  author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                  createdTimestamp: 1,
                  embeds: [
                    {
                      title: "Unrelated title",
                      description:
                        "Tank - **Alice**\nYour Time: <t:4070905800:F>",
                      fields: [],
                      footer: {
                        text: "Organizer - Alice | <:et:123> Endless Tower",
                      },
                    },
                  ],
                },
              ],
            ]) as never,
          ),
        },
      };
      const schedules = await getActiveGuildSchedules(
        {
          id: guildId,
          channels: { cache: new Map([["channel", channel]]) },
        } as never,
        { displayName: "Alice" } as never,
        ["category"],
      );

      expect(schedules[0]?.instanceTypes).toEqual(["Endless Tower"]);
    } finally {
      delete settings[guildId];
    }
  });

  it("returns the newest accessible schedule from each channel, ordered by time", async () => {
    const member = { displayName: "Lucian Blight" };
    const accessiblePermissions = { has: jest.fn().mockReturnValue(true) };
    const inaccessibleFetch = jest.fn();
    const createMessage = (
      title: string,
      timestamp: string,
      createdTimestamp: number,
      signupName = "Lucian Blight",
      role = "Clown",
    ) => ({
      author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
      createdTimestamp,
      embeds: [
        {
          title,
          description:
            "`04`: ðŸŽ¸ " +
            `${role} - **` +
            `${signupName}** (_give link_)\nYour Time: ${timestamp}`,
          fields: [],
        },
      ],
    });
    const createAccessibleChannel = (
      id: string,
      name: string,
      url: string,
      messages: Map<string, ReturnType<typeof createMessage>>,
    ) => ({
      type: ChannelType.GuildText,
      id,
      parentId: "schedule-category",
      name,
      url,
      permissionsFor: jest.fn().mockReturnValue(accessiblePermissions),
      messages: { fetch: jest.fn().mockResolvedValue(messages as never) },
    });
    const scheduleChannel = createAccessibleChannel(
      "schedule-channel",
      "wolfchev-signup",
      "https://discord.com/channels/guild/schedule",
      new Map([
        ["old", createMessage("Old schedule", "<t:4070905800:F>", 1)],
        [
          "new",
          createMessage(
            "New schedule",
            "<t:4070905800:F>",
            2,
            "Lucian Blight",
            "Reserve",
          ),
        ],
      ]),
    );
    const earlierScheduleChannel = createAccessibleChannel(
      "earlier-schedule-channel",
      "endless-cellar-signup",
      "https://discord.com/channels/guild/earlier-schedule",
      new Map([
        [
          "earlier",
          createMessage(
            "Earlier schedule",
            "<t:3470905800:F>",
            1,
            "Another member",
          ),
        ],
      ]),
    );
    const inaccessibleChannel = {
      type: ChannelType.GuildText,
      id: "inaccessible-channel",
      parentId: "schedule-category",
      url: "https://discord.com/channels/guild/inaccessible-schedule",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(false),
      }),
      messages: { fetch: inaccessibleFetch },
    };
    const guild = {
      channels: {
        cache: new Map([
          ["schedule", scheduleChannel],
          ["earlier", earlierScheduleChannel],
          ["inaccessible", inaccessibleChannel],
        ]),
      },
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
    );

    expect(schedules).toEqual([
      {
        title: "Earlier schedule",
        timestamp: "<t:3470905800:F>",
        channelId: "earlier-schedule-channel",
        channelName: "endless-cellar-signup",
        channelUrl: "https://discord.com/channels/guild/earlier-schedule",
        isSignedUp: false,
        isReserve: false,
        charNote: undefined,
        isRoleRestricted: false,
      },
      {
        title: "New schedule",
        timestamp: "<t:4070905800:F>",
        channelId: "schedule-channel",
        channelName: "wolfchev-signup",
        channelUrl: "https://discord.com/channels/guild/schedule",
        isSignedUp: false,
        isReserve: true,
        charNote: "_give link_",
        isRoleRestricted: false,
      },
    ]);
    expect(inaccessibleFetch).not.toHaveBeenCalled();

    const publicSchedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      ["schedule-channel"],
    );
    expect(publicSchedules).toHaveLength(1);
    expect(publicSchedules[0]?.title).toBe("Earlier schedule");
  });

  it("extracts character notes from schedule description", async () => {
    const member = { displayName: "Lucian Blight" };
    const accessiblePermissions = { has: jest.fn().mockReturnValue(true) };
    const createMessage = (description: string) => ({
      author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
      createdTimestamp: 1,
      embeds: [
        {
          title: "Test Schedule",
          description,
          fields: [],
        },
      ],
    });
    const createAccessibleChannel = (messages: Map<string, unknown>) => ({
      type: ChannelType.GuildText,
      id: "schedule-channel",
      parentId: "schedule-category",
      name: "test-signup",
      url: "https://discord.com/channels/guild/schedule",
      permissionsFor: jest.fn().mockReturnValue(accessiblePermissions),
      messages: { fetch: jest.fn().mockResolvedValue(messages as never) },
    });

    const guildWithCharNote = {
      channels: {
        cache: new Map([
          [
            "schedule",
            createAccessibleChannel(
              new Map([
                [
                  "msg",
                  createMessage(
                    "`04`: ðŸŽ¸ Clown - **Lucian Blight** (_Mango Bay_)\nYour Time: <t:4070905800:F>",
                  ),
                ],
              ]),
            ),
          ],
        ]),
      },
    };

    const schedulesWithNote = await getActiveGuildSchedules(
      guildWithCharNote as never,
      member as never,
      ["schedule-category"],
    );

    expect(schedulesWithNote).toHaveLength(1);
    expect(schedulesWithNote[0]?.charNote).toBe("_Mango Bay_");
  });

  it("extracts emphasized character names before the TBC marker", async () => {
    const member = { displayName: "Lucian Blight" };
    const accessiblePermissions = { has: jest.fn().mockReturnValue(true) };
    const guild = {
      channels: {
        cache: new Map([
          [
            "schedule",
            {
              type: ChannelType.GuildText,
              id: "schedule-channel",
              parentId: "schedule-category",
              name: "test-signup",
              url: "https://discord.com/channels/guild/schedule",
              permissionsFor: jest.fn().mockReturnValue(accessiblePermissions),
              messages: {
                fetch: jest.fn().mockResolvedValue(
                  new Map([
                    [
                      "msg",
                      {
                        author: {
                          id: DISCORD_SETTINGS.guildScheduleBotIds[0],
                        },
                        createdTimestamp: 1,
                        embeds: [
                          {
                            title: "Test Schedule",
                            description:
                              "`02`: role - **Lucian Blight** *(test char name)* ❓\nYour Time: <t:4070905800:F>",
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

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
    );

    expect(schedules[0]).toMatchObject({
      charNote: "test char name",
      isTbc: true,
    });
  });

  it("extracts TBC status for signed-up and reserve members", async () => {
    const member = { displayName: "Lucian Blight" };
    const accessiblePermissions = { has: jest.fn().mockReturnValue(true) };
    const createAccessibleChannel = (description: string) => ({
      type: ChannelType.GuildText,
      id: "schedule-channel",
      parentId: "schedule-category",
      name: "schedule-signup",
      url: "https://discord.com/channels/guild/schedule",
      permissionsFor: jest.fn().mockReturnValue(accessiblePermissions),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "schedule",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "TBC schedule",
                    description,
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    });
    const guild = {
      channels: {
        cache: new Map([
          [
            "signed-up",
            createAccessibleChannel(
              "01: Clown - **Lucian Blight** ❓\nYour Time: <t:4070905800:F>",
            ),
          ],
          [
            "reserve",
            createAccessibleChannel(
              "Reserve 01: Clown - **Lucian Blight** ❓\nYour Time: <t:4070905800:F>",
            ),
          ],
        ]),
      },
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
    );

    expect(schedules).toHaveLength(2);
    expect(schedules.every((schedule) => schedule.isTbc)).toBe(true);
  });

  it("includes finished schedules inside a provided schedule week window", async () => {
    const member = { displayName: "Lucian Blight" };
    const accessiblePermissions = { has: jest.fn().mockReturnValue(true) };
    const createMessage = (title: string, timestamp: string) => ({
      author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
      createdTimestamp: 1,
      embeds: [
        {
          title,
          description: `- **Lucian Blight**\nYour Time: ${timestamp}`,
          fields: [],
        },
      ],
    });
    const createAccessibleChannel = (
      id: string,
      messages: Map<string, ReturnType<typeof createMessage>>,
    ) => ({
      type: ChannelType.GuildText,
      id,
      parentId: "schedule-category",
      name: id,
      url: `https://discord.com/channels/guild/${id}`,
      permissionsFor: jest.fn().mockReturnValue(accessiblePermissions),
      messages: { fetch: jest.fn().mockResolvedValue(messages as never) },
    });
    const timeWindow: GuildScheduleTimeWindow = {
      start: new Date("2026-08-31T06:00:00Z"),
      end: new Date("2026-09-07T06:00:00Z"),
    };
    const guild = {
      channels: {
        cache: new Map([
          [
            "finished-this-week",
            createAccessibleChannel(
              "finished-this-week",
              new Map([
                [
                  "schedule",
                  createMessage(
                    "Finished this week",
                    getDiscordTimestamp("2026-09-01T08:00:00Z"),
                  ),
                ],
              ]),
            ),
          ],
          [
            "outside-this-week",
            createAccessibleChannel(
              "outside-this-week",
              new Map([
                [
                  "schedule",
                  createMessage(
                    "Outside this week",
                    getDiscordTimestamp("2026-09-08T08:00:00Z"),
                  ),
                ],
              ]),
            ),
          ],
        ]),
      },
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      timeWindow,
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "Finished this week",
    ]);
  });

  it("keeps an earlier in-window schedule when a newer schedule is outside the window", async () => {
    const member = { displayName: "Lucian Blight" };
    const channel = {
      type: ChannelType.GuildText,
      id: "recurring-schedule",
      parentId: "schedule-category",
      name: "recurring-schedule",
      url: "https://discord.com/channels/guild/recurring-schedule",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "completed-this-week",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Completed this week",
                    description: `- **Lucian Blight**\nYour Time: ${getDiscordTimestamp("2026-09-01T08:00:00Z")}`,
                    fields: [],
                  },
                ],
              },
            ],
            [
              "next-week",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 2,
                embeds: [
                  {
                    title: "Next week",
                    description: `- **Lucian Blight**\nYour Time: ${getDiscordTimestamp("2026-09-08T08:00:00Z")}`,
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };
    const timeWindow: GuildScheduleTimeWindow = {
      start: new Date("2026-08-31T06:00:00Z"),
      end: new Date("2026-09-07T06:00:00Z"),
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      timeWindow,
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "Completed this week",
    ]);
  });

  it("keeps a finished in-window run when a newer embed clears the schedule", async () => {
    const member = { displayName: "Lucian Blight" };
    const channel = {
      type: ChannelType.GuildText,
      id: "cleared-after-run",
      parentId: "schedule-category",
      name: "cleared-after-run",
      url: "https://discord.com/channels/guild/cleared-after-run",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "finished-run",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Finished run",
                    description: `- **Lucian Blight**\nYour Time: ${getDiscordTimestamp("2020-01-01T08:00:00Z")}`,
                    fields: [],
                  },
                ],
              },
            ],
            [
              "cleared-for-next-run",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 2,
                embeds: [
                  {
                    title: "use the new bot on this channel for signup",
                    description: "Your Time: TBD",
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };
    const timeWindow: GuildScheduleTimeWindow = {
      start: new Date("2019-12-30T06:00:00Z"),
      end: new Date("2020-01-06T06:00:00Z"),
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      timeWindow,
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "Finished run",
    ]);
  });

  it("hides an upcoming in-window run when a newer embed clears the schedule", async () => {
    const member = { displayName: "Lucian Blight" };
    const upcoming = new Date(Date.now() + 86_400_000).toISOString();
    const channel = {
      type: ChannelType.GuildText,
      id: "cancelled-run",
      parentId: "schedule-category",
      name: "cancelled-run",
      url: "https://discord.com/channels/guild/cancelled-run",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "upcoming-run",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Cancelled run",
                    description: `- **Lucian Blight**\nYour Time: ${getDiscordTimestamp(upcoming)}`,
                    fields: [],
                  },
                ],
              },
            ],
            [
              "cleared",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 2,
                embeds: [
                  {
                    title: "Cancelled run",
                    description: "Your Time: TBD",
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };
    const timeWindow: GuildScheduleTimeWindow = {
      start: new Date(Date.now() - 86_400_000),
      end: new Date(Date.now() + 7 * 86_400_000),
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      timeWindow,
    );

    expect(schedules).toEqual([]);
  });

  it("includes past schedules when requested for an announcement refresh", async () => {
    const member = { displayName: "Lucian Blight" };
    const channel = {
      type: ChannelType.GuildText,
      id: "moved-schedule",
      parentId: "schedule-category",
      name: "moved-schedule",
      url: "https://discord.com/channels/guild/moved-schedule",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "schedule",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Moved schedule",
                    description: "Your Time: <t:1:F>",
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      undefined,
      undefined,
      { includePast: true },
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "Moved schedule",
    ]);
  });

  it("clears an older schedule when a newer embed has Your Time: TBD", async () => {
    const member = { displayName: "Lucian Blight" };
    const channel = {
      type: ChannelType.GuildText,
      id: "cleared-schedule",
      parentId: "schedule-category",
      name: "cleared-schedule",
      url: "https://discord.com/channels/guild/cleared-schedule",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "older",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Old schedule",
                    description: "Your Time: <t:4102444800:F>",
                    fields: [],
                  },
                ],
              },
            ],
            [
              "cleared",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 2,
                embeds: [
                  {
                    title: "Cleared schedule",
                    description: "Your Time: TBD",
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      undefined,
      undefined,
      { includePast: true },
    );

    expect(schedules).toEqual([]);
  });

  it("keeps another bot's active schedule when a newer bot's embed has Your Time: TBD", async () => {
    const member = { displayName: "Lucian Blight" };
    const channel = {
      type: ChannelType.GuildText,
      id: "migrated-schedule",
      parentId: "schedule-category",
      name: "migrated-schedule",
      url: "https://discord.com/channels/guild/migrated-schedule",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "new-bot-schedule",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[1] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Migrated schedule",
                    description: "",
                    fields: [
                      {
                        name: "Schedule:",
                        value: "*Your Time: <t:4102444800:F>*",
                      },
                    ],
                  },
                ],
              },
            ],
            [
              "old-bot-cleared",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 2,
                embeds: [
                  {
                    title: "use the new bot on this channel for signup",
                    description: "Your Time: TBD",
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      undefined,
      undefined,
      { includePast: true },
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "Migrated schedule",
    ]);
  });

  it("ignores a newer schedule-bot reply without a Your Time label", async () => {
    const member = { displayName: "Lucian Blight" };
    const channel = {
      type: ChannelType.GuildText,
      id: "postponed-schedule",
      parentId: "schedule-category",
      name: "postponed-schedule",
      url: "https://discord.com/channels/guild/postponed-schedule",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "older",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Old schedule",
                    description: "Your Time: <t:4102444800:F>",
                    fields: [],
                  },
                ],
              },
            ],
            [
              "postponed",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 2,
                embeds: [],
                content: "Schedule postponed",
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      undefined,
      undefined,
      { includePast: true },
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "Old schedule",
    ]);
  });

  it("does not let newer confirmations or cancelled interactions hide a schedule", async () => {
    const member = { displayName: "Lucian Blight" };
    const channel = {
      type: ChannelType.GuildText,
      id: "busy-schedule",
      parentId: "schedule-category",
      name: "busy-schedule",
      url: "https://discord.com/channels/guild/busy-schedule",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "cancelled-interaction",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 3,
                content: "Interaction cancelled",
                embeds: [],
              },
            ],
            [
              "confirmation",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 2,
                content:
                  "Are you sure you would like to reschedule for next week, same time?",
                embeds: [],
              },
            ],
            [
              "schedule",
              {
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Active schedule",
                    description:
                      "- **Lucian Blight**\nYour Time: <t:4102444800:F>",
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "Active schedule",
    ]);
    expect(channel.messages.fetch).toHaveBeenCalledTimes(1);
  });

  it("fetches an older page when an in-window schedule was pushed past the first 100 messages", async () => {
    const member = { displayName: "Lucian Blight" };
    const fillerMessage = (id: number) => ({
      id: `filler-${id}`,
      author: { id: "chatty-user" },
      createdTimestamp: new Date("2026-09-05T00:00:00Z").getTime() - id,
      embeds: [],
    });
    const firstPage = new Map(
      Array.from({ length: 100 }, (_, index) => [
        `filler-${index}`,
        fillerMessage(index),
      ]),
    );
    const secondPage = new Map([
      [
        "in-window-schedule",
        {
          author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
          createdTimestamp: 1,
          embeds: [
            {
              title: "In-window schedule",
              description: `- **Lucian Blight**\nYour Time: ${getDiscordTimestamp("2026-09-01T08:00:00Z")}`,
              fields: [],
            },
          ],
        },
      ],
    ]);
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(firstPage as never)
      .mockResolvedValueOnce(secondPage as never);
    const channel = {
      type: ChannelType.GuildText,
      id: "busy-channel",
      parentId: "schedule-category",
      name: "busy-channel",
      url: "https://discord.com/channels/guild/busy-channel",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: { fetch },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };
    const timeWindow: GuildScheduleTimeWindow = {
      start: new Date("2026-08-31T06:00:00Z"),
      end: new Date("2026-09-07T06:00:00Z"),
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      timeWindow,
    );

    expect(schedules.map((schedule) => schedule.title)).toEqual([
      "In-window schedule",
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(2, {
      limit: 100,
      before: "filler-99",
    });
  });

  it("stops paginating once the oldest fetched message is before the time window start", async () => {
    const member = { displayName: "Lucian Blight" };
    const fillerMessage = (id: number) => ({
      id: `filler-${id}`,
      author: { id: "chatty-user" },
      createdTimestamp: new Date("2026-08-20T00:00:00Z").getTime() - id,
      embeds: [],
    });
    const firstPage = new Map(
      Array.from({ length: 100 }, (_, index) => [
        `filler-${index}`,
        fillerMessage(index),
      ]),
    );
    const fetch = jest.fn().mockResolvedValueOnce(firstPage as never);
    const channel = {
      type: ChannelType.GuildText,
      id: "old-busy-channel",
      parentId: "schedule-category",
      name: "old-busy-channel",
      url: "https://discord.com/channels/guild/old-busy-channel",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: { fetch },
    };
    const guild = { channels: { cache: new Map([[channel.id, channel]]) } };
    const timeWindow: GuildScheduleTimeWindow = {
      start: new Date("2026-08-31T06:00:00Z"),
      end: new Date("2026-09-07T06:00:00Z"),
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      member as never,
      ["schedule-category"],
      [],
      timeWindow,
    );

    expect(schedules).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("includes explicitly configured text channels outside schedule categories", async () => {
    const includedChannel = {
      id: "explicit-channel",
      type: ChannelType.GuildText,
      parentId: "other-category",
      name: "explicit-channel",
      url: "https://discord.com/channels/guild/explicit-channel",
      permissionsFor: jest.fn().mockReturnValue({
        has: jest.fn().mockReturnValue(true),
      }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Map([
            [
              "message",
              {
                id: "message",
                author: { id: DISCORD_SETTINGS.guildScheduleBotIds[0] },
                createdTimestamp: 1,
                embeds: [
                  {
                    title: "Explicit schedule",
                    description: `Your Time: ${getDiscordTimestamp("2030-01-01T00:00:00Z")}`,
                    fields: [],
                  },
                ],
              },
            ],
          ]) as never,
        ),
      },
    };
    const guild = {
      id: "guild",
      channels: { cache: new Map([[includedChannel.id, includedChannel]]) },
    };

    const schedules = await getActiveGuildSchedules(
      guild as never,
      { displayName: "Alice", id: "member" } as never,
      ["schedule-category"],
      [],
      undefined,
      undefined,
      { includedChannelIds: ["explicit-channel"] },
    );

    expect(schedules).toEqual([
      expect.objectContaining({
        title: "Explicit schedule",
        channelId: "explicit-channel",
      }),
    ]);
  });
});
