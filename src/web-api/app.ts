import cors from "cors";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import session from "express-session";
import helmet from "helmet";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { logger } from "../utils/logger.js";
import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import type { GuildSettings } from "../types/discord-settings.js";
import type {
  PayoutAmount,
  PayoutDetails,
  PayoutSummary,
} from "../types/payout.js";
import type {
  DashboardPendingSharesResult,
} from "../services/payout-dashboard.service.js";
import { PayoutIdentityUnavailableError } from "../services/payout-dashboard.service.js";
import type { DashboardTipsResponse } from "../services/tip-dashboard.service.js";
import type { ExportHistory } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import type { PayoutStats } from "../types/stats.js";
import {
  toExportMetadataDto,
  toGuildSettingsDto,
  toSignupSheetDto,
} from "./dto.js";
import { createOAuthState, type DiscordOAuthClient } from "./oauth.js";
import type { DashboardGuildMembership, DashboardUser } from "./types.js";
import { createGuildRevalidator } from "./guild-revalidation.js";
import {
  BotDashboardRequestError,
  BotOperationUnavailableError,
  type BotOperation,
  type BotOperationClient,
} from "./bot-operation-client.js";
import type {
  BotOperationActor,
  BotOperationRecord,
} from "../internal-bot/types.js";
import {
  emptyPayoutSummary,
  toPayoutDetailsDto,
  toPayoutSummaryDto,
  toDashboardExports,
  toDashboardPayouts,
  toDashboardSettings,
  toDashboardSignups,
  toDashboardStats,
  toDashboardSummary,
} from "./dashboard.js";
import { getCommandCategories } from "../constants/command-guide.js";

export interface WebApiDependencies {
  oauth: DiscordOAuthClient;
  knownGuildIds: readonly string[];
  readKnownGuildIds?(): Promise<readonly string[]>;
  readGuildScopes?(): Promise<{
    payoutGuildIds: readonly string[];
    signupGuildIds: readonly string[];
  }>;
  payoutGuildIds?: readonly string[];
  signupGuildIds?: readonly string[];
  readGuildSettings(guildId: string): Promise<GuildSettings | null>;
  readSignupSheets(guildId: string): Promise<Record<string, SignupSheet>>;
  readSignupExports(guildId: string): Promise<ExportHistory>;
  readPayoutDetails(
    guildId: string,
    userId: string,
  ): Promise<PayoutDetails>;
  readPayoutSummary(
    guildId: string,
    amount?: PayoutAmount,
  ): Promise<PayoutSummary>;
  readPayoutStats?(
    guildId: string,
    userId: string,
  ): Promise<{ personal: PayoutStats | null; guild: PayoutStats }>;
  readPayoutPendingShares(
    guildId: string,
    userId: string,
  ): Promise<DashboardPendingSharesResult>;
  readDashboardTips(
    guildId: string,
    userId: string,
  ): Promise<DashboardTipsResponse>;
  botOperations: BotOperationClient;
}

export const WEB_APP_ORIGIN_ERROR_MESSAGE =
  "WEB_APP_ORIGIN must be an absolute URL (e.g. https://host/path/)";

export interface WebApiOptions {
  sessionSecret: string;
  secureCookies: boolean;
  appOrigin?: string;
  dependencies: WebApiDependencies;
  sessionStore?: session.Store;
}

type AuthenticatedRequest = Request & {
  session: session.Session & {
    user: DashboardUser;
    guilds: DashboardGuildMembership[];
  };
};

const sameValue = (left: string, right: string): boolean => {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
};

const asyncRoute =
  (handler: (request: Request, response: Response) => Promise<void>) =>
  (request: Request, response: Response, next: NextFunction): void => {
    void handler(request, response).catch(next);
  };

const getHttpLogStatus = (statusCode: number): string => {
  if (statusCode >= 500) return "error";
  if (statusCode >= 400) return "fail";
  return "success";
};

const cacheReader = <T>(
  reader: () => Promise<T>,
  key: string,
  values: Map<string, { expiresAt: number; value: Promise<T> }>,
): Promise<T> => {
  const cached = values.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = reader();
  values.set(key, { expiresAt: Date.now() + 30_000, value });
  void value.catch(() => values.delete(key));
  return value;
};

