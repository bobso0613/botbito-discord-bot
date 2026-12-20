import type { Server } from "node:http";
import type { Client } from "discord.js";
import { logger } from "../utils/logger.js";
import { createInternalBotApi } from "./app.js";

/** Starts the private loopback API only when the shared token is configured. */
export const startInternalBotApi = (client: Client): Server | null => {
  const token = process.env.BOT_INTERNAL_API_TOKEN;
  if (!token) return null;
  const port = Number(process.env.BOT_INTERNAL_API_PORT ?? 3211);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("BOT_INTERNAL_API_PORT must be a valid port");
  }
  return createInternalBotApi(token, client).listen(port, "127.0.0.1", () => {
    logger.log(
      `Internal bot operation boundary listening on 127.0.0.1:${port}.`,
    );
  });
};

