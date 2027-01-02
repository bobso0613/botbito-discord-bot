import { jest } from "@jest/globals";
import request from "supertest";
import { COMMAND_GUIDE } from "../constants/index.js";
import type { GuildSettings } from "../types/discord-settings.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import {
  createWebApi,
  WEB_APP_ORIGIN_ERROR_MESSAGE,
  type WebApiDependencies,
} from "./app.js";
import { createGuildRevalidator } from "./guild-revalidation.js";
import type { DiscordOAuthClient } from "./oauth.js";
import { PayoutIdentityUnavailableError } from "../services/payout-dashboard.service.js";

const guildMembership = {
  id: "guild-1",
  name: "Test Guild",
  iconUrl: null,
  owner: false,
  permissions: "32",
};

const user = {
  id: "user-1",
  username: "alice",
  tag: "alice#0001",
  globalName: "Alice",
  avatarUrl: null,
};

const sheet: SignupSheet = {
  guildId: "guild-1",
  channelId: "channel-1",
  title: "Run",
  organizerId: "user-1",
  organizerName: "Alice",
  organizerAvatarUrl: "",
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
};

const settings = {
  payoutSheetChannelId: "forum-1",
  guildScheduleSource: {
    categoryIds: [],
    scheduleTextChannelIds: [],
  },
  cooldownInstanceTypes: [],
  multiplierInstanceTypes: [],
  guildIcons: {},
} as GuildSettings;

const setup = (membership = guildMembership) => {
  const dependencies: WebApiDependencies = {
    oauth: {
      authorizationUrl: (state, verifier) =>
        new URL(
          `https://discord.example/oauth?state=${encodeURIComponent(state)}&verifier=${encodeURIComponent(verifier)}`,
        ),
      exchangeCode: jest
        .fn<DiscordOAuthClient["exchangeCode"]>()
        .mockResolvedValue("access-token"),
      getUser: jest.fn<DiscordOAuthClient["getUser"]>().mockResolvedValue(user),
      getGuilds: jest
        .fn<DiscordOAuthClient["getGuilds"]>()
        .mockResolvedValue([membership]),
    } satisfies DiscordOAuthClient,
    knownGuildIds: ["guild-1"],
    payoutGuildIds: ["guild-1"],
    signupGuildIds: ["guild-1"],
    readGuildSettings: jest
      .fn<WebApiDependencies["readGuildSettings"]>()
      .mockResolvedValue(settings),
    readSignupSheets: jest
      .fn<WebApiDependencies["readSignupSheets"]>()
      .mockResolvedValue({ "channel-1": sheet }),
    readSignupExports: jest
      .fn<WebApiDependencies["readSignupExports"]>()
      .mockResolvedValue({
        run: {
          threadId: "thread-1",
          signupChannelId: "channel-1",
          contents: ["private roster"],
          participantUserIds: ["secret-user"],
        },
      }),
    readPayoutDetails: jest
      .fn<WebApiDependencies["readPayoutDetails"]>()
      .mockResolvedValue({
        pending: 1,
        shareReady: 2,
        distributed: 3,
        currency: "z",
      }),
    readPayoutSummary: jest
      .fn<WebApiDependencies["readPayoutSummary"]>()
      .mockResolvedValue({
        amount: "shareReady",
        payouts: [{ displayName: "alice", discordTag: "alice", amount: 2 }],
        total: 2,
        currency: "z",
      }),
    readPayoutStats: jest
      .fn<NonNullable<WebApiDependencies["readPayoutStats"]>>()
      .mockResolvedValue({
        personal: {
          amount: "overall",
          categories: [
            { name: "Test", emoji: "", amount: 2, joinedRuns: 1, totalRuns: 1 },
          ],
          overall: { amount: 2, joinedRuns: 1, totalRuns: 1 },
        },
        guild: {
          amount: "overall",
          categories: [
            { name: "Test", emoji: "", amount: 2, joinedRuns: 1, totalRuns: 1 },
          ],
          overall: { amount: 2, joinedRuns: 1, totalRuns: 1 },
        },
      }),
    readPayoutPendingShares: jest
      .fn<WebApiDependencies["readPayoutPendingShares"]>()
      .mockResolvedValue({
        personalAvailable: true,
        pendingShares: [
        {
          id: "run",
          runTitle: "Run",
          amount: 1,
          channelId: "channel-1",
          threadId: "thread-1",
          timestamp: 1_800_000_000_000,
          vendor: "Vendor",
          instanceEmojis: ["🪜"],
        },
        ],
      }),
    readDashboardTips: jest
      .fn<WebApiDependencies["readDashboardTips"]>()
      .mockResolvedValue({
        tips: [
          {
            id: "tip-1",
            from: {
              id: "user-1",
              displayName: "Alice",
              discordTag: "alice#0001",
            },
            to: {
              id: "user-2",
              displayName: "Bob",
              discordTag: "bob#0002",
            },
            amount: 123,
            timestamp: 1_800_000_000_000,
          },
        ],
      }),
    botOperations: {
      submit: jest
        .fn<WebApiDependencies["botOperations"]["submit"]>()
        .mockImplementation(async (operation) => ({
          operationId: operation.operationId,
          status: "succeeded",
          result: { echoed: operation.type },
          audit: {
            actor: operation.actor,
            guildId: operation.guildId,
            type: operation.type,
            action: operation.action,
            completedAt: "2026-01-01T00:00:00.000Z",
          },
        })),
      get: jest
        .fn<WebApiDependencies["botOperations"]["get"]>()
        .mockResolvedValue(null),
      getAccessibleSignupChannels: jest
        .fn<
          WebApiDependencies["botOperations"]["getAccessibleSignupChannels"]
        >()
        .mockImplementation(async (_guildId, _userId, channelIds) => [
          ...channelIds,
        ]),
      getDashboardScheduleSection: jest
        .fn<
          WebApiDependencies["botOperations"]["getDashboardScheduleSection"]
        >()
        .mockImplementation(async (_guildId, _userId, section) => {
          if (section === "cooldowns") {
            return {
              cooldowns: {
                rangeStart: "2026-01-01T00:00:00.000Z",
                rangeEnd: "2026-01-08T00:00:00.000Z",
                instances: [],
                disclaimer: "Test",
              },
            };
          }
          return section === "upcoming-runs"
            ? { upcomingRuns: [] }
            : { availableRuns: [] };
        }),
    },
  };
  return {
    dependencies,
    app: createWebApi({
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookies: false,
      dependencies,
    }),
  };
};

