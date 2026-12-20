import { createHash, randomBytes } from "node:crypto";
import type {
  DashboardGuildMembership,
  DashboardUser,
} from "./types.js";

const DISCORD_API_ORIGIN = "https://discord.com/api/v10";

export interface DiscordOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface DiscordOAuthClient {
  authorizationUrl(state: string, verifier: string): URL;
  exchangeCode(code: string, verifier: string): Promise<string>;
  getUser(accessToken: string): Promise<DashboardUser>;
  getGuilds(accessToken: string): Promise<DashboardGuildMembership[]>;
}

const randomUrlSafe = (): string => randomBytes(32).toString("base64url");

const requestJson = async <T>(
  url: string,
  init: RequestInit,
): Promise<T> => {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`Discord OAuth request failed (${response.status})`);
  }
  return (await response.json()) as T;
};

/** Confidential OAuth client with authorization-code + PKCE; secrets never enter sessions. */
export const createDiscordOAuthClient = (
  config: DiscordOAuthConfig,
): DiscordOAuthClient => ({
  authorizationUrl(state, verifier) {
    const url = new URL(`${DISCORD_API_ORIGIN}/oauth2/authorize`);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "identify guilds");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set(
      "code_challenge",
      createHash("sha256").update(verifier).digest("base64url"),
    );
    return url;
  },
  async exchangeCode(code, verifier) {
    const body = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: config.redirectUri,
    });
    const token = await requestJson<{ access_token: string }>(
      `${DISCORD_API_ORIGIN}/oauth2/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      },
    );
    return token.access_token;
  },
  async getUser(accessToken) {
    const user = await requestJson<{
      id: string;
      username: string;
      discriminator?: string;
      global_name?: string | null;
      avatar?: string | null;
    }>(`${DISCORD_API_ORIGIN}/users/@me`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    return {
      id: user.id,
      username: user.username,
      tag:
        user.discriminator && user.discriminator !== "0"
          ? `${user.username}#${user.discriminator}`
          : user.username,
      globalName: user.global_name ?? null,
      avatarUrl: user.avatar
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
        : null,
    };
  },
  async getGuilds(accessToken) {
    const guilds = await requestJson<
      Array<{
        id: string;
        name: string;
        icon?: string | null;
        owner: boolean;
        permissions: string;
      }>
    >(`${DISCORD_API_ORIGIN}/users/@me/guilds`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    return guilds.map((guild) => ({
      id: guild.id,
      name: guild.name,
      iconUrl: guild.icon
        ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`
        : null,
      owner: guild.owner,
      permissions: guild.permissions,
    }));
  },
});

export const createOAuthState = (): { state: string; verifier: string } => ({
  state: randomUrlSafe(),
  verifier: randomUrlSafe(),
});

