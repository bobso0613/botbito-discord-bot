import type { DashboardGuildMembership } from "./types.js";

export const createGuildRevalidator = (
  getGuilds: (accessToken: string) => Promise<DashboardGuildMembership[]>,
) => {
  const pendingBySession = new Map<
    string,
    Promise<DashboardGuildMembership[]>
  >();
  return (sessionId: string, accessToken: string) => {
    const pending = pendingBySession.get(sessionId);
    if (pending) return pending;
    const refresh = getGuilds(accessToken);
    pendingBySession.set(sessionId, refresh);
    void refresh.then(
      () => pendingBySession.delete(sessionId),
      () => pendingBySession.delete(sessionId),
    );
    return refresh;
  };
};
