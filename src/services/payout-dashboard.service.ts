import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import type { ExportHistory } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import { readPayoutSpreadsheet } from "./google-sheets.service.js";
import { readPendingPayoutShareAmount } from "../utils/payout-sheet-export.js";
import { parseInstanceTypes } from "../utils/cooldowns.js";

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
  return Object.entries(exports).flatMap(([id, entry]) => {
    const snapshot = entry.sheetsSync;
    if (snapshot?.status !== "synced") {
      return [];
    }
    const amount = readPendingPayoutShareAmount(
      spreadsheet,
      worksheet,
      snapshot.identifier,
      discordTag,
    );
    if (amount == null) return [];
    const channelId = entry.signupChannelId ?? null;
    const sheet = channelId ? sheets[channelId] : undefined;
    const instanceTypes =
      DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guildId] ?? [];
    let selectedInstanceTypes: string[] = [];
    if (sheet?.instanceType != null) {
      selectedInstanceTypes = Array.isArray(sheet.instanceType)
        ? sheet.instanceType
        : [sheet.instanceType];
    }
    const instanceEmojis = instanceTypes
      .filter(
        (type) =>
          selectedInstanceTypes.includes(type.name) ||
          parseInstanceTypes(snapshot.title, instanceTypes).includes(type),
      )
      .map((type) => type.emoji);
    return [
      {
        id,
        runTitle: snapshot.title,
        amount,
        channelId,
        threadId: entry.threadId,
        vendor: snapshot.vendor,
        instanceEmojis,
        timestamp: sheet?.timestamp == null ? null : sheet.timestamp * 1_000,
      },
    ];
  });
};
