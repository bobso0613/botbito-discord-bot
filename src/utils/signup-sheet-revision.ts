import type { SignupSheet } from "../types/signup-sheet.js";

/** Produces a deterministic opaque optimistic-concurrency token without exposing sheet data. */
export const getSignupSheetRevision = (sheet: SignupSheet): string => {
  const serialized = JSON.stringify(sheet);
  let hash = 2166136261;
  for (const character of serialized) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return `${serialized.length}:${(hash >>> 0).toString(36)}`;
};
