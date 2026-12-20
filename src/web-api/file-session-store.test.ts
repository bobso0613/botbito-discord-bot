import { randomUUID } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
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
});
