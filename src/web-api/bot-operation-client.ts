import type {
  BotOperationRecord,
  BotOperationRequest,
} from "../internal-bot/types.js";
import type {
  BotDashboardScheduleResult,
  BotDashboardScheduleSection,
} from "../internal-bot/dashboard.js";

export type BotOperation = BotOperationRequest;

export interface BotOperationClient {
  submit(operation: BotOperation): Promise<BotOperationRecord>;
  get(operationId: string): Promise<BotOperationRecord | null>;
  getAccessibleSignupChannels(
    guildId: string,
    userId: string,
    channelIds: readonly string[],
  ): Promise<string[]>;
  getDashboardScheduleSection(
    guildId: string,
    userId: string,
    section: BotDashboardScheduleSection,
  ): Promise<BotDashboardScheduleResult>;
}

export class BotOperationUnavailableError extends Error {
  readonly code = "BOT_OPERATION_SERVICE_UNAVAILABLE";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BotOperationUnavailableError";
  }
}

export class BotDashboardRequestError extends Error {
  readonly code: string;

  constructor(
    readonly status: 403 | 404,
    code: string,
  ) {
    super(`The Discord bot dashboard request failed (${status}): ${code}`);
    this.name = "BotDashboardRequestError";
    this.code = code;
  }
}

const assertLoopback = (baseUrl: string): URL => {
  const url = new URL(baseUrl);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") {
    throw new Error("BOT_INTERNAL_URL must use a loopback host");
  }
  return url;
};

export const submitBotOperation = async (
  baseUrl: string,
  token: string,
  operation: BotOperation,
): Promise<BotOperationRecord> => {
  const url = assertLoopback(baseUrl);
  let response: Response;
  try {
    response = await fetch(new URL("/internal/operations", url), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(operation),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new BotOperationUnavailableError(
      "The Discord bot operation service is unavailable. Start the bot gateway process and retry.",
      { cause: error },
    );
  }
  if (!response.ok && response.status !== 409) {
    const detail = await response.text();
    const suffix = detail ? `: ${detail}` : "";
    throw new Error(`Bot operation rejected (${response.status})${suffix}`);
  }
  return (await response.json()) as BotOperationRecord;
};

export const getBotOperation = async (
  baseUrl: string,
  token: string,
  operationId: string,
): Promise<BotOperationRecord | null> => {
  const url = assertLoopback(baseUrl);
  const response = await fetch(
    new URL(`/internal/operations/${encodeURIComponent(operationId)}`, url),
    {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.status === 404) return null;
  if (!response.ok)
    throw new Error(`Bot operation lookup rejected (${response.status})`);
  return (await response.json()) as BotOperationRecord;
};

export const getAccessibleSignupChannels = async (
  baseUrl: string,
  token: string,
  guildId: string,
  userId: string,
  channelIds: readonly string[],
): Promise<string[]> => {
  const url = assertLoopback(baseUrl);
  let response: Response;
  try {
    response = await fetch(new URL("/internal/channel-access", url), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ guildId, userId, channelIds }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new BotOperationUnavailableError(
      "The Discord bot operation service is unavailable. Start the bot gateway process and retry.",
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new BotOperationUnavailableError(
      `The Discord bot authorization service rejected the request (${response.status}).`,
    );
  }
  const body = (await response.json()) as { channelIds?: unknown };
  if (
    !Array.isArray(body.channelIds) ||
    body.channelIds.some((channelId) => typeof channelId !== "string")
  ) {
    throw new Error("Bot channel authorization returned an invalid response.");
  }
  return body.channelIds;
};

export const createBotOperationClient = (
  baseUrl: string,
  token: string,
): BotOperationClient => ({
  submit: (operation) => submitBotOperation(baseUrl, token, operation),
  get: (operationId) => getBotOperation(baseUrl, token, operationId),
  getAccessibleSignupChannels: (guildId, userId, channelIds) =>
    getAccessibleSignupChannels(baseUrl, token, guildId, userId, channelIds),
  getDashboardScheduleSection: async (guildId, userId, section) => {
    const url = assertLoopback(baseUrl);
    let response: Response;
    try {
      response = await fetch(new URL("/internal/dashboard-schedules", url), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ guildId, userId, section }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new BotOperationUnavailableError(
        "The Discord bot dashboard service is unavailable. Start the bot gateway process and retry.",
        { cause: error },
      );
    }
    if (!response.ok) {
      if (response.status === 403 || response.status === 404) {
        const body = (await response.json().catch(() => ({}))) as {
          error?: unknown;
        };
        throw new BotDashboardRequestError(
          response.status,
          typeof body.error === "string"
            ? body.error
            : "DASHBOARD_REQUEST_REJECTED",
        );
      }
      throw new BotOperationUnavailableError(
        `The Discord bot dashboard service rejected the request (${response.status}).`,
      );
    }
    return (await response.json()) as BotDashboardScheduleResult;
  },
});
