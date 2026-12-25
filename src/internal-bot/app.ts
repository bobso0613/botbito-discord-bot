import express, { type Request, type Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import helmet from "helmet";
import type { Client } from "discord.js";
import { logger } from "../utils/logger.js";
import { resolveProjectPath } from "../utils/project-root.js";
import {
  executeGuildSettingsOperation,
  executeSignupOperation,
  filterAccessibleSignupSheetChannels,
  validateBotOperationActor,
} from "./operation.service.js";
import {
  executeExportActionOperation,
  executePayoutReleaseOperation,
  executeSignupExportOperation,
} from "./payout-operations.service.js";
import {
  getBotDashboardScheduleSection,
  type BotDashboardScheduleSection,
} from "./dashboard.js";
import {
  ManualReviewError,
  OperationConflictError,
  OperationValidationError,
  type BotOperationRecord,
  type BotOperationRequest,
} from "./types.js";

const validBearerToken = (request: Request, expectedToken: string): boolean => {
  const supplied = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expectedToken);
  return (
    suppliedBytes.length === expectedBytes.length &&
    timingSafeEqual(suppliedBytes, expectedBytes)
  );
};

type StoredOperation = Record<string, unknown>;

const isOperationRequest = (body: unknown): body is BotOperationRequest => {
  if (!body || typeof body !== "object") return false;
  const operation = body as Partial<BotOperationRequest>;
  return (
    typeof operation.type === "string" &&
    typeof operation.operationId === "string" &&
    /^[a-zA-Z0-9_.:-]{8,128}$/.test(operation.operationId) &&
    typeof operation.guildId === "string" &&
    Boolean(operation.actor)
  );
};

const fingerprintOperation = (operation: BotOperationRequest): string =>
  createHash("sha256").update(JSON.stringify(operation)).digest("hex");

const getOperationStatus = (record: BotOperationRecord): 200 | 409 =>
  record.status === "succeeded" ? 200 : 409;

const getWebCommandName = (operation: BotOperationRequest): string => {
  switch (operation.type) {
    case "signup-action":
    case "export-action":
      return `/${operation.action ?? operation.type}`;
    case "signup-export":
      return "/export";
    case "payout-release":
      return "/releaseshare";
    case "guild-settings":
      return "/guildsetting";
  }
};

const getWebOperationParameters = (operation: BotOperationRequest): string => {
  const parameters = {
    operationType: operation.type,
    channelId: operation.channelId,
    threadId: operation.threadId,
    payloadKeys: Object.keys(operation.payload ?? {}),
    expectedUpdatedAt: operation.expectedUpdatedAt,
  };
  return JSON.stringify(parameters);
};

const executeOperation = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<unknown> => {
  switch (operation.type) {
    case "signup-action":
      return executeSignupOperation(client, operation);
    case "signup-export":
      return executeSignupExportOperation(client, operation);
    case "export-action":
      return executeExportActionOperation(client, operation);
    case "payout-release":
      return executePayoutReleaseOperation(client, operation);
    case "guild-settings":
      return executeGuildSettingsOperation(client, operation);
  }
};

const refreshOperationActor = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<string> => {
  const guild = await client.guilds.fetch(operation.guildId);
  const member = await guild.members.fetch(operation.actor.userId);
  operation.actor = {
    userId: member.id,
    username: member.user.username,
    displayName: member.displayName,
    avatarUrl: member.user.displayAvatarURL(),
    owner: guild.ownerId === member.id,
    permissions: member.permissions.bitfield.toString(),
  };
  return guild.name;
};

const operationAudit = (operation: BotOperationRequest) => ({
  actor: operation.actor,
  guildId: operation.guildId,
  type: operation.type,
  action: operation.action,
  completedAt: new Date().toISOString(),
});

const failedOperationRecord = (
  operation: BotOperationRequest,
  error: unknown,
): BotOperationRecord => {
  const message = error instanceof Error ? error.message : String(error);
  const manualReview =
    error instanceof ManualReviewError ||
    /uncertain|manual review|inspect the spreadsheet|restart the bot/i.test(
      message,
    );
  const result: BotOperationRecord = {
    operationId: operation.operationId,
    status: manualReview ? "manual-review" : "failed",
    result: {
      error: error instanceof Error ? error.name : "Error",
      message,
    },
    audit: operationAudit(operation),
  };
  if (error instanceof OperationConflictError) {
    Object.assign(result.result!, { code: "STALE_OPERATION" });
  } else if (error instanceof OperationValidationError) {
    Object.assign(result.result!, { code: "INVALID_INPUT" });
  } else if ((error as { code?: string })?.code === "FORBIDDEN") {
    Object.assign(result.result!, { code: "FORBIDDEN" });
  }
  return result;
};

