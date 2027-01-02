import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  PayoutIdentity,
  PayoutIdentityParticipant,
  PayoutIdentityStore,
  ResolvedPayoutIdentity,
} from "../types/payout-identity.js";
import { normalizePayoutTag } from "../utils/payout-identity.js";
import { resolveProjectPath } from "../utils/project-root.js";

const mutationQueues = new Map<string, Promise<void>>();
const emptyStore = (): PayoutIdentityStore => ({ version: 1, users: {} });

const getPayoutIdentityPath = (guildId: string): string => {
  if (!/^\d+$/.test(guildId)) throw new Error("Invalid guild ID.");
  return resolveProjectPath(
    "private",
    "payout-identities",
    `${guildId}.json`,
  );
};

const isIdentity = (value: unknown): value is PayoutIdentity => {
  if (typeof value !== "object" || value === null) return false;
  const identity = value as Partial<PayoutIdentity>;
  return (
    typeof identity.userId === "string" &&
    identity.userId.length > 0 &&
    typeof identity.currentTag === "string" &&
    normalizePayoutTag(identity.currentTag).length > 0 &&
    Array.isArray(identity.aliases) &&
    identity.aliases.every((tag) => typeof tag === "string") &&
    (identity.ignoredAliases === undefined ||
      (Array.isArray(identity.ignoredAliases) &&
        identity.ignoredAliases.every((tag) => typeof tag === "string")))
  );
};

/** Reads a guild's payout identity file, treating an absent file as empty. */
export const readPayoutIdentities = async (
  guildId: string,
): Promise<PayoutIdentityStore> => {
  try {
    const data: unknown = JSON.parse(
      await readFile(getPayoutIdentityPath(guildId), "utf8"),
    );
    if (
      typeof data !== "object" ||
      data === null ||
      (data as Partial<PayoutIdentityStore>).version !== 1 ||
      typeof (data as Partial<PayoutIdentityStore>).users !== "object" ||
      (data as Partial<PayoutIdentityStore>).users === null ||
      Object.entries((data as PayoutIdentityStore).users).some(
        ([userId, identity]) =>
          !isIdentity(identity) || identity.userId !== userId,
      )
    ) {
      throw new Error(
        "Payout identity mapping is invalid; ask an administrator to repair it.",
      );
    }
    return data as PayoutIdentityStore;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
    throw error;
  }
};

const writePayoutIdentities = async (
  guildId: string,
  store: PayoutIdentityStore,
): Promise<void> => {
  const path = getPayoutIdentityPath(guildId);
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(store, null, 2), "utf8");
  await rename(temporaryPath, path);
};

const normalizedIgnoredAliases = (identity: PayoutIdentity): ReadonlySet<string> =>
  new Set((identity.ignoredAliases ?? []).map(normalizePayoutTag).filter(Boolean));

const normalizedTags = (identity: PayoutIdentity): string[] => {
  const ignored = normalizedIgnoredAliases(identity);
  const currentTag = normalizePayoutTag(identity.currentTag);
  return [...new Set([identity.currentTag, ...identity.aliases].map(normalizePayoutTag))]
    .filter((tag) => Boolean(tag) && (tag === currentTag || !ignored.has(tag)));
};

const mergeIdentity = (
  store: PayoutIdentityStore,
  participant: PayoutIdentityParticipant,
  updateCurrent: boolean,
): void => {
  const userId = participant.userId.trim();
  const discordTag = participant.discordTag.trim();
  const normalizedTag = normalizePayoutTag(discordTag);
  if (!userId || !normalizedTag) return;
  const existing = store.users[userId];
  if (!existing) {
    store.users[userId] = {
      userId,
      currentTag: discordTag,
      aliases: [],
    };
    return;
  }
  const ignored = normalizedIgnoredAliases(existing);
  if (!updateCurrent && ignored.has(normalizedTag)) return;
  const aliases = new Set(existing.aliases.map(normalizePayoutTag).filter(Boolean));
  if (updateCurrent) {
    const previousTag = normalizePayoutTag(existing.currentTag);
    if (previousTag && previousTag !== normalizedTag) aliases.add(previousTag);
    existing.currentTag = discordTag;
    if (ignored.has(normalizedTag)) {
      const remainingIgnored = (existing.ignoredAliases ?? []).filter(
        (tag) => normalizePayoutTag(tag) !== normalizedTag,
      );
      if (remainingIgnored.length) existing.ignoredAliases = remainingIgnored;
      else delete existing.ignoredAliases;
    }
  }
  aliases.add(normalizedTag);
  aliases.delete(normalizePayoutTag(existing.currentTag));
  existing.aliases = [...aliases];
};

