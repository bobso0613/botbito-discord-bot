import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Finds the nearest ancestor containing the project package or private storage. */
export const findProjectRoot = (startDirectory: string): string => {
  let directory = startDirectory;
  while (true) {
    if (
      existsSync(resolve(directory, "package.json")) ||
      existsSync(resolve(directory, "private"))
    ) {
      return directory;
    }

    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  throw new Error(
    `Could not locate the Botbito project root from ${startDirectory}`,
  );
};

/** Absolute root of the Botbito source or compiled deployment. */
export const PROJECT_ROOT = findProjectRoot(
  dirname(fileURLToPath(import.meta.url)),
);

/** Resolves path segments relative to the Botbito project root. */
export const resolveProjectPath = (...segments: string[]): string =>
  resolve(PROJECT_ROOT, ...segments);
