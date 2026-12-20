import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import session from "express-session";
import { logger } from "../utils/logger.js";

interface EncryptedSession {
  expiresAt: number;
  iv: string;
  tag: string;
  ciphertext: string;
}

const cookieExpiry = (data: session.SessionData): number => {
  if (typeof data.cookie.expires === "string") {
    return Date.parse(data.cookie.expires);
  }
  return data.cookie.expires?.getTime() ?? Date.now() + 7 * 24 * 60 * 60_000;
};

/** Encrypted, single-process persistent sessions for the loopback web API. */
export class FileSessionStore extends session.Store {
  private readonly key: Buffer;
  private writesSincePrune = 0;

  constructor(
    private readonly directory: string,
    secret: string,
  ) {
    super();
    this.key = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(secret),
        "botbito-web-sessions",
        "aes-256-gcm",
        32,
      ),
    );
  }

  private sessionFile(sessionId: string): string {
    const digest = createHash("sha256").update(sessionId).digest("hex");
    return join(this.directory, `${digest}.json`);
  }

  private encrypt(data: session.SessionData, expiresAt: number): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const plaintext = Buffer.concat([
      cipher.update(JSON.stringify(data), "utf8"),
      cipher.final(),
    ]);
    const stored: EncryptedSession = {
      expiresAt,
      iv: iv.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      ciphertext: plaintext.toString("base64url"),
    };
    return JSON.stringify(stored);
  }

  private decrypt(contents: string): {
    expiresAt: number;
    data: session.SessionData;
  } {
    const stored = JSON.parse(contents) as EncryptedSession;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(stored.iv, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(stored.tag, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(stored.ciphertext, "base64url")),
      decipher.final(),
    ]);
    return {
      expiresAt: stored.expiresAt,
      data: JSON.parse(plaintext.toString("utf8")) as session.SessionData,
    };
  }

  override get(
    sessionId: string,
    callback: (error: unknown, session?: session.SessionData | null) => void,
  ): void {
    void (async () => {
      try {
        const file = this.sessionFile(sessionId);
        const stored = this.decrypt(await readFile(file, "utf8"));
        if (stored.expiresAt <= Date.now()) {
          await rm(file, { force: true });
          callback(null, null);
          return;
        }
        callback(null, stored.data);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          callback(null, null);
          return;
        }
        logger.warn("Discarding unreadable web session:", error);
        await rm(this.sessionFile(sessionId), { force: true }).catch(
          (removeError) =>
            logger.warn("Could not remove unreadable web session:", removeError),
        );
        callback(null, null);
      }
    })();
  }

  override set(
    sessionId: string,
    data: session.SessionData,
    callback?: (error?: unknown) => void,
  ): void {
    void (async () => {
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const file = this.sessionFile(sessionId);
        const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
        await writeFile(
          temporary,
          this.encrypt(data, cookieExpiry(data)),
          { mode: 0o600 },
        );
        await rename(temporary, file);
        this.writesSincePrune += 1;
        if (this.writesSincePrune >= 100) {
          this.writesSincePrune = 0;
          void this.pruneExpired();
        }
        callback?.();
      } catch (error) {
        callback?.(error);
      }
    })();
  }

  override destroy(sessionId: string, callback?: (error?: unknown) => void) {
    void rm(this.sessionFile(sessionId), { force: true }).then(
      () => callback?.(),
      (error) => callback?.(error),
    );
  }

  override touch(
    sessionId: string,
    data: session.SessionData,
    callback?: (error?: unknown) => void,
  ): void {
    this.set(sessionId, data, callback);
  }

  private async pruneExpired(): Promise<void> {
    try {
      const { readdir } = await import("node:fs/promises");
      const entries = await readdir(this.directory, { withFileTypes: true });
      await Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
          .map(async (entry) => {
            const file = join(this.directory, entry.name);
            try {
              const stored = JSON.parse(
                await readFile(file, "utf8"),
              ) as EncryptedSession;
              if (stored.expiresAt <= Date.now()) {
                await rm(file, { force: true });
              }
            } catch (error) {
              logger.warn("Removing invalid web session file:", file, error);
              await rm(file, { force: true });
            }
          }),
      );
    } catch (error) {
      logger.warn("Could not prune expired web sessions:", error);
    }
  }
}
