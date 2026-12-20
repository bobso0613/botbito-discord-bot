import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Client } from "discord.js";
import type {
  ExportHistory,
  FindExistingThread,
  SignupExportResult,
  SignupExportHistoryEntry,
} from "../types/signup-export.js";
import { getExportRosterUserIds } from "../utils/signup-export-roster.js";
export type {
  RecoveredSignupExport,
  SignupExportResult,
} from "../types/signup-export.js";

const exportQueues = new Map<string, Promise<void>>();

/** Reads structured run keys without interpreting legacy migration or older opaque keys. */
const parseRunKey = (key: string): string[] | null => {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) &&
      (parts.length === 2 || parts.length === 3) &&
      parts.every((part) => typeof part === "string")
      ? parts
      : null;
  } catch {
    return null;
  }
};

/** Combined exports overlap every saved split instance, even after signup selections change. */
const getSavedSplitKeys = (
  history: ExportHistory,
  runKey: string,
): string[] => {
  const requested = parseRunKey(runKey);
  if (requested?.length !== 2) return [];
  return Object.keys(history).filter((key) => {
    const saved = parseRunKey(key);
    return (
      saved?.length === 3 &&
      saved[0] === requested[0] &&
      saved[1] === requested[1]
    );
  });
};

/** Loads saved export history, treating an absent file as an empty history. */
const readHistory = async (path: string): Promise<ExportHistory> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as ExportHistory;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
};

/** Returns persisted export metadata for read-only consumers. */
export const getGuildSignupExports = async (
  guildId: string,
): Promise<ExportHistory> =>
  readHistory(
    resolve(process.cwd(), "private", "signup-exports", `${guildId}.json`),
  );

/**
 * Lists unique thread mentions from this guild's saved signup exports for a member.
 * Participation uses stored roster IDs, falling back to roster-only mentions for legacy history.
 * Discord titles must contain the hourglass (U+23F3) and omit NO SHARE (case-insensitive).
 * Skips missing contents or IDs, unreadable channels, non-threads, and other guilds.
 * @param client Discord client used to resolve thread titles, using cached channels when available.
 * @param guildId Guild whose private/signup-exports history is searched.
 * @param userId Invoking member's Discord ID, not their payout-sheet tag.
 * @returns Unique thread mentions, or an empty list for no matches, absent history, or malformed JSON.
 * @throws For history read failures other than missing files or invalid JSON.
 */
export const getCurrentlyVendingThreads = async (
  client: Client,
  guildId: string,
  userId: string,
): Promise<string[]> => {
  let history: ExportHistory;
  try {
    history = await readHistory(
      resolve(process.cwd(), "private", "signup-exports", `${guildId}.json`),
    );
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  const threadIds = new Set(
    Object.values(history)
      .filter((entry) =>
        (
          entry.participantUserIds ??
          entry.sheetsSync?.userIds ??
          getExportRosterUserIds(entry.contents ?? [])
        ).includes(userId),
      )
      .flatMap((entry) => (entry.threadId ? [entry.threadId] : [])),
  );
  const matches = await Promise.all(
    Array.from(threadIds, async (threadId) => {
      const thread = await client.channels.fetch(threadId).catch(() => null);
      return thread?.isThread() &&
        thread.guildId === guildId &&
        thread.name.includes("\u23f3") &&
        !thread.name.toUpperCase().includes("NO SHARE")
        ? `<#${thread.id}>`
        : null;
    }),
  );
  return matches.filter((thread) => thread !== null);
};

/** Atomically persists export history through a temporary file and rename. */
const writeHistory = async (
  path: string,
  history: ExportHistory,
): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(history, null, 2), "utf8");
  await rename(temporaryPath, path);
};

/** Backfills ID-only or pending history from the original forum post without using a new roster. */
const repairHistoryEntry = async (
  path: string,
  history: ExportHistory,
  key: string,
  findExistingThread: FindExistingThread,
): Promise<void> => {
  const saved = history[key]!;
  if (saved.threadId && saved.contents && saved.removal?.sheets !== "confirmed")
    return;
  const recovered = await findExistingThread(key, saved.threadId ?? undefined);
  if (!recovered) {
    if (saved.threadId) history[key] = { threadId: null };
    return;
  }
  const recoveredContents =
    typeof recovered === "string" ? null : recovered.contents;
  const deliveryIncomplete =
    Boolean(saved.sheetsSync && saved.contents) &&
    (saved.contents!.length !== recoveredContents?.length ||
      saved.contents!.some(
        (content, index) => content !== recoveredContents?.[index],
      ));
  history[key] =
    typeof recovered === "string"
      ? { ...saved, threadId: recovered }
      : { ...saved, ...recovered };
  if (recoveredContents) {
    history[key]!.participantUserIds =
      history[key]!.sheetsSync?.userIds ??
      getExportRosterUserIds(recoveredContents);
  }
  if (deliveryIncomplete && history[key]!.sheetsSync) {
    history[key]!.sheetsSync = {
      ...history[key]!.sheetsSync,
      deliveryIncomplete: true,
    };
  }
  await writeHistory(path, history);
};

