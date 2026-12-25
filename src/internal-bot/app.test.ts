import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "discord.js";
import request from "supertest";
import type { BotOperationRequest } from "./types.js";

const executeSignupOperation =
  jest.fn<typeof import("./operation.service.js").executeSignupOperation>();
const executeGuildSettingsOperation =
  jest.fn<
    typeof import("./operation.service.js").executeGuildSettingsOperation
  >();
const filterAccessibleSignupSheetChannels =
  jest.fn<
    typeof import("./operation.service.js").filterAccessibleSignupSheetChannels
  >();
const validateBotOperationActor =
  jest.fn<typeof import("./operation.service.js").validateBotOperationActor>();
const getBotDashboardScheduleSection =
  jest.fn<typeof import("./dashboard.js").getBotDashboardScheduleSection>();
const logger = {
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};

jest.unstable_mockModule("./operation.service.js", () => ({
  executeSignupOperation,
  executeGuildSettingsOperation,
  filterAccessibleSignupSheetChannels,
  validateBotOperationActor,
}));
jest.unstable_mockModule("./payout-operations.service.js", () => ({
  executeSignupExportOperation: jest.fn<() => Promise<unknown>>(),
  executeExportActionOperation: jest.fn<() => Promise<unknown>>(),
  executePayoutReleaseOperation: jest.fn<() => Promise<unknown>>(),
}));
jest.unstable_mockModule("./dashboard.js", () => ({
  getBotDashboardScheduleSection,
}));
jest.unstable_mockModule("../utils/logger.js", () => ({
  logger,
}));

const temporaryWorkingDirectory = join(
  tmpdir(),
  `botbito-internal-api-${randomUUID()}`,
);
jest.unstable_mockModule("../utils/project-root.js", () => ({
  resolveProjectPath: (...segments: string[]) =>
    join(temporaryWorkingDirectory, ...segments),
}));

const { createInternalBotApi } = await import("./app.js");

const actor = {
  userId: "user-1",
  username: "alice",
  displayName: "Alice",
  avatarUrl: null,
  owner: true,
  permissions: "8",
};

const operation = (
  overrides: Partial<BotOperationRequest> = {},
): BotOperationRequest => ({
  operationId: "operation-1",
  type: "signup-action",
  guildId: "guild-1",
  channelId: "channel-1",
  action: "add",
  actor,
  payload: { input: "1" },
  ...overrides,
});

const readyClient = {
  isReady: () => true,
  guilds: {
    fetch: jest.fn(async () => ({
      id: "guild-1",
      name: "Test Guild",
      ownerId: "user-1",
      members: {
        fetch: jest.fn(async () => ({
          id: "user-1",
          user: {
            username: "alice",
            displayAvatarURL: () => "https://cdn.invalid/alice.png",
          },
          displayName: "Alice",
          permissions: { bitfield: 8n },
        })),
      },
    })),
  },
} as unknown as Client;

const withToken = (requestBuilder: request.Test) =>
  requestBuilder.set("authorization", "Bearer private-token");

beforeAll(async () => {
  await mkdir(temporaryWorkingDirectory, { recursive: true });
});

