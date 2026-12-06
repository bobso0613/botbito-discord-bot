import { describe, expect, it, jest } from "@jest/globals";
import { ChannelType, Collection, type Message } from "discord.js";
import type { DiscordSettings } from "../types/discord-settings.js";

const guildId = "guild-id";
const categoryId = "category-id";
const scheduleTextChannelId = "schedule-channel-id";

const DISCORD_SETTINGS: DiscordSettings = {
  payoutGuildIds: [],
  payoutToPingId: "",
  payoutToPingTag: "",
  guildScheduleBotIds: ["schedule-bot-id"],
  guildIcons: { DEV: {}, PROD: {} },
  guildScheduleSourceByGuild: {
    [guildId]: {
      categoryIds: [categoryId],
      scheduleTextChannelIds: [scheduleTextChannelId],
      excludedChannelIds: [],
      roleRestrictedChannels: {},
    },
  },
  cooldownInstanceTypesByGuild: {},
  multiplierInstanceTypesByGuild: {},
};

jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS,
}));

jest.unstable_mockModule("./signup-sheet.service.js", () => ({
  getGuildSignupSheets: jest.fn<() => Promise<object>>().mockResolvedValue({}),
}));

const {
  buildGuildScheduleRefreshLogMessage,
  getAnnouncedTitleForChannel,
  getGuildScheduleRefreshTrigger,
  getLatestSentScheduleTimestamp,
  getScheduleTimestamp,
  isClearedScheduleMessage,
  isGuildScheduleMessage,
  isGuildScheduleSourceMessage,
  isGuildScheduleTimestampChanged,
  isIdentifierAnnounced,
  isTitleChangeConfirmed,
  registerGuildScheduleAnnouncementListener,
  publishGuildScheduleAnnouncement,
  refreshGuildScheduleAfterSignupSave,
} = await import("./guild-schedule-announcement.service.js");

const createMessage = ({
  authorId = DISCORD_SETTINGS.guildScheduleBotIds[0],
  parentId = categoryId,
  channelId = "source-channel-id",
  timestamp = "1799177400",
  title = "Monday Sealed Shrine",
}: {
  authorId?: string;
  parentId?: string;
  channelId?: string;
  timestamp?: string | null;
  title?: string;
} = {}): Message =>
  ({
    guildId,
    author: { id: authorId },
    channel: {
      isTextBased: () => true,
      parentId,
      id: channelId,
    },
    embeds: [
      {
        title,
        description:
          timestamp === null
            ? "Your Time: TBD"
            : `Your Time: <t:${timestamp}:F>`,
        fields: [],
      },
    ],
  }) as unknown as Message;

describe("signup save schedule refresh", () => {
  it("replaces announcements after a save in a tracked category", async () => {
    const deleteMessage = jest.fn();
    const send = jest.fn();
    const announcementChannel = {
      type: ChannelType.GuildText,
      name: "schedule",
      messages: {
        fetch: jest
          .fn()
          .mockResolvedValue(
            new Collection([["old", { id: "old", delete: deleteMessage }]]),
          ),
      },
      send,
    };
    const message = {
      ...createMessage({ timestamp: "4102444800", authorId: "botbito-id" }),
      id: "signup-message",
      createdTimestamp: 1,
      author: {
        id: "botbito-id",
        username: "bot",
        tag: "bot",
        displayName: "bot",
        displayAvatarURL: () => "https://example.com/avatar.png",
      },
    };
    const sourceChannel = {
      type: ChannelType.GuildText,
      id: "source-channel-id",
      name: "run",
      url: "https://discord.com/channels/guild-id/source-channel-id",
      parentId: categoryId,
      permissionsFor: () => ({ has: () => true }),
      messages: {
        fetch: jest.fn().mockResolvedValue(
          new Collection([
            [message.id, message],
            [
              "old-schedule",
              {
                ...createMessage({ timestamp: "4102440000", title: "Old Run" }),
                id: "old-schedule",
                createdTimestamp: 0,
              },
            ],
          ]),
        ),
      },
    };
    const guild = {
      id: guildId,
      name: "Guild",
      client: { user: { id: "botbito-id" } },
      iconURL: () => null,
      members: { me: { id: "bot" } },
      channels: {
        cache: new Collection([[sourceChannel.id, sourceChannel]]),
        fetch: jest.fn().mockResolvedValue(announcementChannel),
      },
    };
    const interaction = {
      guildId,
      channelId: "source-channel-id",
      fetchReply: jest.fn().mockResolvedValue({ ...message, guild }),
    };

    await refreshGuildScheduleAfterSignupSave(interaction as never);

    expect(deleteMessage).toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: expect.any(Array),
        components: expect.any(Array),
      }),
    );
    const sent = send.mock.calls[0]![0] as {
      embeds: [{ data: { description: string } }];
    };
    expect(sent.embeds[0].data.description).toContain("Monday Sealed Shrine");
    expect(sent.embeds[0].data.description).toContain("<t:4102444800:F>");
    expect(sent.embeds[0].data.description).not.toContain("Old Run");
  });

  it.each(["excluded-channel-id", scheduleTextChannelId])(
    "skips untracked channel %s",
    async (channelId) => {
      const source = DISCORD_SETTINGS.guildScheduleSourceByGuild[guildId];
      source.excludedChannelIds = ["excluded-channel-id"];
      const fetchReply = jest.fn();
      try {
        await refreshGuildScheduleAfterSignupSave({
          guildId,
          channelId,
          fetchReply,
        } as never);
        expect(fetchReply).not.toHaveBeenCalled();
      } finally {
        source.excludedChannelIds = [];
      }
    },
  );

  it("skips channels outside configured categories", async () => {
    const interaction = {
      guildId,
      channelId: "source-channel-id",
      fetchReply: jest
        .fn()
        .mockResolvedValue(createMessage({ parentId: "other" })),
    };

    await refreshGuildScheduleAfterSignupSave(interaction as never);

    expect(interaction.fetchReply).toHaveBeenCalled();
  });
});

