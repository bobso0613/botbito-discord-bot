import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  BotDashboardRequestError,
  BotOperationUnavailableError,
  createBotOperationClient,
  getAccessibleSignupChannels,
  getBotOperation,
  submitBotOperation,
} from "./bot-operation-client.js";
import type { BotOperation } from "./bot-operation-client.js";

const operation: BotOperation = {
  operationId: "operation-1",
  type: "signup-action",
  guildId: "guild-1",
  channelId: "channel-1",
  action: "add",
  actor: {
    userId: "user-1",
    username: "alice",
    displayName: "Alice",
    avatarUrl: null,
    owner: true,
    permissions: "8",
  },
  payload: { input: "1" },
};

const record = {
  operationId: operation.operationId,
  status: "succeeded" as const,
  result: { ok: true },
  audit: {
    actor: operation.actor,
    guildId: operation.guildId,
    type: operation.type,
    action: operation.action,
    completedAt: "2026-01-01T00:00:00.000Z",
  },
};

const originalFetch = globalThis.fetch;
let fetchMock: jest.MockedFunction<typeof fetch>;

beforeEach(() => {
  fetchMock = jest.fn<typeof fetch>();
  globalThis.fetch = fetchMock;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("bot operation client", () => {
  it("rejects non-loopback internal URLs", async () => {
    await expect(
      submitBotOperation("https://botbito.example", "token", operation),
    ).rejects.toThrow("BOT_INTERNAL_URL must use a loopback host");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("submits JSON operations and accepts successful conflict records", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify(record), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...record, status: "failed" }), {
          status: 409,
        }),
      );

    await expect(
      submitBotOperation("http://127.0.0.1:3211", "token", operation),
    ).resolves.toEqual(record);
    await expect(
      submitBotOperation("http://127.0.0.1:3211", "token", operation),
    ).resolves.toMatchObject({ status: "failed" });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("http://127.0.0.1:3211/internal/operations"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(operation),
        headers: expect.objectContaining({ authorization: "Bearer token" }),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("wraps network and timeout failures as service unavailable", async () => {
    const timeout = new DOMException("timed out", "TimeoutError");
    fetchMock.mockRejectedValue(timeout);

    await expect(
      submitBotOperation("http://127.0.0.1:3211", "token", operation),
    ).rejects.toMatchObject({
      name: "BotOperationUnavailableError",
      code: "BOT_OPERATION_SERVICE_UNAVAILABLE",
      cause: timeout,
    });
  });

  it("checks non-2xx submit status before parsing JSON", async () => {
    const json = jest.fn<() => Promise<unknown>>();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      text: jest.fn(async () => "not ready"),
      json,
    } as unknown as Response);

    await expect(
      submitBotOperation("http://127.0.0.1:3211", "token", operation),
    ).rejects.toThrow("Bot operation rejected (503): not ready");
    expect(json).not.toHaveBeenCalled();
  });

  it("returns null for unknown operations and rejects other lookup failures", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));

    await expect(
      getBotOperation("http://[::1]:3211", "token", "operation-1"),
    ).resolves.toBeNull();
    await expect(
      getBotOperation("http://127.0.0.1:3211", "token", "operation-1"),
    ).rejects.toThrow("Bot operation lookup rejected (500)");
  });

  it("validates channel-access responses and maps authorization rejection", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ channelIds: ["channel-1"] })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ channelIds: [1] })))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));

    await expect(
      getAccessibleSignupChannels(
        "http://127.0.0.1:3211",
        "token",
        "guild-1",
        "user-1",
        ["channel-1"],
      ),
    ).resolves.toEqual(["channel-1"]);
    await expect(
      getAccessibleSignupChannels(
        "http://127.0.0.1:3211",
        "token",
        "guild-1",
        "user-1",
        [],
      ),
    ).rejects.toThrow("invalid response");
    await expect(
      getAccessibleSignupChannels(
        "http://127.0.0.1:3211",
        "token",
        "guild-1",
        "user-1",
        [],
      ),
    ).rejects.toBeInstanceOf(BotOperationUnavailableError);
  });

  it("wraps the configured functions in a client", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify(record)))
      .mockResolvedValueOnce(new Response(JSON.stringify(record)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ channelIds: [] })));
    const client = createBotOperationClient("http://127.0.0.1:3211", "token");

    await client.submit(operation);
    await client.get(operation.operationId);
    await client.getAccessibleSignupChannels("guild-1", "user-1", []);

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("preserves dashboard authorization and missing-resource responses", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "DASHBOARD_FORBIDDEN" }), {
          status: 403,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: "DASHBOARD_RESOURCE_NOT_FOUND" }),
          { status: 404 },
        ),
      );
    const client = createBotOperationClient(
      "http://127.0.0.1:3211",
      "token",
    );

    await expect(
      client.getDashboardScheduleSection(
        "guild-1",
        "user-1",
        "upcoming-runs",
      ),
    ).rejects.toMatchObject<Partial<BotDashboardRequestError>>({
      name: "BotDashboardRequestError",
      status: 403,
      code: "DASHBOARD_FORBIDDEN",
    });
    await expect(
      client.getDashboardScheduleSection("guild-1", "user-1", "cooldowns"),
    ).rejects.toMatchObject<Partial<BotDashboardRequestError>>({
      status: 404,
      code: "DASHBOARD_RESOURCE_NOT_FOUND",
    });
  });
});
