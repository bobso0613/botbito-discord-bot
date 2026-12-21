import { randomUUID } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import session from "express-session";
import { FileSessionStore } from "./file-session-store.js";

describe("FileSessionStore", () => {
  const directory = join(tmpdir(), `botbito-session-${randomUUID()}`);
  const store = new FileSessionStore(
    directory,
    "a-session-secret-with-at-least-32-characters",
  );

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("persists encrypted session data and destroys it on logout", async () => {
    const data = {
      cookie: new session.Cookie({
        maxAge: 60_000,
        originalMaxAge: 60_000,
      }),
      accessToken: "private-access-token",
    } as session.SessionData;
    await new Promise<void>((resolve, reject) =>
      store.set("session-1", data, (error) =>
        error ? reject(error) : resolve(),
      ),
    );

    const [file] = await readdir(directory);
    const encrypted = await readFile(join(directory, file!), "utf8");
    expect(encrypted).not.toContain("private-access-token");

    const restored = await new Promise<session.SessionData | null | undefined>(
      (resolve, reject) =>
        store.get("session-1", (error, value) =>
          error ? reject(error) : resolve(value),
        ),
    );
    expect(restored).toMatchObject({ accessToken: "private-access-token" });

    await new Promise<void>((resolve, reject) =>
      store.destroy("session-1", (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    await expect(
      new Promise<session.SessionData | null | undefined>((resolve, reject) =>
        store.get("session-1", (error, value) =>
          error ? reject(error) : resolve(value),
        ),
      ),
    ).resolves.toBeNull();
  });

  it("removes expired session files instead of returning stale data", async () => {
    const expired = new session.Cookie({
      expires: new Date(Date.now() - 1_000),
    });
    await new Promise<void>((resolve, reject) =>
      store.set(
        "expired-session",
        { cookie: expired, accessToken: "expired" } as session.SessionData,
        (error) => error ? reject(error) : resolve(),
      ),
    );

    const restored = await new Promise<session.SessionData | null | undefined>(
      (resolve, reject) =>
        store.get("expired-session", (error, value) =>
          error ? reject(error) : resolve(value),
        ),
    );
    expect(restored).toBeNull();
    const files = await readdir(directory);
    expect(files).toHaveLength(0);
  });

  it("discards and removes a corrupt session file", async () => {
    const data = {
      cookie: new session.Cookie({ maxAge: 60_000 }),
    } as session.SessionData;
    await new Promise<void>((resolve, reject) =>
      store.set("corrupt-session", data, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    const [file] = await readdir(directory);
    await writeFile(join(directory, file!), "not encrypted json", "utf8");

    await expect(new Promise<session.SessionData | null | undefined>(
      (resolve, reject) =>
        store.get("corrupt-session", (error, value) =>
          error ? reject(error) : resolve(value),
        ),
    )).resolves.toBeNull();
    await expect(readdir(directory)).resolves.not.toContain(file);
  });

  it("invalidates persisted sessions when the encryption secret rotates", async () => {
    const oldStore = new FileSessionStore(
      directory,
      "old-session-secret-with-at-least-32-characters",
    );
    const newStore = new FileSessionStore(
      directory,
      "new-session-secret-with-at-least-32-characters",
    );
    await new Promise<void>((resolve, reject) =>
      oldStore.set(
        "rotated-session",
        {
          cookie: new session.Cookie({ maxAge: 60_000 }),
          accessToken: "private",
        } as session.SessionData,
        (error) => error ? reject(error) : resolve(),
      ),
    );

    await expect(new Promise<session.SessionData | null | undefined>(
      (resolve, reject) =>
        newStore.get("rotated-session", (error, value) =>
          error ? reject(error) : resolve(value),
        ),
    )).resolves.toBeNull();
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("touch re-encrypts the session and extends its cookie expiry", async () => {
    const firstExpiry = Date.now() + 30_000;
    const secondExpiry = Date.now() + 120_000;
    const initial = {
      cookie: new session.Cookie({ expires: new Date(firstExpiry) }),
      accessToken: "before-touch",
    } as session.SessionData;
    await new Promise<void>((resolve, reject) =>
      store.set("touch-session", initial, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    const touched = {
      ...initial,
      cookie: new session.Cookie({ expires: new Date(secondExpiry) }),
      accessToken: "after-touch",
    } as session.SessionData;
    await new Promise<void>((resolve, reject) =>
      store.touch("touch-session", touched, (error) =>
        error ? reject(error) : resolve(),
      ),
    );

    const restored = await new Promise<session.SessionData | null | undefined>(
      (resolve, reject) =>
        store.get("touch-session", (error, value) =>
          error ? reject(error) : resolve(value),
        ),
    );
    expect(restored).toMatchObject({ accessToken: "after-touch" });
    const [file] = await readdir(directory);
    const stored = JSON.parse(await readFile(join(directory, file!), "utf8"));
    expect(stored.expiresAt).toBe(secondExpiry);
    await new Promise<void>((resolve, reject) =>
      store.destroy("touch-session", (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  });

  it("prunes expired and invalid files after the write threshold", async () => {
    const pruneDirectory = join(
      tmpdir(),
      `botbito-session-prune-${randomUUID()}`,
    );
    const pruneStore = new FileSessionStore(
      pruneDirectory,
      "a-session-secret-with-at-least-32-characters",
    );
    for (let index = 0; index < 99; index += 1) {
      await new Promise<void>((resolve, reject) =>
        pruneStore.set(
          `active-${index}`,
          {
            cookie: new session.Cookie({ maxAge: 60_000 }),
          } as session.SessionData,
          (error) => error ? reject(error) : resolve(),
        ),
      );
    }
    await new Promise<void>((resolve, reject) =>
      pruneStore.set(
        "expired-prune-target",
        {
          cookie: new session.Cookie({ expires: new Date(Date.now() - 1_000) }),
        } as session.SessionData,
        (error) => error ? reject(error) : resolve(),
      ),
    );

    for (let attempt = 0; attempt < 50; attempt += 1) {
      if ((await readdir(pruneDirectory)).length === 99) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await readdir(pruneDirectory)).toHaveLength(99);
    await expect(new Promise<session.SessionData | null | undefined>(
      (resolve, reject) =>
        pruneStore.get("expired-prune-target", (error, value) =>
          error ? reject(error) : resolve(value),
        ),
    )).resolves.toBeNull();
    await rm(pruneDirectory, { recursive: true, force: true });
  });
});
