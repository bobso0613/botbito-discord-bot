/** One immutable Discord user mapped to payout-sheet identities. */
export interface PayoutIdentity {
  userId: string;
  currentTag: string;
  aliases: string[];
  /** Historical tags deliberately excluded by an administrator. */
  ignoredAliases?: string[];
}

/** Durable, guild-scoped payout identity mappings. */
export interface PayoutIdentityStore {
  version: 1;
  users: Record<string, PayoutIdentity>;
}

/** Identity suitable for creating or updating a payout mapping. */
export interface PayoutIdentityParticipant {
  userId: string;
  discordTag: string;
}

/** Verified tags that may safely identify one authenticated Discord user. */
export interface ResolvedPayoutIdentity {
  userId: string;
  currentTag: string | null;
  tags: string[];
  available: boolean;
}
