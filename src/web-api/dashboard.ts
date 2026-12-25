import type { GuildSettings } from "../types/discord-settings.js";
import type {
  PayoutAmount,
  PayoutDetails,
  PayoutSummary,
} from "../types/payout.js";
import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import type { ExportHistory } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import type { PayoutStats } from "../types/stats.js";
import { getSignupSheetRevision } from "../utils/signup-sheet-revision.js";
import type { DashboardGuildMembership, DashboardUser } from "./types.js";

const payoutIdentity = (value: string): string =>
  value.replace(/^@/, "").split("#", 1)[0]!.toLowerCase();
const truncateAmount = (amount: number): number => Math.trunc(amount);

/** Normalizes a direct payout-details response to whole zeny. */
export const toPayoutDetailsDto = (details: PayoutDetails): PayoutDetails => ({
  ...details,
  pending: truncateAmount(details.pending),
  shareReady: truncateAmount(details.shareReady),
  distributed: truncateAmount(details.distributed),
});

/** Normalizes a direct payout-summary response to whole zeny. */
export const toPayoutSummaryDto = (summary: PayoutSummary): PayoutSummary => ({
  ...summary,
  payouts: summary.payouts.map((payout) => ({
    ...payout,
    amount: truncateAmount(payout.amount),
  })),
  total: truncateAmount(summary.total),
});

/** Creates an empty payout summary for a disabled guild. */
export const emptyPayoutSummary = (amount: PayoutAmount): PayoutSummary => ({
  amount,
  payouts: [],
  total: 0,
  currency: "z",
});

/** Maps authenticated guild membership to the dashboard summary card. */
export const toDashboardSummary = (
  guildId: string,
  membership: DashboardGuildMembership,
  payoutEnabled: boolean,
  signupEnabled: boolean,
) => {
  let permissionBits = 0n;
  try {
    permissionBits = BigInt(membership.permissions);
  } catch {
    // Owner access remains the safe fallback for unknown permissions.
  }
  return {
    guild: {
      id: membership.id,
      name: membership.name,
      iconUrl: membership.iconUrl,
      isPayoutEnabled: payoutEnabled,
      isSignupEnabled: signupEnabled,
      permissions: {
        administrator: membership.owner || (permissionBits & 0x8n) !== 0n,
        manageGuild: membership.owner || (permissionBits & 0x20n) !== 0n,
      },
    },
  };
};

/** Combines the three payout buckets into one dashboard payout card. */
export const toDashboardPayouts = (
  user: DashboardUser,
  pending: PayoutSummary,
  shareReady: PayoutSummary,
  distributed: PayoutSummary,
  personalDetails?: PayoutDetails,
) => {
  const memberByTag = new Map(
    [...pending.payouts, ...shareReady.payouts, ...distributed.payouts].map(
      (member) => [
        member.discordTag,
        {
          displayName: member.displayName,
          discordTag: member.discordTag,
          pending: 0,
          shareReady: 0,
          distributed: 0,
        },
      ],
    ),
  );
  for (const [amount, summary] of [
    ["pending", pending],
    ["shareReady", shareReady],
    ["distributed", distributed],
  ] as const) {
    for (const payout of summary.payouts) {
      memberByTag.get(payout.discordTag)![amount] = truncateAmount(payout.amount);
    }
  }
  const members = [...memberByTag.values()].sort((left, right) =>
    left.displayName.localeCompare(right.displayName),
  );
  const userTag = payoutIdentity(user.tag ?? user.username);
  const summaryPersonal =
    members.find(
      (member) => payoutIdentity(member.discordTag) === userTag,
    ) ?? null;
  const detailsHaveBalance =
    personalDetails !== undefined &&
    (personalDetails.pending !== 0 ||
      personalDetails.shareReady !== 0 ||
      personalDetails.distributed !== 0);
  const personal =
    detailsHaveBalance || (personalDetails !== undefined && summaryPersonal === null)
      ? {
          displayName: user.globalName ?? user.username,
          discordTag: user.tag ?? user.username,
          pending: truncateAmount(personalDetails.pending),
          shareReady: truncateAmount(personalDetails.shareReady),
          distributed: truncateAmount(personalDetails.distributed),
        }
      : summaryPersonal;
  return {
    payout: {
      currency: "z" as const,
      claimableEmojiUrl: process.env.PEPEMONEYRAIN_EMOJI_ID
        ? `https://cdn.discordapp.com/emojis/${process.env.PEPEMONEYRAIN_EMOJI_ID}.gif`
        : null,
      claimContact:
        DISCORD_SETTINGS.payoutToPingId
          ? {
              id: DISCORD_SETTINGS.payoutToPingId,
              tag: DISCORD_SETTINGS.payoutToPingTag,
            }
          : null,
      personal,
      members,
      totalPending: truncateAmount(pending.total),
      totalShareReady: truncateAmount(shareReady.total),
      totalDistributed: truncateAmount(distributed.total),
    },
  };
};

