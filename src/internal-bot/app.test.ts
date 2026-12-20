import request from "supertest";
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
});

