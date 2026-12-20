import request from "supertest";
import type { Client } from "discord.js";
import { createInternalBotApi } from "./app.js";

describe("internal bot operation boundary", () => {
  const app = createInternalBotApi("private-token");

  it("requires its service token", async () => {
    await request(app)
      .post("/internal/operations")
      .send({ type: "update-guild-settings" })
      .expect(401, { error: "INVALID_INTERNAL_TOKEN" });
  });

  it("advertises that mutations are disabled and rejects them", async () => {
    await request(app)
      .get("/internal/health")
      .expect(200, { status: "ok", mutationsEnabled: false });
    await request(app)
      .post("/internal/operations")
      .set("authorization", "Bearer private-token")
      .send({
        operationId: "operation-1",
        type: "guild-settings",
        guildId: "guild-1",
        actor: {
          userId: "user-1",
          username: "alice",
          displayName: "Alice",
          avatarUrl: null,
          owner: true,
          permissions: "8",
        },
      })
      .expect(503, { error: "BOT_MUTATIONS_DISABLED" });
  });

  it("returns 503 while the Discord gateway client is not ready", async () => {
    const notReady = {
      isReady: () => false,
    } as unknown as Client;
    const readyAwareApp = createInternalBotApi("private-token", notReady);
    await request(readyAwareApp)
      .post("/internal/operations")
      .set("authorization", "Bearer private-token")
      .send({
        operationId: "operation-ready-1",
        type: "guild-settings",
        guildId: "guild-1",
        actor: {
          userId: "user-1",
          username: "alice",
          displayName: "Alice",
          avatarUrl: null,
          owner: true,
          permissions: "8",
        },
      })
      .expect(503, { error: "BOT_NOT_READY" });
  });
});