/** Maps authorized signup sheets to dashboard signup cards. */
export const toDashboardSignups = (sheets: Record<string, SignupSheet>) => ({
  signups: Object.values(sheets).map((sheet) => ({
    channelId: sheet.channelId,
    title: sheet.title,
    organizerName: sheet.organizerName,
    timestamp: sheet.timestamp,
    partySizes: sheet.partySizes,
    slots: sheet.slots.map((slot) => ({
      number: slot.number,
      role: slot.role,
      // Expose slot ownership so members can identify their own signups; reserve IDs remain private.
      signupUserId: slot.signupUserId,
      signupDisplayName: slot.signupDisplayName,
      charNote: slot.charNote,
      isTbc: slot.isTbc ?? false,
    })),
    reserves: sheet.reserves.map((reserve) => ({
      displayName: reserve.displayName,
      charNote: reserve.charNote,
      isTbc: reserve.isTbc ?? false,
    })),
    notes: sheet.notes,
    updatedAt: getSignupSheetRevision(sheet),
  })),
});

const getExportStatus = (entry: ExportHistory[string]): string => {
  if (entry.removal) return `removal:${entry.removal.sheets}`;
  if (entry.sheetsSync?.status) return entry.sheetsSync.status;
  return entry.threadId ? "synced" : "pending";
};

/** Maps authorized export history to dashboard history cards. */
export const toDashboardExports = (exports: ExportHistory) => ({
  exports: Object.entries(exports).map(([id, entry]) => ({
    id,
    threadId: entry.threadId,
    organizerName: entry.organizerName ?? null,
    signupChannelId: entry.signupChannelId ?? null,
    participantCount:
      entry.participantUserIds?.length ?? entry.sheetsSync?.userIds.length ?? 0,
    status: getExportStatus(entry),
    finalizationStatus: entry.shareFinalization?.status ?? null,
  })),
});

/** Maps payout statistics to dashboard statistic cards. */
export const toDashboardStats = (
  stats: { personal: PayoutStats; guild: PayoutStats } | null,
) => ({
  stats: {
    personal: (stats?.personal.categories ?? []).map((category) => ({
      ...category,
      amount: truncateAmount(category.amount),
    })),
    guild: (stats?.guild.categories ?? []).map((category) => ({
      ...category,
      amount: truncateAmount(category.amount),
    })),
  },
});

/** Maps guild configuration to the dashboard settings card. */
export const toDashboardSettings = (settings: GuildSettings) => ({
  settings: {
    payoutChannelId: settings.payoutSheetChannelId ?? null,
    cooldownInstanceTypes: settings.cooldownInstanceTypes.map((instance) => ({
      name: instance.name,
    })),
    multiplierInstanceTypes: settings.multiplierInstanceTypes,
    scheduleChannelIds: settings.guildScheduleSource.scheduleTextChannelIds,
  },
});
