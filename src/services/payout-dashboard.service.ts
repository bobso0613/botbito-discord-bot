import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import type { ExportHistory } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import { readPayoutSpreadsheet } from "./google-sheets.service.js";
import { readPendingPayoutShareAmount } from "../utils/payout-sheet-export.js";
import { parseInstanceTypes } from "../utils/cooldowns.js";
import { getExportRunKey } from "../utils/signup-export.js";
import { logger } from "../utils/logger.js";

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

const isMatchingSignupSheet = (
  sheet: SignupSheet,
  exportId: string,
): boolean => {
  if (exportId === getExportRunKey(sheet)) return true;
  const selectedTypes = Array.isArray(sheet.instanceType)
    ? sheet.instanceType
    : [sheet.instanceType];
  return selectedTypes.some(
    (type) => type != null && exportId === getExportRunKey(sheet, type),
  );
};

/** Reads pending shares from the exact spreadsheet columns linked by export ID. */
export const getPayoutDashboardPendingShares = async (
  guildId: string,
  discordTag: string,
  exports: ExportHistory,
  sheets: Record<string, SignupSheet>,
): Promise<DashboardPendingShare[]> => {
  const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
  if (!worksheet) return [];
  const spreadsheet = await readPayoutSpreadsheet(worksheet);
  const instanceTypes =
    DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guildId] ?? [];
  return Object.entries(exports).flatMap(([id, entry]) => {
    const snapshot = entry.sheetsSync;
    if (
      snapshot?.status !== "synced" ||
      entry.removal ||
      entry.shareFinalization
    ) {
      return [];
    }
    try {
      const amount = readPendingPayoutShareAmount(
        spreadsheet,
        worksheet,
        snapshot.identifier,
        discordTag,
      );
      if (amount == null) return [];
      const channelId = entry.signupChannelId ?? null;
      const storedSheet = channelId ? sheets[channelId] : undefined;
      const matchingSheet =
        storedSheet && isMatchingSignupSheet(storedSheet, id)
          ? storedSheet
          : undefined;
      const titleInstanceTypes = parseInstanceTypes(
        snapshot.title,
        instanceTypes,
      );
      const selectedInstanceTypes =
        matchingSheet?.instanceType == null
          ? []
          : Array.isArray(matchingSheet.instanceType)
            ? matchingSheet.instanceType
            : [matchingSheet.instanceType];
      const resolvedInstanceTypes = new Set(titleInstanceTypes);
      for (const type of instanceTypes) {
        if (selectedInstanceTypes.includes(type.name)) {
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
      logger.warn(
        `Could not read pending dashboard share for export ${id}:`,
        error,
      );
      return [];
    }
  });
};