const login = async (app: ReturnType<typeof createWebApi>) => {
  const agent = request.agent(app);
  const authorization = await agent.get("/auth/discord").expect(302);
  const state = new URL(authorization.headers.location).searchParams.get(
    "state",
  );
  await agent
    .get(`/auth/discord/callback?code=code&state=${state}`)
    .expect(302);
  return agent;
};

describe("web API", () => {
  it("serves the current command guide without authentication", async () => {
    const { app } = setup();
    const response = await request(app).get("/api/commands").expect(200);

    expect(response.body.categories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Payout",
          commands: expect.arrayContaining([
            expect.objectContaining({
              name: "/releaseshare",
              audience: "Admin",
            }),
            expect.objectContaining({
              name: "/export",
              audience: "Run Organizer",
            }),
            expect.objectContaining({ name: "/payout", audience: "Member" }),
          ]),
        }),
        expect.objectContaining({
          name: "Signup Sheet",
          commands: expect.arrayContaining([
            expect.objectContaining({ name: "/show", audience: "Member" }),
          ]),
        }),
        expect.objectContaining({
          name: "Signup Schedule",
          commands: expect.arrayContaining([
            expect.objectContaining({ name: "/when", audience: "Member" }),
          ]),
        }),
      ]),
    );
    const returnedCommandNames = response.body.categories.flatMap(
      (category: { commands: Array<{ name: string }> }) =>
        category.commands.map((command) => command.name),
    );
    expect(returnedCommandNames.sort()).toEqual(
      COMMAND_GUIDE.map((command) => command.name).sort(),
    );
  });

  it("protects API routes with an authenticated session", async () => {
    const { app } = setup();
    await request(app).get("/api/me").expect(401);
    await request(app).get("/api/guilds").expect(401);
  });

  it("uses the URL origin for CORS while retaining the dashboard path for redirects", async () => {
    const { dependencies } = setup();
    const app = createWebApi({
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookies: false,
      appOrigin: "https://botbito.example/dashboard/",
      dependencies,
    });

    await request(app)
      .get("/api/me")
      .set("Origin", "https://botbito.example")
      .expect("Access-Control-Allow-Origin", "https://botbito.example")
      .expect(401);
    await request(app)
      .get("/auth/logout")
      .expect(302)
      .expect("location", "https://botbito.example/dashboard/");
  });

  it.each(["botbito.example", "localhost:5173"])(
    "requires the app origin to be an absolute HTTP(S) URL: %s",
    (appOrigin) => {
      const { dependencies } = setup();

      expect(() =>
        createWebApi({
          sessionSecret: "a-session-secret-with-at-least-32-characters",
          secureCookies: false,
          appOrigin,
          dependencies,
        }),
      ).toThrow(WEB_APP_ORIGIN_ERROR_MESSAGE);
    },
  );

  it("completes OAuth and returns normalized current-user and guild data", async () => {
    const { app } = setup();
    const agent = await login(app);
    await agent.get("/api/me").expect(200, {
      user: { ...user, displayName: "Alice" },
    });
    const guilds = await agent.get("/api/guilds").expect(200);
    expect(guilds.body).toEqual({
      guilds: [
        {
          id: guildMembership.id,
          name: guildMembership.name,
          iconUrl: guildMembership.iconUrl,
          isPayoutEnabled: true,
          isSignupEnabled: true,
          permissions: { administrator: false, manageGuild: true },
        },
      ],
    });
  });

  it("single-flights concurrent guild revalidation for one session", async () => {
    let release!: (value: (typeof guildMembership)[]) => void;
    const gate = new Promise<(typeof guildMembership)[]>((resolve) => {
      release = resolve;
    });
    const getGuilds = jest
      .fn<DiscordOAuthClient["getGuilds"]>()
      .mockReturnValue(gate);
    const revalidate = createGuildRevalidator(getGuilds);

    const responses = Promise.all(
      Array.from({ length: 6 }, () => revalidate("session-1", "access-token")),
    );
    expect(getGuilds).toHaveBeenCalledTimes(1);
    release([guildMembership]);

    await expect(responses).resolves.toHaveLength(6);
    expect(getGuilds).toHaveBeenCalledTimes(1);
  });

  it("retries guild revalidation after a rejected refresh", async () => {
    const getGuilds = jest
      .fn<DiscordOAuthClient["getGuilds"]>()
      .mockRejectedValueOnce(new Error("OAuth unavailable"))
      .mockResolvedValueOnce([guildMembership]);
    const revalidate = createGuildRevalidator(getGuilds);

    await expect(revalidate("session-1", "access-token")).rejects.toThrow(
      "OAuth unavailable",
    );
    await expect(revalidate("session-1", "access-token")).resolves.toEqual([
      guildMembership,
    ]);
    expect(getGuilds).toHaveBeenCalledTimes(2);
  });

  it("refreshes stale session guild membership before API requests", async () => {
    const { app, dependencies } = setup();
    const agent = await login(app);
    const getGuilds = dependencies.oauth.getGuilds as jest.MockedFunction<
      DiscordOAuthClient["getGuilds"]
    >;
    const refreshedMembership = { ...guildMembership, name: "Refreshed Guild" };
    getGuilds.mockClear().mockResolvedValueOnce([refreshedMembership]);
    const dateSpy = jest
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 61_000);

    try {
      const response = await agent.get("/api/guilds").expect(200);
      expect(getGuilds).toHaveBeenCalledWith("access-token");
      expect(response.body.guilds).toEqual([
        expect.objectContaining({ name: "Refreshed Guild" }),
      ]);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("returns 401 when stale session guild revalidation fails", async () => {
    const { app, dependencies } = setup();
    const agent = await login(app);
    const getGuilds = dependencies.oauth.getGuilds as jest.MockedFunction<
      DiscordOAuthClient["getGuilds"]
    >;
    getGuilds.mockClear().mockRejectedValueOnce(new Error("OAuth unavailable"));
    const dateSpy = jest
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 61_000);

    try {
      await agent
        .get("/api/me")
        .expect(401, { error: "OAUTH_REVALIDATION_FAILED" });
      expect(getGuilds).toHaveBeenCalledTimes(1);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("rejects callback state replay or mismatch", async () => {
    const { app } = setup();
    const agent = request.agent(app);
    await agent.get("/auth/discord").expect(302);
    await agent
      .get("/auth/discord/callback?code=code&state=wrong")
      .expect(400, { error: "INVALID_OAUTH_STATE" });
  });

  it("reads guild state but strips private export contents", async () => {
    const { app } = setup();
    const agent = await login(app);
    await agent
      .get("/api/guilds/guild-1/settings")
      .expect(200)
      .expect((response) => {
        expect(response.body).not.toHaveProperty("notificationSettings");
      });
    const exports = await agent.get("/api/guilds/guild-1/exports").expect(200);
    expect(exports.body[0]).not.toHaveProperty("contents");
    expect(exports.body[0]).not.toHaveProperty("participantUserIds");
  });

  it("allows all members to read guild dashboard data", async () => {
    const { app, dependencies } = setup({
      ...guildMembership,
      permissions: "0",
    });
    const agent = await login(app);
    await agent.get("/api/guilds/guild-1/signup-sheets").expect(200);
    await agent.get("/api/guilds/guild-1/settings").expect(200);
    await agent.get("/api/guilds/guild-1/exports").expect(200);
    await agent.get("/api/guilds/guild-1/payout/summary").expect(200);
    await agent.get("/api/guilds/guild-1/payout/details").expect(200);
    expect(dependencies.readPayoutDetails).toHaveBeenCalledWith(
      "guild-1",
      "user-1",
    );
  });

  it("requires membership in configured guilds", async () => {
    const { app } = setup();
    const agent = await login(app);
    await agent
      .get("/api/guilds/other/settings")
      .expect(403, { error: "GUILD_FORBIDDEN" });
  });

  it("serves independently fetchable dashboard sections", async () => {
    const { app } = setup();
    const agent = await login(app);
    const sections = [
      ["summary", "guild"],
      ["payouts", "payout"],
      ["signups", "signups"],
      ["exports", "exports"],
      ["stats", "stats"],
      ["settings", "settings"],
      ["upcoming-runs", "upcomingRuns"],
      ["pending-shares", "pendingShares"],
      ["available-runs", "availableRuns"],
      ["cooldowns", "cooldowns"],
      ["tips", "tips"],
    ] as const;

    for (const [section, key] of sections) {
      const response = await agent
        .get(`/api/guilds/guild-1/dashboard/${section}`)
        .expect(200);
      expect(response.body).toHaveProperty(key);
    }
  });

  it("returns exact personal payout totals and linked pending shares", async () => {
    const { app, dependencies } = setup();
    const agent = await login(app);
    const payouts = await agent
      .get("/api/guilds/guild-1/dashboard/payouts")
      .expect(200);
    expect(payouts.body.payout.personal).toEqual({
      displayName: "Alice",
      discordTag: "alice#0001",
      pending: 1,
      shareReady: 2,
      distributed: 3,
    });
    const pendingShares = await agent
      .get("/api/guilds/guild-1/dashboard/pending-shares")
      .expect(200);
    expect(pendingShares.body).toEqual({
      personalAvailable: true,
      pendingShares: [
        {
          id: "run",
          runTitle: "Run",
          amount: 1,
          channelId: "channel-1",
          threadId: "thread-1",
          timestamp: 1_800_000_000_000,
          vendor: "Vendor",
          instanceEmojis: ["🪜"],
        },
      ],
    });
    expect(dependencies.readPayoutPendingShares).toHaveBeenCalledWith(
      "guild-1",
      "user-1",
    );
  });

  it("returns the authenticated user's dashboard tip history", async () => {
    const { app, dependencies } = setup();
    const agent = await login(app);

    const response = await agent
      .get("/api/guilds/guild-1/dashboard/tips")
      .expect(200);

    expect(response.body).toEqual({
      tips: [
        {
          id: "tip-1",
          from: {
            id: "user-1",
            displayName: "Alice",
            discordTag: "alice#0001",
          },
          to: {
            id: "user-2",
            displayName: "Bob",
            discordTag: "bob#0002",
          },
          amount: 123,
          timestamp: 1_800_000_000_000,
        },
      ],
    });
    expect(dependencies.readDashboardTips).toHaveBeenCalledWith(
      "guild-1",
      "user-1",
    );
  });

  it("requires authentication for dashboard tips", async () => {
    const { app } = setup();
    await request(app)
      .get("/api/guilds/guild-1/dashboard/tips")
      .expect(401, { error: "UNAUTHENTICATED" });
    const agent = await login(app);
    await agent
      .get("/api/guilds/other/dashboard/tips")
      .expect(403, { error: "GUILD_FORBIDDEN" });
  });

  it("reports uninitialized dashboard settings in section and aggregate reads", async () => {
    const { app, dependencies } = setup();
    (
      dependencies.readGuildSettings as jest.MockedFunction<
        WebApiDependencies["readGuildSettings"]
      >
    ).mockResolvedValue(null);
    const agent = await login(app);

    await agent
      .get("/api/guilds/guild-1/dashboard/settings")
      .expect(404, { error: "GUILD_SETTINGS_NOT_FOUND" });
    await agent
      .get("/api/guilds/guild-1/dashboard")
      .expect(404, { error: "GUILD_SETTINGS_NOT_FOUND" });
  });

  it("serves the dashboard aggregate expected by the web client", async () => {
    const { app } = setup();
    const agent = await login(app);
    const dashboard = await agent
      .get("/api/guilds/guild-1/dashboard")
      .expect(200);
    expect(dashboard.body).toMatchObject({
      guild: { id: "guild-1" },
      payout: {
        currency: "z",
        members: [
          {
            displayName: "alice",
            discordTag: "alice",
            pending: 2,
            shareReady: 2,
            distributed: 2,
          },
        ],
      },
      signups: [{ channelId: "channel-1", title: "Run" }],
      settings: { payoutChannelId: "forum-1" },
      stats: {
        personal: [{ name: "Test", amount: 2, joinedRuns: 1, totalRuns: 1 }],
        guild: [{ name: "Test", amount: 2, joinedRuns: 1, totalRuns: 1 }],
      },
    });
  });

  it("keeps personal payout data available when aggregate summaries fail", async () => {
    const { app, dependencies } = setup();
    jest
      .mocked(dependencies.readPayoutSummary)
      .mockRejectedValue(new Error("Guild summary unavailable"));
    const agent = await login(app);

    await agent
      .get("/api/guilds/guild-1/dashboard/payouts")
      .expect(200)
      .expect((response) => {
        expect(response.body.payout.personal).toEqual({
          displayName: "Alice",
          discordTag: "alice#0001",
          pending: 1,
          shareReady: 2,
          distributed: 3,
        });
      });
  });

  it("does not infer personal payouts from public summaries when the verified read fails", async () => {
    const { app, dependencies } = setup();
    jest
      .mocked(dependencies.readPayoutDetails)
      .mockRejectedValue(new Error("Personal payout unavailable"));
    const agent = await login(app);

    await agent
      .get("/api/guilds/guild-1/dashboard/payouts")
      .expect(200)
      .expect((response) => {
        expect(response.body.payout.personal).toBeNull();
      });
  });

  it("returns unavailable personal dashboard states while keeping guild stats", async () => {
    const { app, dependencies } = setup();
    jest
      .mocked(dependencies.readPayoutDetails)
      .mockRejectedValue(new PayoutIdentityUnavailableError());
    jest.mocked(dependencies.readPayoutStats!).mockResolvedValue({
      personal: null,
      guild: {
        amount: "overall",
        categories: [
          { name: "Test", emoji: "", amount: 2, joinedRuns: 1, totalRuns: 1 },
        ],
        overall: { amount: 2, joinedRuns: 1, totalRuns: 1 },
      },
    });
    jest.mocked(dependencies.readPayoutPendingShares).mockResolvedValue({
      personalAvailable: false,
      pendingShares: [],
    });
    const agent = await login(app);

    const payouts = await agent
      .get("/api/guilds/guild-1/dashboard/payouts")
      .expect(200);
    expect(payouts.body.payout.personal).toBeNull();
    const stats = await agent
      .get("/api/guilds/guild-1/dashboard/stats")
      .expect(200);
    expect(stats.body).toEqual({
      stats: {
        personal: null,
        guild: [
          { name: "Test", emoji: "", amount: 2, joinedRuns: 1, totalRuns: 1 },
        ],
      },
    });
    await agent
      .get("/api/guilds/guild-1/dashboard/pending-shares")
      .expect(200, { personalAvailable: false, pendingShares: [] });
    const aggregate = await agent
      .get("/api/guilds/guild-1/dashboard")
      .expect(200);
    expect(aggregate.body.payout.personal).toBeNull();
    expect(aggregate.body.stats.personal).toBeNull();
  });

  it("returns internal errors for unexpected stats and pending-share failures", async () => {
    const { app, dependencies } = setup();
    jest
      .mocked(dependencies.readPayoutStats!)
      .mockRejectedValue(new Error("Stats read failed"));
    jest
      .mocked(dependencies.readPayoutPendingShares)
      .mockRejectedValue(new Error("Pending share read failed"));
    const agent = await login(app);

    await agent
      .get("/api/guilds/guild-1/dashboard/stats")
      .expect(500, { error: "INTERNAL_ERROR" });
    await agent
      .get("/api/guilds/guild-1/dashboard/pending-shares")
      .expect(500, { error: "INTERNAL_ERROR" });
  });

  it("returns a structured error for direct unmapped payout details", async () => {
    const { app, dependencies } = setup();
    jest
      .mocked(dependencies.readPayoutDetails)
      .mockRejectedValue(new PayoutIdentityUnavailableError());
    const agent = await login(app);

    await agent
      .get("/api/guilds/guild-1/payout/details")
      .expect(409, {
        error: "PAYOUT_IDENTITY_UNAVAILABLE",
        personalAvailable: false,
      });
  });

  it("keeps payout unavailable state when all supporting summary reads fail", async () => {
    const { app, dependencies } = setup();
    jest
      .mocked(dependencies.readPayoutDetails)
      .mockRejectedValue(new PayoutIdentityUnavailableError());
    jest
      .mocked(dependencies.readPayoutSummary)
      .mockRejectedValue(new Error("Sheets unavailable"));
    const agent = await login(app);

    const response = await agent
      .get("/api/guilds/guild-1/dashboard/payouts")
      .expect(200);
    expect(response.body.payout.personal).toBeNull();
    expect(response.body.payout.totalPending).toBe(0);
  });

  it("does not replace a verified zero balance from an unverified summary tag", async () => {
    const { app, dependencies } = setup();
    jest.mocked(dependencies.readPayoutDetails).mockResolvedValue({
      pending: 0,
      shareReady: 0,
      distributed: 0,
      currency: "z",
    });
    const agent = await login(app);

    await agent
      .get("/api/guilds/guild-1/dashboard/payouts")
      .expect(200)
      .expect((response) => {
        expect(response.body.payout.personal).toEqual({
          displayName: "Alice",
          discordTag: "alice#0001",
          pending: 0,
          shareReady: 0,
          distributed: 0,
        });
      });
  });

  it("truncates amount decimals across payout and stats endpoints", async () => {
    const { app, dependencies } = setup();
    jest.mocked(dependencies.readPayoutDetails).mockResolvedValue({
      pending: 1.99,
      shareReady: 2.49,
      distributed: 3.01,
      currency: "z",
    });
    jest.mocked(dependencies.readPayoutSummary).mockResolvedValue({
      amount: "shareReady",
      payouts: [
        { displayName: "alice", discordTag: "alice", amount: 4.99 },
      ],
      total: 4.99,
      currency: "z",
    });
    jest.mocked(dependencies.readPayoutStats!).mockResolvedValue({
      personal: {
        amount: "overall",
        categories: [
          {
            name: "Test",
            emoji: "",
            amount: 5.99,
            joinedRuns: 1,
            totalRuns: 1,
          },
        ],
        overall: { amount: 5.99, joinedRuns: 1, totalRuns: 1 },
      },
      guild: {
        amount: "overall",
        categories: [
          {
            name: "Test",
            emoji: "",
            amount: 6.99,
            joinedRuns: 1,
            totalRuns: 1,
          },
        ],
        overall: { amount: 6.99, joinedRuns: 1, totalRuns: 1 },
      },
    });
    jest.mocked(dependencies.readPayoutPendingShares).mockResolvedValue({
      personalAvailable: true,
      pendingShares: [{
        id: "run",
        runTitle: "Run",
        amount: 7.99,
        channelId: "channel-1",
        threadId: "thread-1",
        timestamp: null,
        vendor: "Vendor",
        instanceEmojis: ["🪜"],
      }],
    });
    const agent = await login(app);

    const details = await agent
      .get("/api/guilds/guild-1/payout/details")
      .expect(200);
    expect(details.body).toMatchObject({
      pending: 1,
      shareReady: 2,
      distributed: 3,
    });
    const summary = await agent
      .get("/api/guilds/guild-1/payout/summary?amount=pending")
      .expect(200);
    expect(summary.body.payouts[0].amount).toBe(4);
    expect(summary.body.total).toBe(4);
    const dashboard = await agent
      .get("/api/guilds/guild-1/dashboard/payouts")
      .expect(200);
    expect(dashboard.body.payout.personal).toMatchObject({
      pending: 1,
      shareReady: 2,
      distributed: 3,
    });
    const stats = await agent
      .get("/api/guilds/guild-1/dashboard/stats")
      .expect(200);
    expect(stats.body.stats.personal[0].amount).toBe(5);
    expect(stats.body.stats.guild[0].amount).toBe(6);
    const pendingShares = await agent
      .get("/api/guilds/guild-1/dashboard/pending-shares")
      .expect(200);
    expect(pendingShares.body.pendingShares[0].amount).toBe(7);
  });

  it("accepts logout as GET", async () => {
    const { app } = setup();
    const agent = await login(app);
    await agent.get("/auth/logout").expect(302).expect("location", "/");
    await agent.get("/api/me").expect(401);
  });

  it("submits authenticated mutations to the bot operation boundary", async () => {
    const { app, dependencies } = setup();
    const agent = await login(app);
    const response = await agent
      .post("/api/guilds/guild-1/signup-sheets/channel-1/actions")
      .set("Idempotency-Key", "test-operation-1")
      .send({ action: "remove", payload: { position: "1" } })
      .expect(200);
    expect(response.body).toMatchObject({
      operationId: "test-operation-1",
      status: "succeeded",
    });
    expect(dependencies.botOperations.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "signup-action",
        guildId: "guild-1",
        channelId: "channel-1",
        action: "remove",
        actor: expect.objectContaining({ userId: "user-1" }),
      }),
    );
  });

  it("filters signup sheets and exports from inaccessible channels", async () => {
    const { app, dependencies } = setup();
    (
      dependencies.botOperations
        .getAccessibleSignupChannels as jest.MockedFunction<
        WebApiDependencies["botOperations"]["getAccessibleSignupChannels"]
      >
    ).mockResolvedValue([]);
    const agent = await login(app);
    await agent.get("/api/guilds/guild-1/signup-sheets").expect(200, []);
    await agent
      .get("/api/guilds/guild-1/signup-sheets/channel-1")
      .expect(404, { error: "SIGNUP_SHEET_NOT_FOUND" });
    await agent.get("/api/guilds/guild-1/exports").expect(200, []);
    const dashboard = await agent
      .get("/api/guilds/guild-1/dashboard")
      .expect(200);
    expect(dashboard.body.signups).toEqual([]);
    expect(dashboard.body.exports).toEqual([]);
  });

  it("rejects payout routes outside configured payout guilds", async () => {
    const { dependencies } = setup();
    dependencies.payoutGuildIds = [];
    const scoped = createWebApi({
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookies: false,
      dependencies,
    });
    const agent = await login(scoped);
    await agent
      .get("/api/guilds/guild-1/payout/details")
      .expect(403, { error: "PAYOUT_GUILD_FORBIDDEN" });
    await agent
      .post("/api/guilds/guild-1/payouts/releases")
      .send({ userId: "user-2", channelId: "channel-1", amount: 10 })
      .expect(403, { error: "PAYOUT_GUILD_FORBIDDEN" });
    await agent
      .get("/api/guilds/guild-1/dashboard/tips")
      .expect(403, { error: "PAYOUT_GUILD_FORBIDDEN" });
  });

  it("rejects non-positive payout release amounts at the web boundary", async () => {
    const { app, dependencies } = setup();
    const agent = await login(app);
    await agent
      .post("/api/guilds/guild-1/payouts/releases")
      .send({ userId: "user-2", channelId: "channel-1", amount: -1 })
      .expect(400, { error: "INVALID_OPERATION" });
    expect(dependencies.botOperations.submit).not.toHaveBeenCalled();
  });

  it("delegates action-specific authorization to the bot boundary", async () => {
    const { app } = setup({ ...guildMembership, permissions: "0" });
    const agent = await login(app);
    await agent
      .post("/api/guilds/guild-1/exports")
      .send({ action: "export", signupChannelId: "channel-1" })
      .expect(200);
    await agent
      .patch("/api/guilds/guild-1/settings")
      .send({ patch: { payoutChannelId: "forum-2" } })
      .expect(403, { error: "ADMINISTRATOR_REQUIRED" });
  });

  it("returns explicit 409 results for unsafe operations", async () => {
    const { app, dependencies } = setup();
    (
      dependencies.botOperations.submit as jest.MockedFunction<
        typeof dependencies.botOperations.submit
      >
    ).mockImplementationOnce(async (operation) => ({
      operationId: operation.operationId,
      status: "manual-review",
      result: {
        error: "ManualReviewError",
        message: "Manual correction required.",
      },
      audit: {
        actor: operation.actor,
        guildId: operation.guildId,
        type: operation.type,
        completedAt: "2026-01-01T00:00:00.000Z",
      },
    }));
    const agent = await login(app);
    await agent
      .post("/api/guilds/guild-1/payouts/releases")
      .send({ userId: "user-2", channelId: "channel-1", amount: 10 })
      .expect(409)
      .expect((response) => {
        expect(response.body.status).toBe("manual-review");
      });
  });

  it("returns 503 when the bot operation service is unavailable", async () => {
    const { app, dependencies } = setup();
    (
      dependencies.botOperations.submit as jest.MockedFunction<
        typeof dependencies.botOperations.submit
      >
    ).mockRejectedValueOnce(
      new (
        await import("./bot-operation-client.js")
      ).BotOperationUnavailableError("Bot operation service unavailable."),
    );
    const agent = await login(app);
    await agent
      .post("/api/guilds/guild-1/signup-sheets/channel-1/actions")
      .send({ action: "add", payload: { input: "2" } })
      .expect(503, {
        error: "BOT_OPERATION_SERVICE_UNAVAILABLE",
        message: "Bot operation service unavailable.",
      });
  });

  it("preserves dashboard bot rejection statuses", async () => {
    const { app, dependencies } = setup();
    (
      dependencies.botOperations
        .getDashboardScheduleSection as jest.MockedFunction<
        typeof dependencies.botOperations.getDashboardScheduleSection
      >
    ).mockRejectedValueOnce(
      new (
        await import("./bot-operation-client.js")
      ).BotDashboardRequestError(
        404,
        "DASHBOARD_RESOURCE_NOT_FOUND",
      ),
    );
    const agent = await login(app);

    await agent
      .get("/api/guilds/guild-1/dashboard/cooldowns")
      .expect(404, { error: "DASHBOARD_RESOURCE_NOT_FOUND" });
  });

  it("refreshes known guilds and scopes before evaluating API routes", async () => {
    const { dependencies } = setup();
    const refreshedDependencies = {
      ...dependencies,
      knownGuildIds: [],
      payoutGuildIds: [],
      signupGuildIds: [],
      readKnownGuildIds: jest
        .fn<NonNullable<WebApiDependencies["readKnownGuildIds"]>>()
        .mockResolvedValue(["guild-1"]),
      readGuildScopes: jest
        .fn<NonNullable<WebApiDependencies["readGuildScopes"]>>()
        .mockResolvedValue({
          payoutGuildIds: ["guild-1"],
          signupGuildIds: ["guild-1"],
        }),
    };
    const refreshedApp = createWebApi({
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookies: false,
      dependencies: refreshedDependencies,
    });
    const agent = await login(refreshedApp);

    const guilds = await agent.get("/api/guilds").expect(200);
    expect(guilds.body.guilds).toEqual([
      expect.objectContaining({
        id: "guild-1",
        isPayoutEnabled: true,
        isSignupEnabled: true,
      }),
    ]);
    await agent
      .post("/api/guilds/guild-1/payouts/releases")
      .send({ userId: "user-2", channelId: "channel-1", amount: 10 })
      .expect(200);
    await agent
      .post("/api/guilds/guild-1/signup-sheets/channel-1/actions")
      .send({ action: "add", payload: { input: "1" } })
      .expect(200);
  });

  it("deduplicates concurrent configuration refreshes", async () => {
    const { dependencies } = setup();
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const refreshed = new Promise<readonly string[]>((resolve) => {
      release = () => resolve(["guild-1"]);
    });
    const readKnownGuildIds = jest.fn<
      NonNullable<WebApiDependencies["readKnownGuildIds"]>
    >(() => {
      markStarted();
      return refreshed;
    });
    const scoped = createWebApi({
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookies: false,
      dependencies: {
        ...dependencies,
        readKnownGuildIds,
      },
    });
    const agent = await login(scoped);
    readKnownGuildIds.mockClear();

    const first = agent.get("/api/me").then((response) => response);
    const second = agent.get("/api/guilds").then((response) => response);
    await started;
    release();
    await Promise.all([first, second]);

    expect(readKnownGuildIds).toHaveBeenCalledTimes(1);
  });

  it("caches payout summary and stats reads across dashboard requests", async () => {
    const { app, dependencies } = setup();
    const agent = await login(app);

    await agent.get("/api/guilds/guild-1/payout/summary").expect(200);
    await agent.get("/api/guilds/guild-1/payout/summary").expect(200);
    expect(dependencies.readPayoutSummary).toHaveBeenCalledTimes(1);

    await agent.get("/api/guilds/guild-1/dashboard").expect(200);
    await agent.get("/api/guilds/guild-1/dashboard").expect(200);
    expect(dependencies.readPayoutStats).toHaveBeenCalledTimes(1);
    expect(dependencies.readPayoutSummary).toHaveBeenCalledTimes(3);
  });

  it("retains exports when their live signup sheet has been deleted", async () => {
    const { app, dependencies } = setup();
    (
      dependencies.readSignupSheets as jest.MockedFunction<
        WebApiDependencies["readSignupSheets"]
      >
    ).mockResolvedValue({});
    const agent = await login(app);

    await agent.get("/api/guilds/guild-1/signup-sheets").expect(200, []);
    const exports = await agent.get("/api/guilds/guild-1/exports").expect(200);
    expect(exports.body).toEqual([
      expect.objectContaining({
        runKey: "run",
        threadId: "thread-1",
        signupChannelId: "channel-1",
      }),
    ]);
  });

  it("shows legacy exports only to users with Manage Guild", async () => {
    const withoutManage = setup({
      ...guildMembership,
      permissions: "8",
    });
    (
      withoutManage.dependencies.readSignupExports as jest.MockedFunction<
        WebApiDependencies["readSignupExports"]
      >
    ).mockResolvedValue({
      legacy: {
        threadId: "legacy-thread",
        contents: ["legacy"],
      },
    });
    const ordinary = await login(withoutManage.app);
    await ordinary.get("/api/guilds/guild-1/exports").expect(200, []);

    const withManage = setup();
    (
      withManage.dependencies.readSignupExports as jest.MockedFunction<
        WebApiDependencies["readSignupExports"]
      >
    ).mockResolvedValue({
      legacy: {
        threadId: "legacy-thread",
        contents: ["legacy"],
      },
    });
    const manager = await login(withManage.app);
    const response = await manager
      .get("/api/guilds/guild-1/exports")
      .expect(200);
    expect(response.body).toEqual([
      expect.objectContaining({
        runKey: "legacy",
        threadId: "legacy-thread",
      }),
    ]);
  });
});