/** Builds the dashboard API; no route in this module writes bot-owned JSON. */
export const createWebApi = (options: WebApiOptions) => {
  let appOriginUrl: URL | undefined;
  if (options.appOrigin) {
    try {
      appOriginUrl = new URL(options.appOrigin);
    } catch (error) {
      throw new TypeError(WEB_APP_ORIGIN_ERROR_MESSAGE, { cause: error });
    }
    if (
      appOriginUrl.protocol !== "https:" &&
      appOriginUrl.protocol !== "http:"
    ) {
      throw new TypeError(WEB_APP_ORIGIN_ERROR_MESSAGE);
    }
  }

  const app = express();
  const knownGuildIds = new Set(options.dependencies.knownGuildIds);
  const payoutGuildIds = new Set(
    options.dependencies.payoutGuildIds ?? DISCORD_SETTINGS.payoutGuildIds,
  );
  const signupGuildIds = new Set(
    options.dependencies.signupGuildIds ?? knownGuildIds,
  );
  let configurationCheckedAt = 0;
  let configurationRefresh: Promise<void> | null = null;
  const summaryCache = new Map<
    string,
    { expiresAt: number; value: Promise<PayoutSummary> }
  >();
  const statsCache = new Map<
    string,
    {
      expiresAt: number;
      value: Promise<{ personal: PayoutStats | null; guild: PayoutStats }>;
    }
  >();
  const revalidateGuilds = createGuildRevalidator(
    options.dependencies.oauth.getGuilds,
  );
  const refreshConfiguration = (): Promise<void> => {
    if (
      !options.dependencies.readKnownGuildIds &&
      !options.dependencies.readGuildScopes
    ) {
      return Promise.resolve();
    }
    if (Date.now() - configurationCheckedAt < 60_000) {
      return configurationRefresh ?? Promise.resolve();
    }
    if (configurationRefresh) return configurationRefresh;
    configurationCheckedAt = Date.now();
    configurationRefresh = (async () => {
      try {
        const [refreshedGuilds, refreshedScopes] = await Promise.all([
          options.dependencies.readKnownGuildIds?.(),
          options.dependencies.readGuildScopes?.(),
        ]);
        if (refreshedGuilds) {
          knownGuildIds.clear();
          for (const guildId of refreshedGuilds) knownGuildIds.add(guildId);
        }
        if (refreshedScopes) {
          payoutGuildIds.clear();
          signupGuildIds.clear();
          for (const guildId of refreshedScopes.payoutGuildIds) {
            payoutGuildIds.add(guildId);
          }
          for (const guildId of refreshedScopes.signupGuildIds) {
            signupGuildIds.add(guildId);
          }
        }
      } catch (error) {
        logger.warn("Could not refresh bot guild configuration:", error);
      } finally {
        configurationRefresh = null;
      }
    })();
    return configurationRefresh;
  };
  const readPayoutSummary = (
    guildId: string,
    amount?: PayoutAmount,
  ): Promise<PayoutSummary> =>
    cacheReader(
      () => options.dependencies.readPayoutSummary(guildId, amount),
      `${guildId}:${amount ?? "default"}`,
      summaryCache,
    );
  const readPayoutStats = (
    guildId: string,
    userId: string,
  ): Promise<{ personal: PayoutStats | null; guild: PayoutStats } | null> => {
    if (!options.dependencies.readPayoutStats) return Promise.resolve(null);
    return cacheReader(
      () => options.dependencies.readPayoutStats!(guildId, userId),
      `${guildId}:${userId}`,
      statsCache,
    );
  };
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((request, response, next) => {
    const startedAt = Date.now();
    response.on("finish", () => {
      const status = getHttpLogStatus(response.statusCode);
      const user = request.session?.user;
      const context = [
        `webapi method=${request.method}`,
        `route=${JSON.stringify(request.path)}`,
        `status=${status}`,
        `httpStatus=${response.statusCode}`,
        `durationMs=${Date.now() - startedAt}`,
        ...(request.params?.guildId
          ? [`guildId=${request.params.guildId}`]
          : []),
        ...(user
          ? [`userId=${user.id}`, `username=${JSON.stringify(user.username)}`]
          : []),
      ].join(" ");
      if (response.statusCode >= 500) logger.error(context);
      else if (response.statusCode >= 400) logger.warn(context);
      else logger.log(context);
    });
    next();
  });
  app.use(helmet());
  if (appOriginUrl) {
    app.use(
      cors({
        origin: appOriginUrl.origin,
        credentials: true,
      }),
    );
  }
  app.use(
    session({
      name: "botbito.sid",
      secret: options.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: options.secureCookies,
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
      store: options.sessionStore,
    }),
  );
  app.use(express.json({ limit: "16kb" }));

  app.get(
    "/auth/discord",
    asyncRoute(async (request, response) => {
      const state = createOAuthState();
      request.session.oauthState = state;
      await new Promise<void>((resolve, reject) =>
        request.session.save((error) => (error ? reject(error) : resolve())),
      );
      response.redirect(
        options.dependencies.oauth
          .authorizationUrl(state.state, state.verifier)
          .toString(),
      );
    }),
  );

  app.get(
    "/auth/discord/callback",
    asyncRoute(async (request, response) => {
      const code =
        typeof request.query.code === "string" ? request.query.code : "";
      const returnedState =
        typeof request.query.state === "string" ? request.query.state : "";
      const savedState = request.session.oauthState;
      delete request.session.oauthState;
      if (!code || !savedState || !sameValue(returnedState, savedState.state)) {
        response.status(400).json({ error: "INVALID_OAUTH_STATE" });
        return;
      }
      const accessToken = await options.dependencies.oauth.exchangeCode(
        code,
        savedState.verifier,
      );
      const [user, guilds] = await Promise.all([
        options.dependencies.oauth.getUser(accessToken),
        options.dependencies.oauth.getGuilds(accessToken),
      ]);
      await new Promise<void>((resolve, reject) =>
        request.session.regenerate((error) =>
          error ? reject(error) : resolve(),
        ),
      );
      request.session.user = user;
      request.session.guilds = guilds;
      request.session.accessToken = accessToken;
      request.session.guildsCheckedAt = Date.now();
      await new Promise<void>((resolve, reject) =>
        request.session.save((error) => (error ? reject(error) : resolve())),
      );
      response.redirect(options.appOrigin ?? "/");
    }),
  );

  app.get(
    "/auth/logout",
    asyncRoute(async (request, response) => {
      await new Promise<void>((resolve, reject) =>
        request.session.destroy((error) => (error ? reject(error) : resolve())),
      );
      response.clearCookie("botbito.sid");
      response.redirect(options.appOrigin ?? "/");
    }),
  );

  app.get("/api/commands", (_request, response) => {
    response.json({ categories: getCommandCategories() });
  });

  app.use("/api", async (request, response, next) => {
    if (
      !request.session.user ||
      !request.session.guilds ||
      !request.session.accessToken
    ) {
      response.status(401).json({ error: "UNAUTHENTICATED" });
      return;
    }
    const membershipCacheAge =
      Date.now() - (request.session.guildsCheckedAt ?? 0);
    if (membershipCacheAge >= 60_000) {
      try {
        request.session.guilds = await revalidateGuilds(
          request.sessionID,
          request.session.accessToken,
        );
        request.session.guildsCheckedAt = Date.now();
      } catch {
        response.status(401).json({ error: "OAUTH_REVALIDATION_FAILED" });
        return;
      }
    }
    await refreshConfiguration();
    next();
  });

  app.get("/api/me", (request, response) => {
    const user = (request as AuthenticatedRequest).session.user;
    response.json({
      user: {
        ...user,
        displayName: user.globalName ?? user.username,
      },
    });
  });

  app.get("/api/guilds", (request, response) => {
    const memberships = (request as AuthenticatedRequest).session.guilds;
    response.json({
      guilds: memberships
        .filter((guild) => knownGuildIds.has(guild.id))
        .map((guild) => {
          let permissionBits = 0n;
          try {
            permissionBits = BigInt(guild.permissions);
          } catch {
            // Unknown permission representations only retain owner access.
          }
          return {
            id: guild.id,
            name: guild.name,
            iconUrl: guild.iconUrl,
            isPayoutEnabled: payoutGuildIds.has(guild.id),
            isSignupEnabled: signupGuildIds.has(guild.id),
            permissions: {
              administrator: guild.owner || (permissionBits & 0x8n) !== 0n,
              manageGuild: guild.owner || (permissionBits & 0x20n) !== 0n,
            },
          };
        }),
    });
  });

  app.param("guildId", (request, response, next, guildId) => {
    const membership = request.session.guilds?.find(
      (guild) => guild.id === guildId,
    );
    if (!knownGuildIds.has(guildId) || !membership) {
      response.status(403).json({ error: "GUILD_FORBIDDEN" });
      return;
    }
    next();
  });

  const operationId = (request: Request): string => {
    const header = request.header("Idempotency-Key");
    if (header && /^[a-zA-Z0-9_.:-]{8,128}$/.test(header)) return header;
    return randomUUID();
  };
  const actor = (request: Request): BotOperationActor => {
    const authenticated = request as AuthenticatedRequest;
    const membership = authenticated.session.guilds.find(
      (guild) => guild.id === request.params.guildId,
    )!;
    return {
      userId: authenticated.session.user.id,
      username: authenticated.session.user.username,
      displayName:
        authenticated.session.user.globalName ??
        authenticated.session.user.username,
      avatarUrl: authenticated.session.user.avatarUrl,
      owner: membership.owner,
      permissions: membership.permissions,
    };
  };
  const requirePayoutGuild = (response: Response, guildId: string): boolean => {
    if (payoutGuildIds.has(guildId)) return true;
    response.status(403).json({ error: "PAYOUT_GUILD_FORBIDDEN" });
    return false;
  };
  const requireSignupGuild = (response: Response, guildId: string): boolean => {
    if (signupGuildIds.has(guildId)) return true;
    response.status(403).json({ error: "SIGNUP_GUILD_FORBIDDEN" });
    return false;
  };
  const readAccessibleSheets = async (
    guildId: string,
    userId: string,
  ): Promise<Record<string, SignupSheet>> => {
    const sheets = await options.dependencies.readSignupSheets(guildId);
    const channelIds = Object.keys(sheets);
    const accessible = new Set<string>();
    for (let offset = 0; offset < channelIds.length; offset += 200) {
      const permitted =
        await options.dependencies.botOperations.getAccessibleSignupChannels(
          guildId,
          userId,
          channelIds.slice(offset, offset + 200),
        );
      for (const channelId of permitted) accessible.add(channelId);
    }
    return Object.fromEntries(
      Object.entries(sheets).filter(([channelId]) => accessible.has(channelId)),
    );
  };
  const hasGuildPermission = (
    membership: DashboardGuildMembership,
    permission: bigint,
  ): boolean => {
    if (membership.owner) return true;
    try {
      return (BigInt(membership.permissions) & permission) !== 0n;
    } catch {
      return false;
    }
  };
  const readAccessibleExports = async (
    guildId: string,
    userId: string,
    membership: DashboardGuildMembership,
    exports: ExportHistory,
  ): Promise<ExportHistory> => {
    const channelIds = [
      ...new Set(
        Object.values(exports).flatMap((entry) =>
          entry.signupChannelId ? [entry.signupChannelId] : [],
        ),
      ),
    ];
    const accessible = new Set<string>();
    for (let offset = 0; offset < channelIds.length; offset += 200) {
      const permitted =
        await options.dependencies.botOperations.getAccessibleSignupChannels(
          guildId,
          userId,
          channelIds.slice(offset, offset + 200),
        );
      for (const channelId of permitted) accessible.add(channelId);
    }
    const manageGuild = hasGuildPermission(membership, 0x20n);
    return Object.fromEntries(
      Object.entries(exports).filter(([, entry]) =>
        entry.signupChannelId
          ? accessible.has(entry.signupChannelId)
          : manageGuild,
      ),
    );
  };
  const mutationResponse = (
    response: Response,
    result: BotOperationRecord,
  ): void => {
    if (result.status === "succeeded") response.json(result);
    else response.status(409).json(result);
  };
  const submit = async (
    request: Request,
    response: Response,
    operation: Omit<BotOperation, "operationId" | "guildId" | "actor">,
  ): Promise<void> => {
    const result = await options.dependencies.botOperations.submit({
      ...operation,
      operationId: operationId(request),
      guildId: request.params.guildId as string,
      actor: actor(request),
    });
    mutationResponse(response, result);
  };

  const dashboardSummary = (request: Request) => {
    const guildId = request.params.guildId as string;
    const membership = request.session.guilds!.find(
      (guild) => guild.id === guildId,
    )!;
    return toDashboardSummary(
      guildId,
      membership,
      payoutGuildIds.has(guildId),
      signupGuildIds.has(guildId),
    );
  };
  const dashboardPayouts = async (request: Request) => {
    const guildId = request.params.guildId as string;
    const user = (request as AuthenticatedRequest).session.user;
    if (!payoutGuildIds.has(guildId)) {
      return toDashboardPayouts(
        user,
        emptyPayoutSummary("pending"),
        emptyPayoutSummary("shareReady"),
        emptyPayoutSummary("distributed"),
      );
    }

    const reads = await Promise.allSettled([
      options.dependencies.readPayoutDetails(
        guildId,
        user.id,
      ),
      readPayoutSummary(guildId, "pending"),
      readPayoutSummary(guildId, "shareReady"),
      readPayoutSummary(guildId, "distributed"),
    ] as const);
    const fulfilled = reads.some((result) => result.status === "fulfilled");
    const personalUnavailable =
      reads[0].status === "rejected" &&
      reads[0].reason instanceof PayoutIdentityUnavailableError;
    if (!fulfilled) {
      const summaryFailure = reads
        .slice(1)
        .find((result) => result.status === "rejected");
      if (personalUnavailable && summaryFailure?.status === "rejected") {
        throw summaryFailure.reason;
      }
      throw reads[0].status === "rejected"
        ? reads[0].reason
        : new Error("All payout dashboard reads failed.");
    }
    const [personalDetailsResult, pendingResult, shareReadyResult, distributedResult] =
      reads;
    const readSummary = (
      result: PromiseSettledResult<PayoutSummary>,
      amount: PayoutAmount,
    ): PayoutSummary => {
      if (result.status === "fulfilled") return result.value;
      logger.warn(`Could not load ${amount} dashboard payout summary:`, result.reason);
      return emptyPayoutSummary(amount);
    };
    if (personalDetailsResult.status === "rejected") {
      if (
        !(personalDetailsResult.reason instanceof PayoutIdentityUnavailableError)
      ) {
        logger.warn(
          "Could not load personal dashboard payout details:",
          personalDetailsResult.reason,
        );
      }
    }
    return toDashboardPayouts(
      user,
      readSummary(pendingResult, "pending"),
      readSummary(shareReadyResult, "shareReady"),
      readSummary(distributedResult, "distributed"),
      personalDetailsResult.status === "fulfilled"
        ? personalDetailsResult.value
        : undefined,
    );
  };
  const dashboardSignups = async (request: Request) => {
    const guildId = request.params.guildId as string;
    const user = (request as AuthenticatedRequest).session.user;
    const sheets = signupGuildIds.has(guildId)
      ? await readAccessibleSheets(guildId, user.id)
      : {};
    return toDashboardSignups(sheets);
  };
  const dashboardExports = async (request: Request) => {
    const guildId = request.params.guildId as string;
    if (!payoutGuildIds.has(guildId)) return { exports: [] };
    const user = (request as AuthenticatedRequest).session.user;
    const membership = request.session.guilds!.find(
      (guild) => guild.id === guildId,
    )!;
    const exports = await options.dependencies.readSignupExports(guildId);
    const accessibleExports = await readAccessibleExports(
      guildId,
      user.id,
      membership,
      exports,
    );
    return toDashboardExports(accessibleExports);
  };
  const dashboardStats = async (request: Request) => {
    const guildId = request.params.guildId as string;
    const user = (request as AuthenticatedRequest).session.user;
    const stats =
      payoutGuildIds.has(guildId) && options.dependencies.readPayoutStats
        ? await readPayoutStats(guildId, user.id)
        : null;
    return toDashboardStats(stats);
  };
  const dashboardSettings = async (request: Request) => {
    const guildId = request.params.guildId as string;
    const settings = await options.dependencies.readGuildSettings(guildId);
    if (!settings) return null;
    return toDashboardSettings(settings);
  };
  const sendDashboardSection = async (
    response: Response,
    section: unknown,
  ): Promise<void> => {
    const value = await section;
    if (value === null) {
      response.status(404).json({ error: "GUILD_SETTINGS_NOT_FOUND" });
      return;
    }
    response.json(value);
  };

  app.get(
    "/api/guilds/:guildId/dashboard/summary",
    asyncRoute(async (request, response) => {
      await sendDashboardSection(response, dashboardSummary(request));
    }),
  );
  app.get(
    "/api/guilds/:guildId/dashboard/payouts",
    asyncRoute(async (request, response) => {
      await sendDashboardSection(response, dashboardPayouts(request));
    }),
  );
  app.get(
    "/api/guilds/:guildId/dashboard/signups",
    asyncRoute(async (request, response) => {
      await sendDashboardSection(response, dashboardSignups(request));
    }),
  );
  app.get(
    "/api/guilds/:guildId/dashboard/exports",
    asyncRoute(async (request, response) => {
      await sendDashboardSection(response, dashboardExports(request));
    }),
  );
  for (const section of [
    "upcoming-runs",
    "available-runs",
    "cooldowns",
  ] as const) {
    app.get(
      `/api/guilds/:guildId/dashboard/${section}`,
      asyncRoute(async (request, response) => {
        const guildId = request.params.guildId as string;
        if (!requireSignupGuild(response, guildId)) return;
        const user = (request as AuthenticatedRequest).session.user;
        response.json(
          await options.dependencies.botOperations.getDashboardScheduleSection(
            guildId,
            user.id,
            section,
          ),
        );
      }),
    );
  }
  app.get(
    "/api/guilds/:guildId/dashboard/pending-shares",
    asyncRoute(async (request, response) => {
      const guildId = request.params.guildId as string;
      if (!requirePayoutGuild(response, guildId)) return;
      const user = (request as AuthenticatedRequest).session.user;
      const result =
        await options.dependencies.readPayoutPendingShares(guildId, user.id);
      response.json({
        personalAvailable: result.personalAvailable,
        pendingShares: result.pendingShares.map((share) => ({
          ...share,
          amount: Math.trunc(share.amount),
        })),
      });
    }),
  );
  app.get(
    "/api/guilds/:guildId/dashboard/tips",
    asyncRoute(async (request, response) => {
      const guildId = request.params.guildId as string;
      if (!requirePayoutGuild(response, guildId)) return;
      const user = (request as AuthenticatedRequest).session.user;
      response.json(
        await options.dependencies.readDashboardTips(guildId, user.id),
      );
    }),
  );
  app.get(
    "/api/guilds/:guildId/dashboard/stats",
    asyncRoute(async (request, response) => {
      await sendDashboardSection(response, dashboardStats(request));
    }),
  );
  app.get(
    "/api/guilds/:guildId/dashboard/settings",
    asyncRoute(async (request, response) => {
      await sendDashboardSection(response, dashboardSettings(request));
    }),
  );
  app.get(
    "/api/guilds/:guildId/dashboard",
    asyncRoute(async (request, response) => {
      const [summary, payouts, signups, exports, stats, settings] =
        await Promise.all([
          Promise.resolve(dashboardSummary(request)),
          dashboardPayouts(request),
          dashboardSignups(request),
          dashboardExports(request),
          dashboardStats(request),
          dashboardSettings(request),
        ]);
      if (!settings) {
        response.status(404).json({ error: "GUILD_SETTINGS_NOT_FOUND" });
        return;
      }
      response.json({
        ...summary,
        ...payouts,
        ...signups,
        ...exports,
        ...stats,
        ...settings,
      });
    }),
  );

  app.post(
    "/api/guilds/:guildId/signup-sheets/:channelId/actions",
    asyncRoute(async (request, response) => {
      if (!requireSignupGuild(response, request.params.guildId! as string)) {
        return;
      }
      const body = request.body as Record<string, unknown>;
      if (!body || typeof body.action !== "string") {
        response.status(400).json({ error: "INVALID_OPERATION" });
        return;
      }
      await submit(request, response, {
        type: "signup-action",
        channelId: request.params.channelId as string,
        action: body.action,
        payload: (body.payload ?? {}) as Record<string, unknown>,
        expectedUpdatedAt:
          typeof body.expectedUpdatedAt === "string"
            ? body.expectedUpdatedAt
            : undefined,
      });
    }),
  );

  app.post(
    "/api/guilds/:guildId/exports",
    asyncRoute(async (request, response) => {
      if (!requirePayoutGuild(response, request.params.guildId! as string)) {
        return;
      }
      const body = request.body as Record<string, unknown>;
      if (
        typeof body.action !== "string" ||
        typeof body.signupChannelId !== "string"
      ) {
        response.status(400).json({ error: "INVALID_OPERATION" });
        return;
      }
      await submit(request, response, {
        type: "signup-export",
        action: body.action,
        channelId: body.signupChannelId,
        payload: (body.payload ?? {}) as Record<string, unknown>,
      });
    }),
  );

  app.post(
    "/api/guilds/:guildId/exports/:threadId/actions",
    asyncRoute(async (request, response) => {
      if (!requirePayoutGuild(response, request.params.guildId! as string)) {
        return;
      }
      const body = request.body as Record<string, unknown>;
      if (typeof body.action !== "string") {
        response.status(400).json({ error: "INVALID_OPERATION" });
        return;
      }
      await submit(request, response, {
        type: "export-action",
        action: body.action,
        threadId: request.params.threadId as string,
        payload: (body.payload ?? {}) as Record<string, unknown>,
      });
    }),
  );

  app.post(
    "/api/guilds/:guildId/payouts/releases",
    asyncRoute(async (request, response) => {
      if (!requirePayoutGuild(response, request.params.guildId! as string)) {
        return;
      }
      const body = request.body as Record<string, unknown>;
      if (
        typeof body.userId !== "string" ||
        typeof body.channelId !== "string" ||
        (body.amount !== "all" &&
          (typeof body.amount !== "number" ||
            !Number.isSafeInteger(body.amount) ||
            body.amount <= 0))
      ) {
        response.status(400).json({ error: "INVALID_OPERATION" });
        return;
      }
      await submit(request, response, {
        type: "payout-release",
        channelId: body.channelId,
        payload: { userId: body.userId, amount: body.amount },
      });
    }),
  );

  app.patch(
    "/api/guilds/:guildId/settings",
    asyncRoute(async (request, response) => {
      const membership = (request as AuthenticatedRequest).session.guilds.find(
        (guild) => guild.id === request.params.guildId,
      )!;
      let administrator = membership.owner;
      try {
        administrator ||= (BigInt(membership.permissions) & 0x8n) !== 0n;
      } catch {
        // owner remains the only safe fallback
      }
      if (!administrator) {
        response.status(403).json({ error: "ADMINISTRATOR_REQUIRED" });
        return;
      }
      await submit(request, response, {
        type: "guild-settings",
        payload: (request.body?.patch ?? {}) as Record<string, unknown>,
      });
    }),
  );

  app.get(
    "/api/operations/:operationId",
    asyncRoute(async (request, response) => {
      const result = await options.dependencies.botOperations.get(
        request.params.operationId as string,
      );
      if (
        result?.audit.actor.userId !==
        (request as AuthenticatedRequest).session.user.id
      ) {
        response.status(404).json({ error: "OPERATION_NOT_FOUND" });
        return;
      }
      response.json(result);
    }),
  );

  app.get(
    "/api/guilds/:guildId/settings",
    asyncRoute(async (request, response) => {
      const settings = await options.dependencies.readGuildSettings(
        request.params.guildId! as string,
      );
      if (!settings) {
        response.status(404).json({ error: "GUILD_SETTINGS_NOT_FOUND" });
        return;
      }
      response.json(toGuildSettingsDto(settings));
    }),
  );

  app.get(
    "/api/guilds/:guildId/signup-sheets",
    asyncRoute(async (request, response) => {
      const guildId = request.params.guildId! as string;
      if (!requireSignupGuild(response, guildId)) return;
      const sheets = await readAccessibleSheets(
        guildId,
        (request as AuthenticatedRequest).session.user.id,
      );
      response.json(Object.values(sheets).map(toSignupSheetDto));
    }),
  );

  app.get(
    "/api/guilds/:guildId/signup-sheets/:channelId",
    asyncRoute(async (request, response) => {
      const guildId = request.params.guildId! as string;
      if (!requireSignupGuild(response, guildId)) return;
      const sheets = await readAccessibleSheets(
        guildId,
        (request as AuthenticatedRequest).session.user.id,
      );
      const sheet = sheets[request.params.channelId! as string];
      if (!sheet) {
        response.status(404).json({ error: "SIGNUP_SHEET_NOT_FOUND" });
        return;
      }
      response.json(toSignupSheetDto(sheet));
    }),
  );

  app.get(
    "/api/guilds/:guildId/exports",
    asyncRoute(async (request, response) => {
      const guildId = request.params.guildId! as string;
      if (!requirePayoutGuild(response, guildId)) return;
      const authenticated = request as AuthenticatedRequest;
      const exports = await options.dependencies.readSignupExports(guildId);
      response.json(
        toExportMetadataDto(
          await readAccessibleExports(
            guildId,
            authenticated.session.user.id,
            authenticated.session.guilds.find((guild) => guild.id === guildId)!,
            exports,
          ),
        ),
      );
    }),
  );

  app.get(
    "/api/guilds/:guildId/payout/details",
    asyncRoute(async (request, response) => {
      const guildId = request.params.guildId! as string;
      if (!requirePayoutGuild(response, guildId)) return;
      const user = (request as AuthenticatedRequest).session.user;
      response.json(
        toPayoutDetailsDto(
          await options.dependencies.readPayoutDetails(
            guildId,
            user.id,
          ),
        ),
      );
    }),
  );

  app.get(
    "/api/guilds/:guildId/payout/summary",
    asyncRoute(async (request, response) => {
      const guildId = request.params.guildId! as string;
      if (!requirePayoutGuild(response, guildId)) return;
      const amount = request.query.amount ?? "shareReady";
      if (
        amount !== "shareReady" &&
        amount !== "pending" &&
        amount !== "distributed"
      ) {
        response.status(400).json({ error: "INVALID_PAYOUT_AMOUNT" });
        return;
      }
      response.json(toPayoutSummaryDto(await readPayoutSummary(guildId, amount)));
    }),
  );

  app.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      _next: NextFunction,
    ) => {
      if (error instanceof BotDashboardRequestError) {
        logger.warn("Web dashboard bot request rejected:", error);
        response.status(error.status).json({
          error: error.code,
        });
        return;
      }
      if (error instanceof PayoutIdentityUnavailableError) {
        response.status(409).json({
          error: "PAYOUT_IDENTITY_UNAVAILABLE",
          personalAvailable: false,
        });
        return;
      }
      logger.error("Web API request failed:", error);
      if (
        error instanceof BotOperationUnavailableError ||
        (error as { code?: string })?.code ===
          "BOT_OPERATION_SERVICE_UNAVAILABLE"
      ) {
        response.status(503).json({
          error: "BOT_OPERATION_SERVICE_UNAVAILABLE",
          message:
            error instanceof Error
              ? error.message
              : "The Discord bot operation service is unavailable.",
        });
        return;
      }
      response.status(500).json({ error: "INTERNAL_ERROR" });
    },
  );

  return app;
};
