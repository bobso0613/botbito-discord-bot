/** Durable progress state of a tip's Sheets transfer and ledger persistence. */
export type TipStatus = "pending" | "confirmed" | "rejected" | "uncertain";

/** Claimable balances read after a confirmed transfer; null indicates a failed lookup. */
export interface TipBalances {
  fromUser: number | null;
  toUser: number | null;
}

/** Discord and guild identity snapshot retained when a member gives or receives a tip. */
export interface TipUser {
  /** Stable Discord user ID, used for ledger filtering. */
  id: string;
  /** Full Discord tag used to locate the payout worksheet row. */
  discordTag: string;
  /** Discord username at the time of the transfer. */
  username: string;
  /** Discord global display name, or null when none is set. */
  globalName: string | null;
  /** Guild member display name at the time of the transfer. */
  displayName: string;
}

/** Per-guild audit record for one tip attempt, including unconfirmed and rejected writes. */
export interface TipRecord {
  /** Originating interaction ID, preventing duplicate processing. */
  id: string;
  /** Guild whose configured worksheet and private ledger own the transfer. */
  guildId: string;
  /** Sender identity captured before the Sheets write. */
  fromUser: TipUser;
  /** Recipient identity captured before the Sheets write. */
  toUser: TipUser;
  /** Positive whole zeny amount, stored without display formatting. */
  amount: number;
  /** Discord relative timestamp recorded at pending intent; legacy UTC ISO dates remain supported. */
  tipDate: string;
  /** Confirmed entries alone are displayed in tip history. */
  status: TipStatus;
}
