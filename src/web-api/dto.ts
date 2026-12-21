import type { GuildSettings } from "../types/discord-settings.js";
import type {
  SignupExportHistoryEntry,
  ExportHistory,
} from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import { createHash } from "node:crypto";

export interface WebGuildDto {
  id: string;
  name: string;
  iconUrl: string | null;
  owner: boolean;
  canManage: boolean;
}

export const canManageGuild = (owner: boolean, permissions: string): boolean => {
  try {
    const bits = BigInt(permissions);
    return owner || (bits & 0x8n) !== 0n || (bits & 0x20n) !== 0n;
  } catch {
    return owner;
  }
};

export const toGuildSettingsDto = (settings: GuildSettings) => ({
  payoutSheetChannelId: settings.payoutSheetChannelId ?? null,
  guildScheduleSource: settings.guildScheduleSource,
  cooldownInstanceTypes: settings.cooldownInstanceTypes,
  multiplierInstanceTypes: settings.multiplierInstanceTypes,
  guildIcons: settings.guildIcons,
});

export const toSignupSheetDto = (sheet: SignupSheet) => ({
  guildId: sheet.guildId,
  channelId: sheet.channelId,
  title: sheet.title,
  organizer: {
    id: sheet.organizerId ?? null,
    name: sheet.organizerName,
    avatarUrl: sheet.organizerAvatarUrl,
  },
  partySizes: sheet.partySizes,
  slots: sheet.slots.map((slot) => ({
    number: slot.number,
    role: slot.role,
    signupUserId: slot.signupUserId,
    signupDisplayName: slot.signupDisplayName,
    charNote: slot.charNote,
    isTbc: slot.isTbc ?? false,
  })),
  reserves: sheet.reserves.map((reserve) => ({ ...reserve })),
  notes: sheet.notes,
  thumbnailUrl: sheet.thumbnailUrl,
  color: sheet.color,
  instanceType: sheet.instanceType,
  timestamp: sheet.timestamp,
  scheduleTimezone: sheet.scheduleTimezone,
  serverTimezone: sheet.serverTimezone,
  messageId: sheet.messageId ?? null,
  updatedAt: createHash("sha256")
    .update(JSON.stringify(sheet))
    .digest("hex"),
});

const toExportDto = (
  runKey: string,
  entry: SignupExportHistoryEntry,
) => ({
  runKey,
  threadId: entry.threadId,
  signupChannelId: entry.signupChannelId ?? null,
  organizer: {
    id: entry.organizerId ?? null,
    name: entry.organizerName ?? null,
    avatarUrl: entry.organizerAvatarUrl ?? null,
  },
  syncStatus: entry.sheetsSync?.status ?? null,
  removalStatus: entry.removal?.sheets ?? null,
  finalizationStatus: entry.shareFinalization
    ? {
        status: entry.shareFinalization.status,
        sheets: entry.shareFinalization.sheets,
        completed: entry.shareFinalization.completed ?? false,
      }
    : null,
});

export const toExportMetadataDto = (history: ExportHistory) =>
  Object.entries(history).map(([runKey, entry]) => toExportDto(runKey, entry));

