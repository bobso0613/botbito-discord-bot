import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { resolve } from "node:path";
import type { PayoutIdentityStore } from "../types/payout-identity.js";

const files = new Map<string, string>();
const readFile = jest.fn(async (path: string) => {
  const content = files.get(path);
  if (content !== undefined) return content;
  throw Object.assign(new Error("missing"), { code: "ENOENT" });
});
const writeFile = jest.fn(async (path: string, content: string) => {
  files.set(path, content);
});
const rename = jest.fn(async (from: string, to: string) => {
  const content = files.get(from);
  if (content === undefined) throw new Error("missing temporary file");
  files.delete(from);
  files.set(to, content);
});

jest.unstable_mockModule("node:crypto", () => ({
  randomUUID: () => "identity-uuid",
}));
jest.unstable_mockModule("node:fs/promises", () => ({
  mkdir: jest.fn(),
  readFile,
  rename,
  writeFile,
}));

const {
  backfillPayoutIdentities,
  getPayoutIdentity,
  getBackfilledPayoutIdentity,
  readPayoutIdentities,
  resolvePayoutIdentity,
  updatePayoutIdentities,
} = await import("./payout-identity.service.js");

const path = (guildId = "123") =>
  resolve(process.cwd(), "private", "payout-identities", `${guildId}.json`);

beforeEach(() => {
  files.clear();
  jest.clearAllMocks();
});

describe("payout identity service", () => {
  it("returns unavailable for an unmapped user and an absent file", async () => {
    await expect(getPayoutIdentity("123", "user")).resolves.toEqual({
      userId: "user",
      currentTag: null,
      tags: [],
      available: false,
    });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("persists renamed tags and does not replace the established current tag during backfill", async () => {
    await updatePayoutIdentities("123", [
      { userId: "user", discordTag: "old-name" },
    ]);
    await updatePayoutIdentities("123", [
      { userId: "user", discordTag: "New-Name" },
    ]);
    await backfillPayoutIdentities("123", [
      { userId: "user", discordTag: "old-name" },
      { userId: "other", discordTag: "tip-recipient" },
    ]);

    await expect(getPayoutIdentity("123", "user")).resolves.toEqual({
      userId: "user",
      currentTag: "New-Name",
      tags: ["new-name", "old-name"],
      available: true,
    });
    await expect(getPayoutIdentity("123", "other")).resolves.toMatchObject({
      currentTag: "tip-recipient",
      tags: ["tip-recipient"],
    });
    expect(JSON.parse(files.get(path())!)).toMatchObject({ version: 1 });
  });

  it("makes every identity unavailable when any of its tags conflicts", () => {
    const store = {
      version: 1,
      users: {
        first: {
          userId: "first",
          currentTag: "new-first",
          aliases: ["reused"],
        },
        second: {
          userId: "second",
          currentTag: "Reused",
          aliases: [],
        },
      },
    } satisfies PayoutIdentityStore;

    expect(resolvePayoutIdentity(store, "first")).toEqual({
      userId: "first",
      currentTag: null,
      tags: [],
      available: false,
    });
    expect(resolvePayoutIdentity(store, "second")).toEqual({
      userId: "second",
      currentTag: null,
      tags: [],
      available: false,
    });
  });

  it("fails closed on malformed or foreign mapping data", async () => {
    files.set(path(), "{}");
    await expect(readPayoutIdentities("123")).rejects.toThrow("invalid");
    files.set(
      path(),
      JSON.stringify({
        version: 1,
        users: {
          wrong: {
            userId: "different",
            currentTag: "alice",
            aliases: [],
          },
        },
      }),
    );
    await expect(readPayoutIdentities("123")).rejects.toThrow("invalid");
    files.set(path(), "not-json");
    await expect(readPayoutIdentities("123")).rejects.toThrow();
  });

  it("ignores blank identities and deduplicates normalized aliases", async () => {
    await updatePayoutIdentities("123", [
      { userId: "", discordTag: "ignored" },
      { userId: "blank-tag", discordTag: "@" },
      { userId: "user", discordTag: "Alice" },
      { userId: "user", discordTag: " @ALICE " },
    ]);

    expect(await getPayoutIdentity("123", "user")).toEqual({
      userId: "user",
      currentTag: "@ALICE",
      tags: ["alice"],
      available: true,
    });
    expect(Object.keys((await readPayoutIdentities("123")).users)).toEqual([
      "user",
    ]);
  });

  it("uses administrator exclusions for read-only history backfills", async () => {
    const store = {
      version: 1,
      users: {
        user: {
          userId: "user",
          currentTag: "current",
          aliases: [],
          ignoredAliases: ["wrong"],
        },
      },
    } satisfies PayoutIdentityStore;
    files.set(path(), JSON.stringify(store));

    await expect(
      getBackfilledPayoutIdentity("123", "user", [
        { userId: "user", discordTag: "wrong" },
        { userId: "user", discordTag: "old" },
      ]),
    ).resolves.toEqual({
      userId: "user",
      currentTag: "current",
      tags: ["current", "old"],
      available: true,
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(JSON.parse(files.get(path())!)).toEqual(store);
  });

  it("promotes freshly observed retained or ignored aliases to current", async () => {
    const store = {
      version: 1,
      users: {
        user: {
          userId: "user",
          currentTag: "new-name",
          aliases: ["old-name"],
          ignoredAliases: ["wrong-name"],
        },
      },
    } satisfies PayoutIdentityStore;
    files.set(path(), JSON.stringify(store));

    await updatePayoutIdentities("123", [
      { userId: "user", discordTag: "old-name" },
      { userId: "user", discordTag: "wrong-name" },
    ]);

    expect(await getPayoutIdentity("123", "user")).toEqual({
      userId: "user",
      currentTag: "wrong-name",
      tags: ["wrong-name", "new-name", "old-name"],
      available: true,
    });
    expect(JSON.parse(files.get(path())!)).toEqual({
      version: 1,
      users: {
        user: {
          userId: "user",
          currentTag: "wrong-name",
          aliases: ["new-name", "old-name"],
        },
      },
    });
  });

  it("does not promote retained or ignored aliases during backfill", async () => {
    const store = {
      version: 1,
      users: {
        user: {
          userId: "user",
          currentTag: "new-name",
          aliases: ["old-name"],
          ignoredAliases: ["wrong-name"],
        },
      },
    } satisfies PayoutIdentityStore;
    files.set(path(), JSON.stringify(store));

    await backfillPayoutIdentities("123", [
      { userId: "user", discordTag: "old-name" },
      { userId: "user", discordTag: "wrong-name" },
    ]);

    expect(await getPayoutIdentity("123", "user")).toEqual({
      userId: "user",
      currentTag: "new-name",
      tags: ["new-name", "old-name"],
      available: true,
    });
    expect(JSON.parse(files.get(path())!)).toEqual(store);
  });

  it("rejects nonnumeric guild IDs before resolving a path", async () => {
    await expect(readPayoutIdentities("guild")).rejects.toThrow("Invalid");
  });
});
