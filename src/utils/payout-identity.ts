import type { ExportHistory } from "../types/signup-export.js";
import type { PayoutIdentityParticipant } from "../types/payout-identity.js";

/** Normalizes a payout-sheet Discord tag for exact, case-insensitive matching. */
export const normalizePayoutTag = (tag: string): string =>
  tag.trim().replace(/^@/, "").toLocaleLowerCase();

/** Extracts immutable Discord ID/tag pairs retained in saved export rosters. */
export const getExportPayoutIdentityParticipants = (
  exports: ExportHistory,
): PayoutIdentityParticipant[] =>
  Object.values(exports).flatMap((entry) => {
    const snapshot = entry.sheetsSync;
    if (!snapshot) return [];
    return [
      ...(snapshot.members ?? []),
      ...(snapshot.pendingRosters ?? []).flatMap((roster) => roster.members ?? []),
      ...(snapshot.previousPendingRoster?.members ?? []),
      ...(snapshot.syncedMembers ?? []),
    ];
  });
