import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { Client, GuildMember } from "discord.js";
import type { DiscordSettings } from "../types/discord-settings.js";
import type { GuildSchedule } from "../types/guild-schedule.js";
import type { SignupSheet } from "../types/signup-sheet.js";

const instanceTypes = [
  {
    name: "Endless Tower",
    emoji: "ET",
    keywords: ["ET"],
    maxAttempts: 2,
  },
  {
    name: "Others",
    emoji: "Other",
    keywords: [],
    maxAttempts: 0,
  },
];

const source = {
  categoryIds: ["category"],
  scheduleTextChannelIds: ["text-channel"],
  excludedChannelIds: ["excluded", "restricted"],
  roleRestrictedChannels: { restricted: "role" },
};
const guildScheduleSourceByGuild: Record<
  string,
  DiscordSettings["guildScheduleSourceByGuild"][string]
> = {
  guild: source,
};
const cooldownInstanceTypesByGuild: Record<string, typeof instanceTypes> = {
  guild: instanceTypes,
};
const multiplierInstanceTypesByGuild: Record<string, string[]> = { guild: [] };
jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS: {
    guildScheduleSourceByGuild,
    cooldownInstanceTypesByGuild,
    multiplierInstanceTypesByGuild,
  },
}));

const getActiveGuildSchedules =
  jest.fn<
    typeof import("../services/guild-schedule.service.js").getActiveGuildSchedules
  >();
jest.unstable_mockModule("../services/guild-schedule.service.js", () => ({
  getActiveGuildSchedules,
}));

const getGuildSignupSheets =
  jest.fn<
    typeof import("../services/signup-sheet.service.js").getGuildSignupSheets
  >();
jest.unstable_mockModule("../services/signup-sheet.service.js", () => ({
  getGuildSignupSheets,
}));

const loggerWarn = jest.fn();
jest.unstable_mockModule("../utils/logger.js", () => ({
  logger: {
    log: jest.fn(),
    warn: loggerWarn,
    error: jest.fn(),
  },
}));

const { getBotDashboardScheduleSection } = await import("./dashboard.js");

const member = { id: "user" } as GuildMember;
const guild = { id: "guild", name: "Guild" };
const client = {
  guilds: {
    fetch: jest.fn(async () => ({
      ...guild,
      members: { fetch: jest.fn(async () => member) },
    })),
  },
} as unknown as Client;

const schedule = (
  overrides: Partial<GuildSchedule> = {},
): GuildSchedule => ({
  title: "Endless Tower",
  timestamp: "<t:1795716000:F>",
  channelId: "channel",
  channelName: "runs",
  instanceTypes: ["Endless Tower"],
  isSignedUp: false,
  isReserve: false,
  ...overrides,
});

beforeEach(() => {
  getActiveGuildSchedules.mockResolvedValue([]);
  getGuildSignupSheets.mockResolvedValue({});
});