describe("isGuildScheduleChangeMessage", () => {
  it("serializes concurrent schedule message events for the same guild", async () => {
    let resolveFirstFetch:
      | ((messages: Map<string, Message>) => void)
      | undefined;
    const firstFetch = new Promise<Map<string, Message>>((resolve) => {
      resolveFirstFetch = resolve;
    });
    const fetch = jest
      .fn<() => Promise<Map<string, Message>>>()
      .mockReturnValueOnce(firstFetch)
      .mockResolvedValueOnce(new Map());
    const message = {
      ...createMessage(),
      id: "source-message-id",
      guild: null,
      channel: {
        isTextBased: () => true,
        parentId: categoryId,
        id: "source-channel-id",
        messages: { fetch },
      },
    } as unknown as Message;
    const listeners = new Map<string, (...args: Message[]) => Promise<void>>();
    const client = {
      on: jest.fn(
        (event: string, listener: (...args: Message[]) => Promise<void>) => {
          listeners.set(event, listener);
        },
      ),
    };

    registerGuildScheduleAnnouncementListener(client as never);
    const handleMessage = listeners.get("messageCreate");
    expect(handleMessage).toBeDefined();

    const firstEvent = handleMessage!(message);
    const secondEvent = handleMessage!(message);
    await Promise.resolve();
    await Promise.resolve();

    expect(fetch).toHaveBeenCalledTimes(1);
    resolveFirstFetch!(new Map());
    await Promise.all([firstEvent, secondEvent]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("accepts schedule responses from the configured bot in a source category", () => {
    expect(isGuildScheduleMessage(createMessage())).toBe(true);
  });

  it("accepts schedule responses from an additional configured bot", () => {
    const scheduleBotIds = DISCORD_SETTINGS.guildScheduleBotIds as string[];
    scheduleBotIds.push("signup-bot-id");

    try {
      expect(
        isGuildScheduleMessage(createMessage({ authorId: "signup-bot-id" })),
      ).toBe(true);
    } finally {
      scheduleBotIds.pop();
    }
  });

  it("ignores responses outside source categories", () => {
    expect(
      isGuildScheduleMessage(
        createMessage({ parentId: "unconfigured-category" }),
      ),
    ).toBe(false);
  });

  it("ignores responses in configured announcement channels", () => {
    expect(
      isGuildScheduleMessage(
        createMessage({ channelId: scheduleTextChannelId }),
      ),
    ).toBe(false);
  });

  it("ignores responses in excluded channels", () => {
    const source = DISCORD_SETTINGS.guildScheduleSourceByGuild[guildId];
    source.excludedChannelIds = ["excluded-channel-id"];

    try {
      expect(
        isGuildScheduleMessage(
          createMessage({ channelId: "excluded-channel-id" }),
        ),
      ).toBe(false);
    } finally {
      source.excludedChannelIds = [];
    }
  });

  it("keeps triggering for excluded channels that are role restricted", () => {
    const source = DISCORD_SETTINGS.guildScheduleSourceByGuild[guildId];
    source.excludedChannelIds = ["excluded-channel-id"];
    source.roleRestrictedChannels = { "excluded-channel-id": "role-id" };

    try {
      expect(
        isGuildScheduleMessage(
          createMessage({ channelId: "excluded-channel-id" }),
        ),
      ).toBe(true);
    } finally {
      source.excludedChannelIds = [];
      source.roleRestrictedChannels = {};
    }
  });

  it("ignores source messages when no announcement channels are configured", () => {
    const source = DISCORD_SETTINGS.guildScheduleSourceByGuild[guildId];
    const scheduleTextChannelIds = source.scheduleTextChannelIds;
    source.scheduleTextChannelIds = [];

    try {
      expect(isGuildScheduleSourceMessage(createMessage())).toBe(false);
    } finally {
      source.scheduleTextChannelIds = scheduleTextChannelIds;
    }
  });

  it("ignores schedule-shaped messages from other authors", () => {
    expect(
      isGuildScheduleMessage(createMessage({ authorId: "another-bot" })),
    ).toBe(false);
  });

  it("identifies a timestamp change as the refresh trigger", async () => {
    await expect(
      getGuildScheduleRefreshTrigger(
        createMessage({ timestamp: "1799181000" }),
        createMessage({ timestamp: "1799177400" }),
      ),
    ).resolves.toEqual({
      type: "timestamp-change",
      from: "1799177400",
      to: "1799181000",
    });
  });

  it("does not trigger a refresh from a partial old message", async () => {
    await expect(
      getGuildScheduleRefreshTrigger(
        createMessage({ timestamp: "1799181000" }),
        { ...createMessage(), embeds: [] } as unknown as Message,
      ),
    ).resolves.toBeUndefined();
  });

  it("ignores unrelated messages and unscheduled new messages", async () => {
    await expect(
      getGuildScheduleRefreshTrigger(createMessage({ authorId: "other" })),
    ).resolves.toBeUndefined();
    const message = {
      ...createMessage({ timestamp: null }),
      embeds: [],
    } as unknown as Message;
    await expect(
      getGuildScheduleRefreshTrigger(message),
    ).resolves.toBeUndefined();
  });

  it("detects a new timestamp by comparing prior schedule bot messages", async () => {
    const prior = {
      ...createMessage({ timestamp: "1799177400" }),
      id: "old",
      createdTimestamp: 1,
    };
    const message = {
      ...createMessage({ timestamp: "1799181000" }),
      id: "new",
      channel: {
        isTextBased: () => true,
        parentId: categoryId,
        id: "source-channel-id",
        messages: {
          fetch: jest.fn(async () => new Collection([["old", prior]])),
        },
      },
    } as unknown as Message;
    await expect(getGuildScheduleRefreshTrigger(message)).resolves.toEqual({
      type: "timestamp-change",
      from: "1799177400",
      to: "1799181000",
    });
  });

  it("recognizes a cleared schedule from a previous timestamp", async () => {
    await expect(
      getGuildScheduleRefreshTrigger(
        createMessage({ timestamp: null }),
        createMessage({ timestamp: "1799177400" }),
      ),
    ).resolves.toEqual({
      type: "timestamp-change",
      from: "1799177400",
      to: null,
    });
  });

  it("confirms a changed cached title only when its old title is announced", async () => {
    const guild = {
      channels: {
        fetch: jest.fn(async () => ({
          type: ChannelType.GuildText,
          messages: {
            fetch: jest.fn(async () => ({
              first: () => ({
                embeds: [{ description: "Monday Sealed Shrine", fields: [] }],
              }),
            })),
          },
        })),
      },
    };
    const next = {
      ...createMessage({ title: "Tuesday Shrine" }),
      guild,
    } as unknown as Message;
    const previous = createMessage({ title: "Monday Sealed Shrine" });
    await expect(isTitleChangeConfirmed(next, previous)).resolves.toBe(true);
    await expect(
      getGuildScheduleRefreshTrigger(next, previous),
    ).resolves.toEqual({
      type: "title-change",
      from: "Monday Sealed Shrine",
      to: "Tuesday Shrine",
    });
    await expect(isTitleChangeConfirmed(next, next)).resolves.toBe(false);
  });

  it("rejects title refreshes lacking a title, guild, or configured source", async () => {
    const message = createMessage();
    await expect(isTitleChangeConfirmed(message)).resolves.toBe(false);
    const guild = { channels: { fetch: jest.fn() } };
    await expect(
      isTitleChangeConfirmed({ ...message, guild, embeds: [] } as never),
    ).resolves.toBe(false);
    await expect(
      isTitleChangeConfirmed({
        ...message,
        guild,
        guildId: "unconfigured",
      } as never),
    ).resolves.toBe(false);
    expect(guild.channels.fetch).not.toHaveBeenCalled();
  });

  it("ignores irrelevant or unannounced channel renames", async () => {
    const listeners = new Map<string, (...args: never[]) => void>();
    registerGuildScheduleAnnouncementListener({
      on: jest.fn((event: string, handler: (...args: never[]) => void) =>
        listeners.set(event, handler),
      ),
    } as never);
    const channelFetch = jest.fn(async (_channelId: string) => ({
      type: ChannelType.GuildText,
      messages: {
        fetch: jest.fn(async () => ({
          first: () => ({
            embeds: [{ description: "Another run", fields: [] }],
          }),
        })),
      },
    }));
    const oldChannel = { type: ChannelType.GuildText, name: "old", guildId };
    const newChannel = {
      type: ChannelType.GuildText,
      name: "new",
      guildId,
      parentId: categoryId,
      id: "source-channel-id",
      guild: { channels: { fetch: channelFetch } },
    };
    const listener = listeners.get("channelUpdate")!;
    listener(
      oldChannel as never,
      { ...newChannel, type: ChannelType.GuildVoice } as never,
    );
    listener(oldChannel as never, { ...newChannel, name: "old" } as never);
    listener(
      oldChannel as never,
      { ...newChannel, parentId: "other" } as never,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(channelFetch).not.toHaveBeenCalled();
    listener(oldChannel as never, newChannel as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(channelFetch).toHaveBeenCalledWith(scheduleTextChannelId);
  });

  it("skips schedule publication when no bot member can be resolved", async () => {
    const guild = { members: { me: null }, client: { user: null } };
    await expect(
      publishGuildScheduleAnnouncement(
        guild as never,
        [],
        [],
        [],
        undefined,
        {} as never,
      ),
    ).resolves.toBeUndefined();
  });

  it("includes trigger details in the schedule refresh log", () => {
    expect(
      buildGuildScheduleRefreshLogMessage(
        createMessage(),
        { type: "channel-rename", previousChannelName: "old-shrine" },
        ["schedule"],
        [{ channelName: "new-shrine", timestamp: "<t:1:F>" }],
      ),
    ).toContain(
      'triggerReason="channel-rename" triggerChannel="source-channel-id" triggerRunTitle="Monday Sealed Shrine" previousChannelName="old-shrine"',
    );
  });

  it("includes timestamp change from and to values in the refresh log", () => {
    expect(
      buildGuildScheduleRefreshLogMessage(
        createMessage({ timestamp: "1799181000" }),
        {
          type: "timestamp-change",
          from: "1799177400",
          to: "1799181000",
        },
        [],
        [],
      ),
    ).toContain('timestampFrom="1799177400" timestampTo="1799181000"');
  });

  it("includes title change from and to values in the refresh log", () => {
    expect(
      buildGuildScheduleRefreshLogMessage(
        createMessage({ title: "Tuesday Sealed Shrine" }),
        {
          type: "title-change",
          from: "Monday Sealed Shrine",
          to: "Tuesday Sealed Shrine",
        },
        [],
        [],
      ),
    ).toContain(
      'titleFrom="Monday Sealed Shrine" titleTo="Tuesday Sealed Shrine"',
    );
  });

  it("extracts the timestamp from a schedule response", () => {
    expect(getScheduleTimestamp(createMessage())).toBe("1799177400");
  });

  it("detects a changed timestamp in an edited schedule response", () => {
    expect(
      isGuildScheduleTimestampChanged(
        createMessage({ timestamp: "1799177400" }),
        createMessage({ timestamp: "1799181000" }),
      ),
    ).toBe(true);
  });

  it("ignores an edited schedule response when its timestamp is unchanged", () => {
    expect(
      isGuildScheduleTimestampChanged(
        createMessage({ timestamp: "1799177400" }),
        createMessage({ timestamp: "1799177400" }),
      ),
    ).toBe(false);
  });

  it("does not refresh a timestamp when an update has no cached old embed", () => {
    expect(
      isGuildScheduleTimestampChanged(
        { ...createMessage(), embeds: [] } as unknown as Message,
        createMessage({ timestamp: "1799181000" }),
      ),
    ).toBe(false);
  });

  it("detects when an edited schedule response clears its timestamp", () => {
    expect(
      isGuildScheduleTimestampChanged(
        createMessage({ timestamp: "1799177400" }),
        createMessage({ timestamp: null }),
      ),
    ).toBe(true);
  });

  it("recognizes a TBD schedule response as cleared", () => {
    expect(isClearedScheduleMessage(createMessage({ timestamp: null }))).toBe(
      true,
    );
  });

  it("recognizes the italicized Discord format for a cleared schedule", () => {
    expect(
      isClearedScheduleMessage({
        ...createMessage(),
        embeds: [
          {
            title: "Monday Sealed Shrine",
            description: "*Your Time: TBD*",
            fields: [],
          },
        ],
      } as unknown as Message),
    ).toBe(true);
  });

  it("allows a new TBD response from a clear command to be processed", () => {
    const message = createMessage({ timestamp: null });

    expect(isGuildScheduleSourceMessage(message)).toBe(true);
    expect(getScheduleTimestamp(message)).toBeUndefined();
    expect(isClearedScheduleMessage(message)).toBe(true);
  });

  it("extracts timestamps from italicized Discord schedule text", () => {
    expect(
      getScheduleTimestamp({
        ...createMessage(),
        embeds: [
          {
            title: "Monday Sealed Shrine",
            description: "*Your Time: <t:1799177400:F>*",
            fields: [],
          },
        ],
      } as unknown as Message),
    ).toBe("1799177400");
  });

  it("gets the latest prior schedule timestamp without filtering past times", async () => {
    const latestMessage = createMessage({ timestamp: "1" });
    const sourceMessage = {
      ...latestMessage,
      id: "current-message",
      channel: {
        messages: {
          fetch: jest.fn().mockResolvedValue(
            new Map([
              ["older", { ...latestMessage, id: "older", createdTimestamp: 1 }],
              [
                "latest",
                {
                  ...latestMessage,
                  id: "latest",
                  createdTimestamp: 2,
                  embeds: [
                    {
                      title: "Latest schedule",
                      description: "Your Time: <t:1:F>",
                      fields: [],
                    },
                  ],
                },
              ],
            ]) as never,
          ),
        },
      },
    } as unknown as Message;

    await expect(getLatestSentScheduleTimestamp(sourceMessage)).resolves.toBe(
      "1",
    );
  });

  it("ignores newer schedule-bot messages that are not schedule responses", async () => {
    const timestampMessage = createMessage({ timestamp: "1799177400" });
    const sourceMessage = {
      ...timestampMessage,
      id: "current-message",
      channel: {
        messages: {
          fetch: jest.fn().mockResolvedValue(
            new Map([
              [
                "timestamp",
                {
                  ...timestampMessage,
                  id: "timestamp",
                  createdTimestamp: 1,
                },
              ],
              [
                "newer-unrelated",
                {
                  ...timestampMessage,
                  id: "newer-unrelated",
                  createdTimestamp: 2,
                  embeds: [],
                },
              ],
            ]) as never,
          ),
        },
      },
    } as unknown as Message;

    await expect(getLatestSentScheduleTimestamp(sourceMessage)).resolves.toBe(
      "1799177400",
    );
  });

  it("does not fall back to an older timestamp after a prior clear", async () => {
    const sourceMessage = {
      ...createMessage(),
      id: "current-message",
      channel: {
        messages: {
          fetch: jest.fn().mockResolvedValue(
            new Map([
              [
                "older",
                {
                  ...createMessage(),
                  id: "older",
                  createdTimestamp: 1,
                },
              ],
              [
                "cleared",
                {
                  ...createMessage({ timestamp: null }),
                  id: "cleared",
                  createdTimestamp: 2,
                },
              ],
            ]) as never,
          ),
        },
      },
    } as unknown as Message;

    await expect(getLatestSentScheduleTimestamp(sourceMessage)).resolves.toBe(
      undefined,
    );
  });

  it("finds the announced title for a channel from the live announcement", async () => {
    const channelUrl = `https://discord.com/channels/${guildId}/source-channel-id`;
    const guild = {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          type: 0,
          messages: {
            fetch: jest.fn().mockResolvedValue({
              first: () => ({
                embeds: [
                  {
                    description: `**[Monday Sealed Shrine](${channelUrl})**\n<t:1:F> (<t:1:R>)\nâ†ª [#source-channel](${channelUrl})`,
                  },
                ],
              }),
            } as never),
          },
        } as never),
      },
    } as unknown as NonNullable<Message["guild"]>;

    await expect(
      getAnnouncedTitleForChannel(guild, [scheduleTextChannelId], channelUrl),
    ).resolves.toBe("Monday Sealed Shrine");
  });

  it("returns undefined when a channel has no entry in the live announcement", async () => {
    const channelUrl = `https://discord.com/channels/${guildId}/source-channel-id`;
    const guild = {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          type: 0,
          messages: {
            fetch: jest.fn().mockResolvedValue({
              first: () => ({
                embeds: [
                  {
                    description:
                      "**[Other Run](https://discord.com/channels/other/other)**",
                  },
                ],
              }),
            } as never),
          },
        } as never),
      },
    } as unknown as NonNullable<Message["guild"]>;

    await expect(
      getAnnouncedTitleForChannel(guild, [scheduleTextChannelId], channelUrl),
    ).resolves.toBeUndefined();
  });

  it("finds an identifier present in the latest announcement", async () => {
    const guild = {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          type: 0,
          messages: {
            fetch: jest.fn().mockResolvedValue({
              first: () => ({
                embeds: [
                  {
                    description: "**[Monday Sealed Shrine](url)**",
                    fields: [],
                  },
                ],
              }),
            } as never),
          },
        } as never),
      },
    } as unknown as NonNullable<Message["guild"]>;

    await expect(
      isIdentifierAnnounced(
        guild,
        [scheduleTextChannelId],
        "Monday Sealed Shrine",
      ),
    ).resolves.toBe(true);
  });

  it("does not find an identifier absent from the latest announcement", async () => {
    const guild = {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          type: 0,
          messages: {
            fetch: jest.fn().mockResolvedValue({
              first: () => ({
                embeds: [{ description: "**[Other Run](url)**", fields: [] }],
              }),
            } as never),
          },
        } as never),
      },
    } as unknown as NonNullable<Message["guild"]>;

    await expect(
      isIdentifierAnnounced(
        guild,
        [scheduleTextChannelId],
        "Monday Sealed Shrine",
      ),
    ).resolves.toBe(false);
  });

  it("confirms a title change when the schedule bot posts a brand-new message instead of editing", async () => {
    const channelUrl = `https://discord.com/channels/${guildId}/source-channel-id`;
    const guild = {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          type: 0,
          messages: {
            fetch: jest.fn().mockResolvedValue({
              first: () => ({
                embeds: [
                  {
                    description: `**[Monday Sealed Shrine](${channelUrl})**\n<t:1:F> (<t:1:R>)\nâ†ª [#source-channel](${channelUrl})`,
                  },
                ],
              }),
            } as never),
          },
        } as never),
      },
    } as unknown as NonNullable<Message["guild"]>;
    const newMessage = {
      ...createMessage({ title: "Tuesday Sealed Shrine" }),
      guild,
      channel: {
        isTextBased: () => true,
        parentId: categoryId,
        id: "source-channel-id",
      },
    } as unknown as Message;

    await expect(isTitleChangeConfirmed(newMessage)).resolves.toBe(true);
  });

  it("does not confirm a title change for a channel with no live announcement entry", async () => {
    const guild = {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          type: 0,
          messages: {
            fetch: jest.fn().mockResolvedValue({
              first: () => ({
                embeds: [
                  {
                    description:
                      "**[Other Run](https://discord.com/channels/other/other)**",
                  },
                ],
              }),
            } as never),
          },
        } as never),
      },
    } as unknown as NonNullable<Message["guild"]>;
    const newMessage = {
      ...createMessage({ title: "Tuesday Sealed Shrine" }),
      guild,
      channel: {
        isTextBased: () => true,
        parentId: categoryId,
        id: "source-channel-id",
      },
    } as unknown as Message;

    await expect(isTitleChangeConfirmed(newMessage)).resolves.toBe(false);
  });
});