afterAll(async () => {
  await rm(temporaryWorkingDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  executeSignupOperation.mockResolvedValue({ sheet: "updated" });
  executeGuildSettingsOperation.mockResolvedValue({
    guildId: "guild-1",
    updated: [],
  });
  filterAccessibleSignupSheetChannels.mockResolvedValue(["channel-1"]);
  validateBotOperationActor.mockImplementation(() => undefined);
  getBotDashboardScheduleSection.mockResolvedValue({ upcomingRuns: [] });
});

describe("internal bot operation boundary", () => {
  const disabledApp = createInternalBotApi("private-token");

  it("requires the service token for operation and channel-access routes", async () => {
    await request(disabledApp)
      .post("/internal/operations")
      .send(operation())
      .expect(401, { error: "INVALID_INTERNAL_TOKEN" });
    await request(disabledApp)
      .post("/internal/channel-access")
      .set("authorization", "Bearer wrong-token")
      .send({ guildId: "guild-1", userId: "user-1", channelIds: [] })
      .expect(401, { error: "INVALID_INTERNAL_TOKEN" });
  });

  it("advertises mutation state and validates service readiness", async () => {
    await request(disabledApp)
      .get("/internal/health")
      .expect(200, { status: "ok", mutationsEnabled: false });
    await withToken(request(disabledApp).post("/internal/operations"))
      .send(operation())
      .expect(503, { error: "BOT_MUTATIONS_DISABLED" });

    const notReady = { isReady: () => false } as unknown as Client;
    const notReadyApp = createInternalBotApi("private-token", notReady);
    await withToken(request(notReadyApp).post("/internal/operations"))
      .send(operation())
      .expect(503, { error: "BOT_NOT_READY" });
    await withToken(request(notReadyApp).post("/internal/channel-access"))
      .send({ guildId: "guild-1", userId: "user-1", channelIds: [] })
      .expect(503, { error: "BOT_NOT_READY" });
  });

  it("rejects malformed operations before dispatch", async () => {
    const app = createInternalBotApi("private-token", readyClient);
    await withToken(request(app).post("/internal/operations"))
      .send({ type: "signup-action" })
      .expect(400, { error: "INVALID_OPERATION" });
    expect(executeSignupOperation).not.toHaveBeenCalled();
  });

  it("submits, retrieves, and reloads a persisted operation", async () => {
    const operationId = "persisted-operation";
    const input = operation({ operationId });
    const firstApp = createInternalBotApi("private-token", readyClient);
    const submitted = await withToken(
      request(firstApp).post("/internal/operations"),
    )
      .send(input)
      .expect(200);

    expect(submitted.body).toMatchObject({
      operationId,
      status: "succeeded",
      result: { sheet: "updated" },
    });
    await withToken(
      request(firstApp).get(`/internal/operations/${operationId}`),
    ).expect(200, submitted.body);

    const reloadedApp = createInternalBotApi("private-token", readyClient);
    await withToken(request(reloadedApp).post("/internal/operations"))
      .send(input)
      .expect(200, submitted.body);
    expect(executeSignupOperation).toHaveBeenCalledTimes(1);
  });

  it("returns an idempotency conflict for a reused ID with another fingerprint", async () => {
    const app = createInternalBotApi("private-token", readyClient);
    const input = operation({ operationId: "fingerprint-operation" });
    await withToken(request(app).post("/internal/operations"))
      .send(input)
      .expect(200);
    await withToken(request(app).post("/internal/operations"))
      .send({ ...input, payload: { input: "2" } })
      .expect(409, {
        error: "OPERATION_ID_CONFLICT",
        operationId: "fingerprint-operation",
      });
  });

  it("returns operation failures and stale-operation codes as 409 records", async () => {
    const staleError = new (await import("./types.js")).OperationConflictError(
      "The signup sheet changed.",
    );
    executeSignupOperation.mockRejectedValueOnce(staleError);
    const app = createInternalBotApi("private-token", readyClient);
    const response = await withToken(request(app).post("/internal/operations"))
      .send(operation({ operationId: "failed-operation" }))
      .expect(409);

    expect(response.body).toMatchObject({
      status: "failed",
      result: {
        code: "STALE_OPERATION",
        message: "The signup sheet changed.",
      },
    });
  });

  it("returns invalid-input codes for validation failures", async () => {
    const validationError = new (
      await import("./types.js")
    ).OperationValidationError("Separate slot numbers with commas.");
    executeSignupOperation.mockRejectedValueOnce(validationError);
    const app = createInternalBotApi("private-token", readyClient);
    const response = await withToken(request(app).post("/internal/operations"))
      .send(operation({ operationId: "invalid-operation" }))
      .expect(409);

    expect(response.body).toMatchObject({
      status: "failed",
      result: {
        code: "INVALID_INPUT",
        message: "Separate slot numbers with commas.",
      },
    });
  });

  it("returns 404 for unknown or interrupted operation records", async () => {
    const app = createInternalBotApi("private-token", readyClient);
    await withToken(
      request(app).get("/internal/operations/not-started"),
    ).expect(404, { error: "OPERATION_NOT_FOUND" });
  });

  it("validates and filters channel-access requests", async () => {
    const app = createInternalBotApi("private-token", readyClient);
    await withToken(request(app).post("/internal/channel-access"))
      .send({ guildId: "guild-1", userId: "user-1", channelIds: [1] })
      .expect(400, { error: "INVALID_CHANNEL_ACCESS_REQUEST" });
    await withToken(request(app).post("/internal/channel-access"))
      .send({
        guildId: "guild-1",
        userId: "user-1",
        channelIds: ["channel-1", "channel-2"],
      })
      .expect(200, { channelIds: ["channel-1"] });
    expect(filterAccessibleSignupSheetChannels).toHaveBeenCalledWith(
      readyClient,
      "guild-1",
      "user-1",
      ["channel-1", "channel-2"],
    );
  });

  it("maps forbidden channel access to 403", async () => {
    const forbidden = new Error("Forbidden");
    Object.assign(forbidden, { code: "FORBIDDEN" });
    filterAccessibleSignupSheetChannels.mockRejectedValueOnce(forbidden);
    const app = createInternalBotApi("private-token", readyClient);
    await withToken(request(app).post("/internal/channel-access"))
      .send({ guildId: "guild-1", userId: "user-1", channelIds: [] })
      .expect(403, { error: "CHANNEL_ACCESS_FORBIDDEN" });
  });

  it("serves independently requested dashboard schedule sections", async () => {
    const app = createInternalBotApi("private-token", readyClient);
    await withToken(request(app).post("/internal/dashboard-schedules"))
      .send({
        guildId: "guild-1",
        userId: "user-1",
        section: "upcoming-runs",
      })
      .expect(200, { upcomingRuns: [] });
    expect(getBotDashboardScheduleSection).toHaveBeenCalledWith(
      readyClient,
      "guild-1",
      "user-1",
      "upcoming-runs",
    );
  });

  it.each([
    [10004, 404, "DASHBOARD_RESOURCE_NOT_FOUND"],
    [10007, 404, "DASHBOARD_RESOURCE_NOT_FOUND"],
    [50001, 403, "DASHBOARD_FORBIDDEN"],
    [50013, 403, "DASHBOARD_FORBIDDEN"],
    ["FORBIDDEN", 403, "DASHBOARD_FORBIDDEN"],
  ])(
    "maps Discord dashboard error %s to %s",
    async (code, status, errorCode) => {
      const error = Object.assign(new Error("Discord lookup failed"), { code });
      getBotDashboardScheduleSection.mockRejectedValueOnce(error);
      const app = createInternalBotApi("private-token", readyClient);

      await withToken(request(app).post("/internal/dashboard-schedules"))
        .send({
          guildId: "guild-1",
          userId: "user-1",
          section: "upcoming-runs",
        })
        .expect(status, { error: errorCode });

      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it("returns and logs JSON 500 errors for dashboard failures", async () => {
    const error = new Error("Discord unavailable");
    getBotDashboardScheduleSection.mockRejectedValueOnce(error);
    const app = createInternalBotApi("private-token", readyClient);

    await withToken(request(app).post("/internal/dashboard-schedules"))
      .send({
        guildId: "guild-1",
        userId: "user-1",
        section: "cooldowns",
      })
      .expect(500, { error: "INTERNAL_ERROR" });

    expect(logger.error).toHaveBeenCalledWith(
      "Dashboard schedule request failed:",
      error,
    );
  });
});
