import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import path from "node:path";
import dotenv from "dotenv";
import selfsigned from "selfsigned";
import {
  DISCORD_SETTINGS,
  PAYOUT_GUILD_IDS,
  SIGNUP_GUILD_IDS,
  reloadDiscordSettings,
} from "../config/discord-settings.js";
import { getGuildSettings } from "../services/guild-settings.service.js";
import {
  getPayoutDetails,
  getPayoutSummary,
} from "../services/payout.service.js";
import { getGuildSignupExports } from "../services/signup-export.service.js";
import { getGuildSignupSheets } from "../services/signup-sheet.service.js";
import { getPayoutStats } from "../services/stats.service.js";
import { getPayoutDashboardPendingShares } from "../services/payout-dashboard.service.js";
import { getDashboardTips } from "../services/tip-dashboard.service.js";
import { logger } from "../utils/logger.js";
import { createWebApi } from "./app.js";
import { createDiscordOAuthClient } from "./oauth.js";
import { createBotOperationClient } from "./bot-operation-client.js";
import { FileSessionStore } from "./file-session-store.js";
import { PROJECT_ROOT } from "../utils/project-root.js";

const lifecycleEvent = process.env.npm_lifecycle_event;

dotenv.config({ path: path.join(PROJECT_ROOT, ".env") });

if (lifecycleEvent !== "dev" && lifecycleEvent !== "dev:web-api") {
  dotenv.config({
    path: path.join(PROJECT_ROOT, ".env.production"),
    override: true,
  });
}

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
};

const sessionSecret = required("WEB_SESSION_SECRET");
if (sessionSecret.length < 32) {
  throw new Error("WEB_SESSION_SECRET must contain at least 32 characters");
}

const readJoinedGuildIds = async (token: string): Promise<string[]> => {
  const guildIds: string[] = [];
  let after: string | undefined;
  do {
    const url = new URL("https://discord.com/api/v10/users/@me/guilds");
    url.searchParams.set("limit", "200");
    if (after) url.searchParams.set("after", after);
    const response = await fetch(url, {
      headers: { authorization: `Bot ${token}` },
    });
    if (!response.ok) {
      throw new Error(`Could not read Botbito guilds (${response.status})`);
    }
    const guilds = (await response.json()) as Array<{ id: string }>;
    guildIds.push(...guilds.map((guild) => guild.id));
    after = guilds.length === 200 ? guilds.at(-1)?.id : undefined;
  } while (after);
  return guildIds;
};

const discordToken = required("DISCORD_TOKEN");
const app = createWebApi({
  sessionSecret,
  secureCookies: process.env.NODE_ENV === "production",
  appOrigin: process.env.WEB_APP_ORIGIN,
  sessionStore: new FileSessionStore(
    path.join(PROJECT_ROOT, "private", "web-sessions"),
    sessionSecret,
  ),
  dependencies: {
    botOperations: createBotOperationClient(
      process.env.BOT_INTERNAL_URL ?? "http://127.0.0.1:3211",
      required("BOT_INTERNAL_API_TOKEN"),
    ),
    oauth: createDiscordOAuthClient({
      clientId: required("DISCORD_CLIENT_ID"),
      clientSecret: required("DISCORD_CLIENT_SECRET"),
      redirectUri: required("DISCORD_OAUTH_REDIRECT_URI"),
    }),
    knownGuildIds: await readJoinedGuildIds(discordToken),
    readKnownGuildIds: () => readJoinedGuildIds(discordToken),
    readGuildScopes: async () => {
      reloadDiscordSettings();
      return {
        payoutGuildIds: [...PAYOUT_GUILD_IDS],
        signupGuildIds: [...SIGNUP_GUILD_IDS],
      };
    },
    payoutGuildIds: [...PAYOUT_GUILD_IDS],
    signupGuildIds: [...SIGNUP_GUILD_IDS],
    readGuildSettings: getGuildSettings,
    readSignupSheets: getGuildSignupSheets,
    readSignupExports: getGuildSignupExports,
    readPayoutDetails: (guildId, discordTag) =>
      getPayoutDetails({ guildId, discordTag }),
    readPayoutSummary: getPayoutSummary,
    readPayoutStats: async (guildId, discordTag) => {
      const configuredWorksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
      if (!configuredWorksheet) {
        throw new Error("Payout worksheet is not configured.");
      }
      const instanceTypes =
        DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guildId];
      const options = {
        worksheet: configuredWorksheet,
        amount: "overall" as const,
        instanceTypes,
      };
      return {
        personal: await getPayoutStats({
          ...options,
          discordTag,
        }),
        guild: await getPayoutStats(options),
      };
    },
    readPayoutPendingShares: async (guildId, discordTag) => {
      const [exports, sheets] = await Promise.all([
        getGuildSignupExports(guildId),
        getGuildSignupSheets(guildId),
      ]);
      return getPayoutDashboardPendingShares(
        guildId,
        discordTag,
        exports,
        sheets,
      );
    },
    readDashboardTips: getDashboardTips,
  },
});

const port = Number(process.env.WEB_API_PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("WEB_API_PORT must be a valid port");
}

const httpsKeyFile =
  process.env.HTTPS_KEY_FILE ?? path.join(PROJECT_ROOT, "private.key");
const httpsCertFile =
  process.env.HTTPS_CERT_FILE ?? path.join(PROJECT_ROOT, "certificate.cert");
const isDevMode =
  process.env.NODE_ENV === "development" ||
  lifecycleEvent === "dev" ||
  lifecycleEvent === "dev:web-api";

const createLocalCertificate = async () =>
  selfsigned.generate([{ name: "commonName", value: "localhost" }], {
    algorithm: "sha256",
    notBeforeDate: new Date(),
    notAfterDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    extensions: [
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: "localhost" },
          { type: 7, ip: "127.0.0.1" },
        ],
      },
    ],
  });

const startServer = async (): Promise<void> => {
  if (!isDevMode) {
    createServer(app).listen(port, "127.0.0.1", () => {
      logger.log(`Web API listening on http://127.0.0.1:${port}.`);
    });
    return;
  }

  const hasExplicitTlsEnv =
    Boolean(process.env.HTTPS_KEY_FILE) || Boolean(process.env.HTTPS_CERT_FILE);
  let tlsOptions: { key: Buffer | string; cert: Buffer | string };
  try {
    tlsOptions = {
      key: await fs.readFile(httpsKeyFile),
      cert: await fs.readFile(httpsCertFile),
    };
    logger.log(
      `Using TLS certificate files: key=${httpsKeyFile}, cert=${httpsCertFile}`,
    );
  } catch (error) {
    if (hasExplicitTlsEnv) throw error;
    const certificate = await createLocalCertificate();
    tlsOptions = {
      key: certificate.private,
      cert: certificate.cert,
    };
    logger.log(
      `TLS files not found in ${PROJECT_ROOT}. Falling back to generated localhost certificate.`,
    );
  }

  createHttpsServer(tlsOptions, app).listen(port, () => {
    logger.log(`Web API listening on https://localhost:${port}.`);
  });
};

try {
  await startServer();
} catch (error) {
  logger.error("Failed to start web API", error);
  process.exitCode = 1;
}