/** Finds overlapping saved coverage, releasing empty reservations only when forum lookup is available. */
const findSavedExport = async (
  path: string,
  history: ExportHistory,
  keys: readonly string[],
  findExistingThread: FindExistingThread | undefined,
): Promise<SignupExportResult | null> => {
  for (const key of keys) {
    if (!Object.hasOwn(history, key)) continue;
    if (findExistingThread)
      await repairHistoryEntry(path, history, key, findExistingThread);
    const threadId = history[key]!.threadId;
    if (threadId || !findExistingThread) return { created: false, threadId };
    delete history[key];
  }
  return null;
};

/** Backfills missing organizer details without changing the identity already saved for an export. */
const backfillSavedOrganizer = async (
  path: string,
  history: ExportHistory,
  keys: readonly string[],
  threadId: string | null,
  organizer: Pick<
    SignupExportHistoryEntry,
    "organizerId" | "organizerName" | "organizerAvatarUrl"
  >,
): Promise<void> => {
  const savedKey = keys.find((key) => history[key]?.threadId === threadId);
  if (!savedKey) return;
  const savedEntry = history[savedKey]!;
  const organizerIdMatches =
    !savedEntry.organizerId || savedEntry.organizerId === organizer.organizerId;
  const missingOrganizerFields = {
    ...(!savedEntry.organizerId && organizer.organizerId
      ? { organizerId: organizer.organizerId }
      : {}),
    ...(organizerIdMatches &&
    !savedEntry.organizerName &&
    organizer.organizerName
      ? { organizerName: organizer.organizerName }
      : {}),
    ...(organizerIdMatches &&
    !savedEntry.organizerAvatarUrl &&
    organizer.organizerAvatarUrl
      ? { organizerAvatarUrl: organizer.organizerAvatarUrl }
      : {}),
  };
  if (Object.keys(missingOrganizerFields).length === 0) return;
  history[savedKey] = { ...savedEntry, ...missingOrganizerFields };
  await writeHistory(path, history);
};

/**
 * Serializes guild exports, checks history/forum identifiers, and reserves before creating a post.
 * Combined requests also check all saved split keys for the same full title/date identity.
 * Failed post creation releases the reservation; failed confirmation writes retain it for safety.
 * Empty reservations may retry after a successful forum recheck; lookup failures stay blocked.
 * @param guildId Guild whose private export history owns this run.
 * @param runKey Normalized full title/date key including the year and optional split instance.
 * @param createThread Creates a post and returns its ID after any roster delivery attempt.
 * @param findExistingThread Looks up coverage or recovers contents for a known thread ID. Without it, pending history stays blocked.
 * @param contents Exported roster messages saved with a newly created thread for participant lookup.
 * @param overlappingRunKeys Combined or per-instance keys whose coverage would duplicate this post.
 * @param metadata Optional Sheets retry snapshot and organizer identity captured for this export.
 * @returns Whether a new post was created and its ID, or null while an earlier export is pending.
 * @throws For unreadable history, unsuccessful forum checks, creation failures, or persistence failures.
 */
