import type { TipRecord, TipUser } from "../types/tip.js";
import { getTipDateMilliseconds } from "../utils/tip.js";
import { readTipLedger, selectTips } from "./tip.service.js";

export interface DashboardTipUser {
  id: string;
  displayName: string;
  discordTag: string;
}

export interface DashboardTip {
  id: string;
  from: DashboardTipUser;
  to: DashboardTipUser;
  /** Signed from the authenticated user's perspective: negative when sent, positive when received. */
  amount: number;
  timestamp: number;
}

export interface DashboardTipsResponse {
  tips: DashboardTip[];
}

const toDashboardTipUser = (user: TipUser): DashboardTipUser => ({
  id: user.id,
  displayName: user.displayName,
  discordTag: user.discordTag,
});

const toDashboardTip = (record: TipRecord, userId: string): DashboardTip => ({
  id: record.id,
  from: toDashboardTipUser(record.fromUser),
  to: toDashboardTipUser(record.toUser),
  amount:
    Math.trunc(record.amount) * (record.fromUser.id === userId ? -1 : 1),
  timestamp: getTipDateMilliseconds(record.tipDate),
});

/**
 * Reads the authenticated member's default `/tip show` history for the web dashboard.
 */
export const getDashboardTips = async (
  guildId: string,
  userId: string,
): Promise<DashboardTipsResponse> => ({
  tips: selectTips(await readTipLedger(guildId), userId).map((record) =>
    toDashboardTip(record, userId),
  ),
});
