import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import type { ExportHistory } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import { readPayoutSpreadsheet } from "./google-sheets.service.js";
import { readPendingPayoutShareAmount } from "../utils/payout-sheet-export.js";
import { parseInstanceTypes } from "../utils/cooldowns.js";
import { getExportRunKey } from "../utils/signup-export.js";
import {
  getExportPayoutIdentityParticipants,
  normalizePayoutTag,
} from "../utils/payout-identity.js";
import type { TipRecord } from "../types/tip.js";
import { getBackfilledPayoutIdentity } from "./payout-identity.service.js";
import { readTipLedger } from "./tip.service.js";
import { getPayoutDetails } from "./payout.service.js";
import { getPayoutStats, getPayoutStatsPair } from "./stats.service.js";
import type { PayoutDetails } from "../types/payout.js";
import type { PayoutStats } from "../types/stats.js";
import type { PayoutIdentityParticipant } from "../types/payout-identity.js";
import { logger } from "../utils/logger.js";
import { getGuildSignupExports } from "./signup-export.service.js";

export interface DashboardPendingShare {
  id: string;
  runTitle: string;
  amount: number;
  channelId: string | null;
  threadId: string | null;
  timestamp: number | null;
  vendor: string;
  instanceEmojis: string[];
}

export interface DashboardPendingSharesResult {
  pendingShares: DashboardPendingShare[];
  personalAvailable: boolean;
}

/** Indicates that an authenticated user has no safe payout mapping yet. */
export class PayoutIdentityUnavailableError extends Error {
  constructor() {
    super("Payout identity is unavailable; ask an administrator to map it.");
    this.name = "PayoutIdentityUnavailableError";
  }
}

const tipIdentityParticipants = (
  records: readonly TipRecord[],
): PayoutIdentityParticipant[] =>
  records.flatMap((record) => [
    {
      userId: record.fromUser.id,
      discordTag: record.fromUser.discordTag,
    },
    {
      userId: record.toUser.id,
      discordTag: record.toUser.discordTag,
    },
  ]);

const resolveDashboardPayoutIdentity = async (
  guildId: string,
  userId: string,
  exports: ExportHistory,
): Promise<{ tags: string[] }> => {
  const records = await readTipLedger(guildId);
  const identity = await getBackfilledPayoutIdentity(guildId, userId, [
    ...getExportPayoutIdentityParticipants(exports),
    ...tipIdentityParticipants(records),
  ]);
  if (!identity.available)
    throw new PayoutIdentityUnavailableError();
  return { tags: [...new Set(identity.tags.map(normalizePayoutTag))] };
};

/** Reads all verified payout rows for one authenticated member in one snapshot. */
export const getPayoutDashboardDetails = async (
  guildId: string,
  userId: string,
): Promise<PayoutDetails> => {
  const exports = await getGuildSignupExports(guildId);
  const { tags } = await resolveDashboardPayoutIdentity(
    guildId,
    userId,
    exports,
  );
  return getPayoutDetails({ guildId, discordTags: tags });
};

/** Reads personal and guild statistics from one immutable payout sheet. */
export const getPayoutDashboardStats = async (
  guildId: string,
  userId: string,
): Promise<{ personal: PayoutStats | null; guild: PayoutStats }> => {
  const configuredWorksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
  if (!configuredWorksheet)
    throw new Error("Payout worksheet is not configured.");
  const exports = await getGuildSignupExports(guildId);
  const options = {
    worksheet: configuredWorksheet,
    amount: "overall" as const,
    instanceTypes:
      DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guildId],
  };
  let tags: string[];
  try {
    ({ tags } = await resolveDashboardPayoutIdentity(
      guildId,
      userId,
      exports,
    ));
  } catch (error) {
    if (!(error instanceof PayoutIdentityUnavailableError)) throw error;
    return { personal: null, guild: await getPayoutStats(options) };
  }
  return getPayoutStatsPair({ ...options, discordTags: tags });
};

const getMatchingSignupSheetInstanceTypes = (
  sheet: SignupSheet,
  exportId: string,
): string[] | null => {
  const selectedTypes = Array.isArray(sheet.instanceType)
    ? sheet.instanceType
    : [sheet.instanceType];
  if (exportId === getExportRunKey(sheet)) {
    return selectedTypes.filter((type): type is string => type != null);
  }
  const matchingType = selectedTypes.find(
    (type) => type != null && exportId === getExportRunKey(sheet, type),
  );
  return matchingType == null ? null : [matchingType];
};

/** Reads pending shares from the exact spreadsheet columns linked by export ID. */
export const getPayoutDashboardPendingShares = async (
  guildId: string,
  userId: string,
  exports: ExportHistory,
  sheets: Record<string, SignupSheet>,
): Promise<DashboardPendingSharesResult> => {
  const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
  if (!worksheet) return { pendingShares: [], personalAvailable: true };
  let tags: string[];
  try {
    ({ tags } = await resolveDashboardPayoutIdentity(
      guildId,
      userId,
      exports,
    ));
  } catch (error) {
    if (!(error instanceof PayoutIdentityUnavailableError)) throw error;
    return { pendingShares: [], personalAvailable: false };
  }
  const spreadsheet = await readPayoutSpreadsheet(worksheet);
  const instanceTypes =
    DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guildId] ?? [];
  const pendingShares = Object.entries(exports).flatMap(([id, entry]) => {
    const snapshot = entry.sheetsSync;
    if (
      snapshot?.status !== "synced" ||
      entry.removal ||
      entry.shareFinalization
    ) {
      return [];
    }
    const participantIds =
      entry.participantUserIds ?? entry.sheetsSync?.userIds ?? [];
    if (!participantIds.includes(userId)) return [];
    try {
      let amount: number | null = null;
      for (const discordTag of tags) {
        amount = readPendingPayoutShareAmount(
          spreadsheet,
          worksheet,
          snapshot.identifier,
          discordTag,
        );
        if (amount != null) break;
      }
      if (amount == null) return [];
      const channelId = entry.signupChannelId ?? null;
      const storedSheet = channelId ? sheets[channelId] : undefined;
      const selectedInstanceTypes = storedSheet
        ? getMatchingSignupSheetInstanceTypes(storedSheet, id)
        : null;
      const matchingSheet =
        storedSheet && selectedInstanceTypes ? storedSheet : undefined;
      const titleInstanceTypes = parseInstanceTypes(
        snapshot.title,
        instanceTypes,
      );
      const resolvedInstanceTypes = new Set(titleInstanceTypes);
      for (const type of instanceTypes) {
        if (selectedInstanceTypes?.includes(type.name)) {
          resolvedInstanceTypes.add(type);
        }
      }
      return [
        {
          id,
          runTitle: snapshot.title,
          amount,
          channelId,
          threadId: entry.threadId,
          vendor: snapshot.vendor,
          instanceEmojis: instanceTypes
            .filter((type) => resolvedInstanceTypes.has(type))
            .map((type) => type.emoji),
          timestamp:
            matchingSheet?.timestamp == null
              ? null
              : matchingSheet.timestamp * 1_000,
        },
      ];
    } catch (error) {
      logger.warn(`Could not read pending payout share for export ${id}:`, error);
      return [];
    }
  });
  return { pendingShares, personalAvailable: true };
};
