import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { createHash } from "node:crypto";
import { createDiscordOAuthClient, createOAuthState } from "./oauth.js";

const config = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://botbito.example/auth/discord/callback",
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

describe("Discord OAuth client", () => {
  it("builds a PKCE authorization URL", () => {
    const oauth = createDiscordOAuthClient(config);
    const url = oauth.authorizationUrl("state-value", "verifier-value");

    expect(url.origin + url.pathname).toBe(
      "https://discord.com/api/v10/oauth2/authorize",
    );
    expect(url.searchParams.get("state")).toBe("state-value");
    expect(url.searchParams.get("scope")).toBe("identify guilds");
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update("verifier-value").digest("base64url"),
    );
  });

  it("exchanges a code with a form-encoded confidential request", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ access_token: "access-token" })),
    );
    const oauth = createDiscordOAuthClient(config);

    await expect(
      oauth.exchangeCode("code-value", "verifier-value"),
    ).resolves.toBe("access-token");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://discord.com/api/v10/oauth2/token");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    const body = init?.body as URLSearchParams;
    expect(body.get("client_secret")).toBe("client-secret");
    expect(body.get("code_verifier")).toBe("verifier-value");
  });

  it("normalizes Discord user and guild responses", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "user-1",
            username: "alice",
            discriminator: "1234",
            global_name: "Alice",
            avatar: "avatar-hash",
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: "guild-1",
              name: "Guild",
              icon: "icon-hash",
              owner: true,
              permissions: "8",
            },
          ]),
        ),
      );
    const oauth = createDiscordOAuthClient(config);

    await expect(oauth.getUser("access-token")).resolves.toEqual({
      id: "user-1",
      username: "alice",
      tag: "alice#1234",
      globalName: "Alice",
      avatarUrl: "https://cdn.discordapp.com/avatars/user-1/avatar-hash.png",
    });
    await expect(oauth.getGuilds("access-token")).resolves.toEqual([
      {
        id: "guild-1",
        name: "Guild",
        iconUrl: "https://cdn.discordapp.com/icons/guild-1/icon-hash.png",
        owner: true,
        permissions: "8",
      },
    ]);
  });

  it("omits legacy discriminators and absent media hashes", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "user-1",
          username: "alice",
          discriminator: "0",
          global_name: null,
          avatar: null,
        }),
      ),
    );
    const oauth = createDiscordOAuthClient(config);

    await expect(oauth.getUser("access-token")).resolves.toMatchObject({
      tag: "alice",
      globalName: null,
      avatarUrl: null,
    });
  });

  it("checks OAuth error status before parsing JSON", async () => {
    const json = jest.fn<() => Promise<unknown>>();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      json,
    } as unknown as Response);
    const oauth = createDiscordOAuthClient(config);

    await expect(oauth.exchangeCode("bad-code", "verifier")).rejects.toThrow(
      "Discord OAuth request failed (401)",
    );
    expect(json).not.toHaveBeenCalled();
  });

  it("creates independent URL-safe state and verifier values", () => {
    const first = createOAuthState();
    const second = createOAuthState();

    expect(first.state).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(first.verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(first.state).not.toBe(first.verifier);
    expect(second.state).not.toBe(first.state);
  });
});
