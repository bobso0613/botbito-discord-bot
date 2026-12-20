import type {
  BotOperationRecord,
  BotOperationRequest,
} from "../internal-bot/types.js";

export type BotOperation = BotOperationRequest;

export interface BotOperationClient {
  submit(operation: BotOperation): Promise<BotOperationRecord>;
  get(operationId: string): Promise<BotOperationRecord | null>;
}

export class BotOperationUnavailableError extends Error {
  readonly code = "BOT_OPERATION_SERVICE_UNAVAILABLE";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BotOperationUnavailableError";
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
    });
  } catch (error) {
    throw new BotOperationUnavailableError(
      "The Discord bot operation service is unavailable. Start the bot gateway process and retry.",
      { cause: error },
    );
  }
  const body = (await response.json()) as BotOperationRecord;
  if (!response.ok && response.status !== 409) {
    throw new Error(`Bot operation rejected (${response.status})`);
  }
  return body;
};

export const getBotOperation = async (
  baseUrl: string,
  token: string,
  operationId: string,
): Promise<BotOperationRecord | null> => {
  const url = assertLoopback(baseUrl);
  const response = await fetch(
    new URL(`/internal/operations/${encodeURIComponent(operationId)}`, url),
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Bot operation lookup rejected (${response.status})`);
  return (await response.json()) as BotOperationRecord;
};

export const createBotOperationClient = (
  baseUrl: string,
  token: string,
): BotOperationClient => ({
  submit: (operation) => submitBotOperation(baseUrl, token, operation),
  get: (operationId) => getBotOperation(baseUrl, token, operationId),
});