/** Loopback-only authoritative operation boundary for the web runtime. */
export const createInternalBotApi = (token: string, client?: Client) => {
  const app = express();
  const operations = new Map<string, Promise<BotOperationRecord>>();
  const completed = new Map<string, BotOperationRecord>();
  const fingerprints = new Map<string, string>();
  const maximumMemoryOperations = 1_000;
  const operationRetentionMs = 30 * 24 * 60 * 60 * 1_000;
  const operationPruneIntervalMs = 60 * 60 * 1_000;
  const operationsDirectory = resolveProjectPath("private", "web-operations");
  let lastOperationPruneAt = 0;
  const operationFile = (operationId: string): string =>
    resolve(operationsDirectory, `${operationId}.json`);
  const storeOperation = async (
    operationId: string,
    value: Record<string, unknown>,
  ): Promise<void> => {
    const filePath = operationFile(operationId);
    await mkdir(dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(value, null, 2), "utf8");
    await rename(temporaryPath, filePath);
  };
  const readOperation = async (
    operationId: string,
  ): Promise<StoredOperation | null> => {
    try {
      return JSON.parse(
        await readFile(operationFile(operationId), "utf8"),
      ) as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const remember = <T>(map: Map<string, T>, key: string, value: T): void => {
    map.delete(key);
    map.set(key, value);
    if (map.size > maximumMemoryOperations) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };
  const pruneOperations = async (): Promise<void> => {
    const now = Date.now();
    if (now - lastOperationPruneAt < operationPruneIntervalMs) return;
    lastOperationPruneAt = now;
    let entries;
    try {
      entries = await readdir(operationsDirectory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const cutoff = Date.now() - operationRetentionMs;
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map(async (entry) => {
          const file = resolve(operationsDirectory, entry.name);
          if ((await stat(file)).mtimeMs <= cutoff) {
            await rm(file, { force: true });
          }
        }),
    );
  };
  const sendConflict = (response: Response, operationId: string): void => {
    response.status(409).json({
      error: "OPERATION_ID_CONFLICT",
      operationId,
    });
  };
  const sendStoredOperation = (
    response: Response,
    operationId: string,
    fingerprint: string,
    stored: StoredOperation,
  ): void => {
    if (stored.fingerprint !== fingerprint) {
      sendConflict(response, operationId);
      return;
    }
    if (stored.status === "pending") {
      response.status(409).json({
        operationId,
        status: "manual-review",
        result: {
          error: "ManualReviewError",
          message:
            "This operation was interrupted. Verify Discord and Sheets state before starting a new operation.",
        },
        audit: stored.audit,
      });
      return;
    }
    response
      .status(stored.status === "succeeded" ? 200 : 409)
      .json(stored.record);
  };
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(express.json({ limit: "8kb" }));
  app.get("/internal/health", (_request, response) => {
    response.json({ status: "ok", mutationsEnabled: Boolean(client) });
  });
  app.use("/internal/operations", (request, response: Response, next) => {
    if (!validBearerToken(request, token)) {
      response.status(401).json({ error: "INVALID_INTERNAL_TOKEN" });
      return;
    }
    next();
  });
  app.post("/internal/channel-access", async (request, response) => {
    if (!validBearerToken(request, token)) {
      response.status(401).json({ error: "INVALID_INTERNAL_TOKEN" });
      return;
    }
    if (!client) {
      response.status(503).json({ error: "BOT_MUTATIONS_DISABLED" });
      return;
    }
    if (!client.isReady()) {
      response.status(503).json({ error: "BOT_NOT_READY" });
      return;
    }
    const body = request.body as Record<string, unknown> | null;
    if (
      !body ||
      typeof body.guildId !== "string" ||
      typeof body.userId !== "string" ||
      !Array.isArray(body.channelIds) ||
      body.channelIds.length > 200 ||
      body.channelIds.some((channelId) => typeof channelId !== "string")
    ) {
      response.status(400).json({ error: "INVALID_CHANNEL_ACCESS_REQUEST" });
      return;
    }
    try {
      const channelIds = await filterAccessibleSignupSheetChannels(
        client,
        body.guildId,
        body.userId,
        body.channelIds,
      );
      response.json({ channelIds });
    } catch (error) {
      if ((error as { code?: string })?.code === "FORBIDDEN") {
        response.status(403).json({ error: "CHANNEL_ACCESS_FORBIDDEN" });
        return;
      }
      throw error;
    }
  });
  app.post("/internal/dashboard-schedules", async (request, response) => {
    if (!validBearerToken(request, token)) {
      response.status(401).json({ error: "INVALID_INTERNAL_TOKEN" });
      return;
    }
    if (!client) {
      response.status(503).json({ error: "BOT_MUTATIONS_DISABLED" });
      return;
    }
    if (!client.isReady()) {
      response.status(503).json({ error: "BOT_NOT_READY" });
      return;
    }
    const body = request.body as Record<string, unknown> | null;
    const validSections: readonly BotDashboardScheduleSection[] = [
      "upcoming-runs",
      "available-runs",
      "cooldowns",
    ];
    if (
      !body ||
      typeof body.guildId !== "string" ||
      typeof body.userId !== "string" ||
      typeof body.section !== "string" ||
      !validSections.includes(body.section as BotDashboardScheduleSection)
    ) {
      response.status(400).json({ error: "INVALID_DASHBOARD_REQUEST" });
      return;
    }
    try {
      response.json(
        await getBotDashboardScheduleSection(
          client,
          body.guildId,
          body.userId,
          body.section as BotDashboardScheduleSection,
        ),
      );
    } catch (error) {
      const code = (error as { code?: string | number })?.code;
      if (code === 10004 || code === 10007) {
        response.status(404).json({ error: "DASHBOARD_RESOURCE_NOT_FOUND" });
        return;
      }
      if (code === "FORBIDDEN" || code === 50001 || code === 50013) {
        response.status(403).json({ error: "DASHBOARD_FORBIDDEN" });
        return;
      }
      logger.error("Dashboard schedule request failed:", error);
      response.status(500).json({ error: "INTERNAL_ERROR" });
    }
  });
  app.post("/internal/operations", async (request, response) => {
    if (!isOperationRequest(request.body)) {
      response.status(400).json({ error: "INVALID_OPERATION" });
      return;
    }
    if (!client) {
      response.status(503).json({ error: "BOT_MUTATIONS_DISABLED" });
      return;
    }
    if (!client.isReady()) {
      response.status(503).json({ error: "BOT_NOT_READY" });
      return;
    }
    const operation = request.body;
    const fingerprint = fingerprintOperation(operation);
    if (
      fingerprints.has(operation.operationId) &&
      fingerprints.get(operation.operationId) !== fingerprint
    ) {
      sendConflict(response, operation.operationId);
      return;
    }
    remember(fingerprints, operation.operationId, fingerprint);
    const stored = await readOperation(operation.operationId);
    if (stored) {
      sendStoredOperation(response, operation.operationId, fingerprint, stored);
      return;
    }
    const existing = completed.get(operation.operationId);
    if (existing) {
      response
        .status(existing.status === "succeeded" ? 200 : 409)
        .json(existing);
      return;
    }
    const pending = operations.get(operation.operationId);
    if (pending) {
      const result = await pending;
      response.status(getOperationStatus(result)).json(result);
      return;
    }
    const work = (async (): Promise<BotOperationRecord> => {
      let result: BotOperationRecord;
      let guildName = operation.guildId;
      await storeOperation(operation.operationId, {
        fingerprint,
        status: "pending",
        audit: {
          actor: operation.actor,
          guildId: operation.guildId,
          type: operation.type,
          action: operation.action,
          startedAt: new Date().toISOString(),
        },
      });
      try {
        guildName = await refreshOperationActor(client, operation);
        validateBotOperationActor(operation);
        const value = await executeOperation(client, operation);
        result = {
          operationId: operation.operationId,
          status: "succeeded",
          result: value,
          audit: operationAudit(operation),
        };
      } catch (error) {
        result = failedOperationRecord(operation, error);
      }
      remember(completed, operation.operationId, result);
      await storeOperation(operation.operationId, {
        fingerprint,
        status: result.status,
        record: result,
      });
      void pruneOperations().catch((error) => {
        logger.warn("Could not prune completed web operations:", error);
      });
      const command = getWebCommandName(operation);
      const status = result.status === "succeeded" ? "success" : "fail";
      const context =
        `command=${command} status=${status} source=web-api ` +
        `operationId=${result.operationId} guildName=${JSON.stringify(guildName)} ` +
        `guildId=${operation.guildId} userId=${operation.actor.userId} ` +
        `username=${JSON.stringify(operation.actor.username)} ` +
        `parameters=${getWebOperationParameters(operation)}`;
      if (result.status === "succeeded") logger.log(context);
      else if (result.status === "manual-review") {
        logger.warn(context, result.result);
      } else {
        logger.error(context, result.result);
      }
      return result;
    })();
    operations.set(operation.operationId, work);
    try {
      const result = await work;
      response.status(getOperationStatus(result)).json(result);
    } finally {
      operations.delete(operation.operationId);
    }
  });
  app.get("/internal/operations/:operationId", async (request, response) => {
    const operationId = request.params.operationId as string;
    const result = completed.get(operationId);
    if (result) {
      response.json(result);
      return;
    }
    const stored = /^[a-zA-Z0-9_.:-]{8,128}$/.test(operationId)
      ? await readOperation(operationId)
      : null;
    if (!stored || stored.status === "pending" || !stored.record) {
      response.status(404).json({ error: "OPERATION_NOT_FOUND" });
      return;
    }
    response.json(stored.record);
  });
  return app;
};
