export interface BotOperationActor {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  owner: boolean;
  permissions: string;
}

export interface BotOperationRequest {
  operationId: string;
  type:
    | "signup-action"
    | "signup-export"
    | "export-action"
    | "payout-release"
    | "guild-settings";
  guildId: string;
  actor: BotOperationActor;
  action?: string;
  channelId?: string;
  threadId?: string;
  expectedUpdatedAt?: string;
  payload?: Record<string, unknown>;
}

export interface BotOperationRecord {
  operationId: string;
  status: "succeeded" | "failed" | "manual-review";
  result: unknown;
  audit: {
    actor: BotOperationActor;
    guildId: string;
    type: BotOperationRequest["type"];
    action?: string;
    completedAt: string;
  };
}

export class ManualReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManualReviewError";
  }
}

export class OperationConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationConflictError";
  }
}

export class OperationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationValidationError";
  }
}