export const exportSignupRun = async (
  guildId: string,
  runKey: string,
  createThread: () => Promise<string>,
  findExistingThread?: FindExistingThread,
  contents?: readonly string[],
  overlappingRunKeys: readonly string[] = [],
  metadata: Pick<
    SignupExportHistoryEntry,
    | "sheetsSync"
    | "organizerId"
    | "organizerName"
    | "organizerAvatarUrl"
    | "signupChannelId"
  > = {},
): Promise<SignupExportResult> => {
  const {
    sheetsSync,
    organizerId,
    organizerName,
    organizerAvatarUrl,
    signupChannelId,
  } = metadata;
  const organizerMetadata = {
    ...(organizerId && { organizerId }),
    ...(organizerName && { organizerName }),
    ...(organizerAvatarUrl && { organizerAvatarUrl }),
  };
  const entryMetadata = {
    ...organizerMetadata,
    ...(signupChannelId && { signupChannelId }),
    ...(contents && {
      contents,
      participantUserIds:
        sheetsSync?.userIds ?? getExportRosterUserIds(contents),
    }),
    ...(sheetsSync && { sheetsSync }),
  };
  const path = resolve(
    process.cwd(),
    "private",
    "signup-exports",
    `${guildId}.json`,
  );
  let result: SignupExportResult = { created: false, threadId: null };
  const previous = exportQueues.get(guildId) ?? Promise.resolve();
  const operation = previous.then(async () => {
    const history = await readHistory(path);
    const keys = [
      ...new Set([
        runKey,
        ...overlappingRunKeys,
        ...getSavedSplitKeys(history, runKey),
      ]),
    ];
    const saved = await findSavedExport(
      path,
      history,
      keys,
      findExistingThread,
    );
    if (saved) {
      result = saved;
      await backfillSavedOrganizer(path, history, keys, saved.threadId, {
        organizerId,
        organizerName,
        organizerAvatarUrl,
      });
      return;
    }
    for (const key of keys) {
      const recovered = await findExistingThread?.(key);
      if (recovered) {
        history[key] =
          typeof recovered === "string"
            ? { threadId: recovered, ...organizerMetadata }
            : { ...recovered, ...organizerMetadata };
        await writeHistory(path, history);
        result.threadId = history[key]!.threadId;
        return;
      }
    }
    history[runKey] = {
      threadId: null,
      ...entryMetadata,
    };
    await writeHistory(path, history);
    let threadId: string;
    try {
      threadId = await createThread();
    } catch (error) {
      delete history[runKey];
      await writeHistory(path, history);
      throw error;
    }
    history[runKey] = {
      threadId,
      ...entryMetadata,
    };
    await writeHistory(path, history);
    result = { created: true, threadId };
  });
  exportQueues.set(
    guildId,
    operation.catch(() => undefined),
  );
  await operation;
  return result;
};

/** Serializes thread history edits with exports, preserving sync input across failed attempts. */
export const withSignupExportHistory = async <Result>(
  guildId: string,
  threadId: string,
  action: (
    entry: SignupExportHistoryEntry,
    save: () => Promise<void>,
    history: ExportHistory,
  ) => Promise<Result>,
): Promise<Result> => {
  const previous = exportQueues.get(guildId) ?? Promise.resolve();
  const operation = previous.then(async () => {
    const path = resolve(
      process.cwd(),
      "private",
      "signup-exports",
      `${guildId}.json`,
    );
    const history = await readHistory(path);
    const matches = Object.values(history).filter(
      (entry) => entry.threadId === threadId,
    );
    if (matches.length !== 1) {
      throw new Error(
        "The export history is missing or ambiguous; update Google Sheets manually.",
      );
    }
    return action(matches[0]!, () => writeHistory(path, history), history);
  });
  exportQueues.set(
    guildId,
    operation.then(
      () => undefined,
      () => undefined,
    ),
  );
  return operation;
};

/** Returns the original organizer for a uniquely matched export thread. */
export const getSignupExportOrganizerId = async (
  guildId: string,
  threadId: string,
): Promise<string | null> => {
  const previous = exportQueues.get(guildId) ?? Promise.resolve();
  const operation = previous.then(async () => {
    const history = await readHistory(
      resolve(process.cwd(), "private", "signup-exports", `${guildId}.json`),
    );
    const matches = Object.values(history).filter(
      (entry) => entry.threadId === threadId,
    );
    return matches.length === 1 ? (matches[0]!.organizerId ?? null) : null;
  });
  exportQueues.set(
    guildId,
    operation.then(
      () => undefined,
      () => undefined,
    ),
  );
  return operation;
};

/** Reads finalization state without requiring legacy threads to have export history. */
export const getSignupExportFinalization = async (
  guildId: string,
  threadId: string,
): Promise<SignupExportHistoryEntry["shareFinalization"]> => {
  const previous = exportQueues.get(guildId) ?? Promise.resolve();
  const operation = previous.then(async () => {
    const history = await readHistory(
      resolve(process.cwd(), "private", "signup-exports", `${guildId}.json`),
    );
    const matches = Object.values(history).filter(
      (entry) => entry.threadId === threadId,
    );
    if (matches.length > 1) {
      throw new Error(
        "The export history is ambiguous; contact an administrator before editing this payout.",
      );
    }
    if (matches[0]?.removal) {
      throw new Error("This payout is being removed; edits are disabled.");
    }
    return matches[0]?.shareFinalization;
  });
  exportQueues.set(
    guildId,
    operation.then(
      () => undefined,
      () => undefined,
    ),
  );
  return operation;
};

/**
 * Blocks edits once finalization is selected.
 * Callers must hold queuePayoutSheetOperation through this check and the Discord mutation.
 */
export const assertSignupExportEditable = async (
  guildId: string,
  threadId: string,
): Promise<void> => {
  if (await getSignupExportFinalization(guildId, threadId)) {
    throw new Error(
      "This payout is being finalized or has already been finalized; vendor and roster edits are disabled.",
    );
  }
};