const mutatePayoutIdentities = async (
  guildId: string,
  participants: readonly PayoutIdentityParticipant[],
  updateCurrent: boolean,
): Promise<PayoutIdentityStore> => {
  const currentQueue = mutationQueues.get(guildId) ?? Promise.resolve();
  let store: PayoutIdentityStore = emptyStore();
  let changed = false;
  const operation = currentQueue.then(async () => {
    store = await readPayoutIdentities(guildId);
    const before = JSON.stringify(store);
    for (const participant of participants) {
      mergeIdentity(store, participant, updateCurrent);
    }
    changed = before !== JSON.stringify(store);
    if (changed) await writePayoutIdentities(guildId, store);
  });
  mutationQueues.set(guildId, operation.catch(() => undefined));
  await operation;
  return store;
};

/** Records current Discord identities, retaining renamed tags as historical aliases. */
export const updatePayoutIdentities = async (
  guildId: string,
  participants: readonly PayoutIdentityParticipant[],
): Promise<void> => {
  await mutatePayoutIdentities(guildId, participants, true);
};

/** Safely imports immutable legacy identities without replacing an established current tag. */
export const backfillPayoutIdentities = async (
  guildId: string,
  participants: readonly PayoutIdentityParticipant[],
): Promise<void> => {
  await mutatePayoutIdentities(guildId, participants, false);
};

/** Merges historical participants into a cloned store without persisting from a reader process. */
export const withBackfilledPayoutIdentities = (
  store: PayoutIdentityStore,
  participants: readonly PayoutIdentityParticipant[],
): PayoutIdentityStore => {
  const merged = structuredClone(store);
  for (const participant of participants) {
    mergeIdentity(merged, participant, false);
  }
  return merged;
};

const conflictingTags = (
  store: PayoutIdentityStore,
): ReadonlySet<string> => {
  const owners = new Map<string, Set<string>>();
  for (const identity of Object.values(store.users)) {
    for (const tag of normalizedTags(identity)) {
      const userIds = owners.get(tag) ?? new Set<string>();
      userIds.add(identity.userId);
      owners.set(tag, userIds);
    }
  }
  return new Set(
    [...owners]
      .filter(([, userIds]) => userIds.size > 1)
      .map(([tag]) => tag),
  );
};

/** Resolves one user while excluding tags also owned by another user ID. */
export const resolvePayoutIdentity = (
  store: PayoutIdentityStore,
  userId: string,
): ResolvedPayoutIdentity => {
  const identity = store.users[userId];
  if (!identity) {
    return { userId, currentTag: null, tags: [], available: false };
  }
  const conflicts = conflictingTags(store);
  const tags = normalizedTags(identity);
  const hasConflict = tags.some((tag) => conflicts.has(tag));
  return {
    userId,
    currentTag: hasConflict ? null : identity.currentTag,
    tags: hasConflict ? [] : tags,
    available: !hasConflict && tags.length > 0,
  };
};

/** Reads and resolves the authenticated user's safe payout-sheet tags. */
export const getPayoutIdentity = async (
  guildId: string,
  userId: string,
): Promise<ResolvedPayoutIdentity> =>
  resolvePayoutIdentity(await readPayoutIdentities(guildId), userId);

/** Resolves one user after a read-only backfill from verified saved participants. */
export const getBackfilledPayoutIdentity = async (
  guildId: string,
  userId: string,
  participants: readonly PayoutIdentityParticipant[],
): Promise<ResolvedPayoutIdentity> =>
  resolvePayoutIdentity(
    withBackfilledPayoutIdentities(
      await readPayoutIdentities(guildId),
      participants,
    ),
    userId,
  );