describe("getBotDashboardScheduleSection", () => {
  it("uses configured exclusions only for available runs", async () => {
    getActiveGuildSchedules.mockResolvedValueOnce([schedule()]);

    await expect(
      getBotDashboardScheduleSection(
        client,
        "guild",
        "user",
        "available-runs",
      ),
    ).resolves.toEqual({
      availableRuns: [
        expect.objectContaining({
          id: "channel:1795716000000",
          channelId: "channel",
          role: null,
        }),
      ],
    });
    expect(getActiveGuildSchedules).toHaveBeenCalledWith(
      expect.objectContaining({ id: "guild" }),
      member,
      ["category"],
      ["excluded"],
      undefined,
      source.roleRestrictedChannels,
      { includedChannelIds: ["text-channel"] },
    );

    await getBotDashboardScheduleSection(
      client,
      "guild",
      "user",
      "upcoming-runs",
    );
    expect(getActiveGuildSchedules).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "guild" }),
      member,
      ["category"],
      [],
      undefined,
      source.roleRestrictedChannels,
      { includedChannelIds: ["text-channel"] },
    );
  });

  it("logs signup-sheet read failures and still maps schedule metadata", async () => {
    getActiveGuildSchedules.mockResolvedValueOnce([
      schedule({ isSignedUp: true, charNote: "Alice" }),
    ]);
    getGuildSignupSheets.mockRejectedValueOnce(new Error("read failed"));

    const result = await getBotDashboardScheduleSection(
      client,
      "guild",
      "user",
      "upcoming-runs",
    );

    expect(result.upcomingRuns?.[0]).toMatchObject({
      organizerName: null,
      characterName: "Alice",
      isTbc: false,
    });
    expect(loggerWarn).toHaveBeenCalledWith(
      "Could not read signup sheets for dashboard runs:",
      expect.any(Error),
    );
  });

  it("maps missing schedule metadata to safe dashboard defaults", async () => {
    getActiveGuildSchedules.mockResolvedValueOnce([
      schedule({
        timestamp: "not-a-timestamp",
        channelId: undefined,
        channelName: undefined as unknown as string,
        instanceTypes: undefined,
      }),
    ]);

    const result = await getBotDashboardScheduleSection(
      client,
      "guild",
      "user",
      "available-runs",
    );

    expect(result.availableRuns).toEqual([
      {
        id: ":0",
        channelId: "",
        channelName: null,
        title: "Endless Tower",
        organizerName: null,
        timestamp: 0,
        instanceType: null,
        role: null,
        characterName: null,
        isTbc: false,
      },
    ]);
  });

  it("reads available runs from a text-channel-only source without exclusions", async () => {
    const textOnlySource = {
      categoryIds: [],
      scheduleTextChannelIds: ["text-only"],
    };
    guildScheduleSourceByGuild["text-only-guild"] = textOnlySource;
    const textOnlyClient = {
      guilds: {
        fetch: jest.fn(async () => ({
          id: "text-only-guild",
          name: "Text Only",
          members: { fetch: jest.fn(async () => member) },
        })),
      },
    } as unknown as Client;
    getActiveGuildSchedules.mockResolvedValueOnce([]);

    try {
      await getBotDashboardScheduleSection(
        textOnlyClient,
        "text-only-guild",
        "user",
        "available-runs",
      );

      expect(getActiveGuildSchedules).toHaveBeenCalledWith(
        expect.objectContaining({ id: "text-only-guild" }),
        member,
        [],
        [],
        undefined,
        undefined,
        { includedChannelIds: ["text-only"] },
      );
    } finally {
      delete guildScheduleSourceByGuild["text-only-guild"];
    }
  });

  it("maps signup details and includes non-zero Others cooldowns", async () => {
    const signupSheet: SignupSheet = {
      guildId: "guild",
      channelId: "channel",
      title: "Run",
      organizerName: "Organizer",
      organizerAvatarUrl: "",
      partySizes: [1],
      slots: [
        {
          number: 1,
          role: "Tank",
          signupUserId: "user",
          signupDisplayName: "Alice",
          charNote: "Alice",
          isTbc: true,
        },
      ],
      reserves: [],
      notes: null,
      thumbnailUrl: null,
      color: null,
      instanceType: null,
      timestamp: null,
      scheduleTimezone: null,
      serverTimezone: null,
    };
    getGuildSignupSheets.mockResolvedValueOnce({ channel: signupSheet });
    getActiveGuildSchedules.mockResolvedValueOnce([
      schedule({ isSignedUp: true }),
      schedule({
        title: "Unknown Instance",
        instanceTypes: [],
        isSignedUp: true,
        channelId: "other",
      }),
    ]);

    const runs = await getBotDashboardScheduleSection(
      client,
      "guild",
      "user",
      "upcoming-runs",
    );
    expect(runs.upcomingRuns?.[0]).toMatchObject({
      role: "Tank",
      characterName: "Alice",
      isTbc: true,
      signupCount: 1,
      slotCount: 1,
      reserveCount: 0,
    });

    getActiveGuildSchedules.mockResolvedValueOnce([
      schedule({
        title: "Unknown Instance",
        instanceTypes: [],
        isSignedUp: true,
      }),
    ]);
    const cooldowns = await getBotDashboardScheduleSection(
      client,
      "guild",
      "user",
      "cooldowns",
    );
    expect(cooldowns.cooldowns?.instances).toEqual([
      expect.objectContaining({ name: "Endless Tower", attempts: 0 }),
      expect.objectContaining({ name: "Others", attempts: 1 }),
    ]);
    expect(cooldowns.cooldowns?.disclaimer).toBe(
      "Counts include all applicable Botbito servers you can access; in-game lockouts may differ.",
    );
  });

  it("combines equivalent cooldown types across accessible guilds", async () => {
    const aliasedTower = {
      ...instanceTypes[0]!,
      name: "Tower Challenge",
      keywords: ["ET"],
      maxAttempts: 4,
      emoji: "TC",
    };
    guildScheduleSourceByGuild.second = source;
    cooldownInstanceTypesByGuild.second = [aliasedTower];
    multiplierInstanceTypesByGuild.second = [];
    const secondMember = { id: "user" } as GuildMember;
    const multiGuildClient = {
      guilds: {
        fetch: jest.fn(async (id: string) => ({
          id,
          name: id,
          members: {
            fetch: jest.fn(async () => (id === "guild" ? member : secondMember)),
          },
        })),
      },
    } as unknown as Client;
    getActiveGuildSchedules
      .mockResolvedValueOnce([schedule({ isSignedUp: true })])
      .mockResolvedValueOnce([
        {
          ...schedule({ isReserve: true }),
          title: "ET run",
          instanceTypes: ["ET"],
        },
      ]);

    try {
      const result = await getBotDashboardScheduleSection(
        multiGuildClient,
        "guild",
        "user",
        "cooldowns",
      );
      expect(result.cooldowns?.instances).toEqual([
        {
          name: "Endless Tower",
          emoji: "ET",
          attempts: 2,
          maximumAttempts: 4,
          availableAt: expect.any(String),
        },
        {
          name: "Others",
          emoji: "Other",
          attempts: 0,
          maximumAttempts: 0,
          availableAt: expect.any(String),
        },
      ]);
    } finally {
      delete guildScheduleSourceByGuild.second;
      delete cooldownInstanceTypesByGuild.second;
      delete multiplierInstanceTypesByGuild.second;
    }
  });

  it("skips configured cooldown guilds the member cannot access", async () => {
    guildScheduleSourceByGuild.second = source;
    cooldownInstanceTypesByGuild.second = [
      { ...instanceTypes[0]!, name: "Second Guild Type" },
    ];
    multiplierInstanceTypesByGuild.second = [];
    const multiGuildClient = {
      guilds: {
        fetch: jest.fn(async (id: string) => ({
          id,
          name: id,
          members: {
            fetch: jest.fn(async () => {
              if (id === "second") throw Object.assign(new Error("not found"), {
                code: 10007,
              });
              return member;
            }),
          },
        })),
      },
    } as unknown as Client;
    getActiveGuildSchedules.mockResolvedValueOnce([
      schedule({ isSignedUp: true }),
    ]);

    try {
      const result = await getBotDashboardScheduleSection(
        multiGuildClient,
        "guild",
        "user",
        "cooldowns",
      );
      expect(result.cooldowns?.instances).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "Endless Tower",
            attempts: 1,
          }),
        ]),
      );
      expect(result.cooldowns?.instances).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "Second Guild Type" }),
        ]),
      );
      expect(loggerWarn).not.toHaveBeenCalledWith(
        expect.stringContaining("Skipping inaccessible guild"),
      );
    } finally {
      delete guildScheduleSourceByGuild.second;
      delete cooldownInstanceTypesByGuild.second;
      delete multiplierInstanceTypesByGuild.second;
    }
  });

  it("rethrows inaccessible errors from the requested cooldown guild", async () => {
    getActiveGuildSchedules.mockRejectedValueOnce(
      Object.assign(new Error("missing member"), { code: 10007 }),
    );

    await expect(
      getBotDashboardScheduleSection(
        client,
        "guild",
        "user",
        "cooldowns",
      ),
    ).rejects.toMatchObject({ code: 10007 });
  });

  it("rethrows non-access errors from secondary cooldown guilds", async () => {
    guildScheduleSourceByGuild.second = source;
    cooldownInstanceTypesByGuild.second = instanceTypes;
    multiplierInstanceTypesByGuild.second = [];
    const multiGuildClient = {
      guilds: {
        fetch: jest.fn(async (id: string) => ({
          id,
          name: id,
          members: { fetch: jest.fn(async () => member) },
        })),
      },
    } as unknown as Client;
    getActiveGuildSchedules
      .mockResolvedValueOnce([schedule({ isSignedUp: true })])
      .mockRejectedValueOnce(new Error("Sheets read failed"));

    try {
      await expect(
        getBotDashboardScheduleSection(
          multiGuildClient,
          "guild",
          "user",
          "cooldowns",
        ),
      ).rejects.toThrow("Sheets read failed");
    } finally {
      delete guildScheduleSourceByGuild.second;
      delete cooldownInstanceTypesByGuild.second;
      delete multiplierInstanceTypesByGuild.second;
    }
  });

  it("returns no schedules when the guild has no usable schedule source", async () => {
    const missingSourceClient = {
      guilds: {
        fetch: jest.fn(async () => ({
          id: "unknown-guild",
          name: "Unknown Guild",
          members: { fetch: jest.fn(async () => member) },
        })),
      },
    } as unknown as Client;

    await expect(
      getBotDashboardScheduleSection(
        missingSourceClient,
        "unknown-guild",
        "user",
        "upcoming-runs",
      ),
    ).resolves.toEqual({ upcomingRuns: [] });
    expect(getActiveGuildSchedules).not.toHaveBeenCalled();
  });

  it("maps reserve signup metadata when the member is not a slot", async () => {
    getActiveGuildSchedules.mockResolvedValueOnce([
      schedule({ isReserve: true, charNote: undefined }),
    ]);
    getGuildSignupSheets.mockResolvedValueOnce({
      channel: {
        guildId: "guild",
        channelId: "channel",
        title: "Run",
        organizerName: "Organizer",
        organizerAvatarUrl: "",
        partySizes: [1],
        slots: [],
        reserves: [
          {
            userId: "user",
            displayName: "Alice",
            charNote: "Reserve Alice",
            isTbc: true,
          },
        ],
        notes: null,
        thumbnailUrl: null,
        color: null,
        instanceType: null,
        timestamp: null,
        scheduleTimezone: null,
        serverTimezone: null,
      },
    });

    const result = await getBotDashboardScheduleSection(
      client,
      "guild",
      "user",
      "upcoming-runs",
    );

    expect(result.upcomingRuns?.[0]).toMatchObject({
      role: "Reserve",
      characterName: "Reserve Alice",
      isTbc: true,
      signupCount: 0,
      slotCount: 0,
      reserveCount: 1,
    });
  });
});
