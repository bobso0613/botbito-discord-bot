import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findProjectRoot,
  PROJECT_ROOT,
  resolveProjectPath,
} from "./project-root.js";

describe("project root", () => {
  let temporaryDirectory: string;

  beforeEach(async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), "botbito-project-root-"));
  });

  afterEach(async () => {
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  it("finds an ancestor containing package.json", async () => {
    await writeFile(join(temporaryDirectory, "package.json"), "{}");
    const nestedDirectory = join(temporaryDirectory, "dist", "web-api");
    await mkdir(nestedDirectory, { recursive: true });

    expect(findProjectRoot(nestedDirectory)).toBe(temporaryDirectory);
  });

  it("finds an ancestor containing private storage", async () => {
    await mkdir(join(temporaryDirectory, "private"));
    const nestedDirectory = join(temporaryDirectory, "dist", "web-api");
    await mkdir(nestedDirectory, { recursive: true });

    expect(findProjectRoot(nestedDirectory)).toBe(temporaryDirectory);
  });

  it("throws when no supported project marker exists", async () => {
    const nestedDirectory = join(temporaryDirectory, "dist", "web-api");
    await mkdir(nestedDirectory, { recursive: true });

    expect(() => findProjectRoot(nestedDirectory)).toThrow(
      `Could not locate the Botbito project root from ${nestedDirectory}`,
    );
  });

  it("resolves files from the module's project root", () => {
    const testDirectory = dirname(fileURLToPath(import.meta.url));
    expect(PROJECT_ROOT).toBe(resolve(testDirectory, "..", ".."));
    expect(resolveProjectPath("private", "discord_settings.json")).toBe(
      resolve(PROJECT_ROOT, "private", "discord_settings.json"),
    );
  });
});
