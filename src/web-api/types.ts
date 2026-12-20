import "express-session";

export interface DashboardUser {
  id: string;
  username: string;
  tag?: string;
  globalName: string | null;
  avatarUrl: string | null;
}

export interface DashboardGuildMembership {
  id: string;
  name: string;
  iconUrl: string | null;
  owner: boolean;
  permissions: string;
}

declare module "express-session" {
  interface SessionData {
    user?: DashboardUser;
    guilds?: DashboardGuildMembership[];
    accessToken?: string;
    guildsCheckedAt?: number;
    oauthState?: {
      state: string;
      verifier: string;
    };
  }
}

