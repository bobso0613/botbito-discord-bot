import { ChannelType, type Client } from "discord.js";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { SignupSheet } from "../types/signup-sheet.js";
import type { BotOperationRequest } from "./types.js";

const getInteractionContext = jest.fn();
const getSignupSheet = jest.fn();
const sendExport = jest.fn();
const getSharePost = jest.fn();
const requireShareEditor = jest.fn();
const queuePayoutSheetOperation = jest.fn(
  async (work: () => Promise<unknown>) => work(),
);
const syncPayoutExport = jest.fn();
const settings = {
  payoutToPingId: "payout-contact",
  payoutSheetChannelIdByGuild: { "payout-guild": "forum-1" },
  payoutWorksheets: { "payout-guild": "Payouts" },
  cooldownInstanceTypesByGuild: {},
};

jest.unstable_mockModule("../config/discord-settings.js", () => ({
  DISCORD_SETTINGS: settings,
  PAYOUT_GUILD_IDS: ["payout-guild"],
}));
jest.unstable_mockModule("./operation.service.js", () => ({
  canActorManageGuild: (actor: BotOperationRequest["actor"]) => actor.owner,
  getInteractionContext,
}));
jest.unstable_mockModule("../services/signup-sheet.service.js", () => ({
  getSignupSheet,
}));
jest.unstable_mockModule("../services/signup-export-forum.service.js", () => ({
  sendExport,
}));
jest.unstable_mockModule("../commands/payout-thread.command.js", () => ({
  editRoster: jest.fn(),
  getSharePost,
  requireShareEditor,
}));
jest.unstable_mockModule("../commands/remove-export.command.js", () => ({
  removeExport: jest.fn(),
  notifyRemoval: jest.fn(),
}));
jest.unstable_mockModule("../services/signup-export.service.js", () => ({
  assertSignupExportEditable: jest.fn(),
}));
jest.unstable_mockModule("../services/payout-sheet-export.service.js", () => ({
  hideCompletedPayoutColumns: jest.fn(),
  queuePayoutSheetOperation,
  releasePayoutShares: jest.fn(),
  syncPayoutExport,
}));
jest.unstable_mockModule("../services/share-status.service.js", () => ({
  finalizeShareStatus: jest.fn(),
}));
jest.unstable_mockModule("../commands/payout.command.js", () => ({
  renderPayout: jest.fn(),
}));

const {
  executeExportActionOperation,
  executeSignupExportOperation,
} = await import("./payout-operations.service.js");

const sheet: SignupSheet = {
  guildId: "payout-guild",
  channelId: "signup-1",
  title: "Run",
  organizerId: "organizer",
  organizerName: "Organizer",
  organizerAvatarUrl: "",
  partySizes: [1],
  slots: [{
    number: 1,
    role: "Party 1",
    signupUserId: "player",
    signupDisplayName: "Player",
    charNote: null,
    isTbc: false,
  }],
  reserves: [],
  notes: null,
  thumbnailUrl: null,
  color: null,
  instanceType: null,
  timestamp: 1_800_000_000,
  scheduleTimezone: "GMT+8",
  serverTimezone: "GMT+8",
  messageId: null,
};
const exportOperation = (
  overrides: Partial<BotOperationRequest> = {},
): BotOperationRequest => ({
  operationId: "export-operation-1",
  type: "signup-export",
  guildId: "payout-guild",
  channelId: "signup-1",
  action: "export",
  actor: {
    userId: "organizer",
    username: "organizer",
    displayName: "Organizer",
    avatarUrl: null,
    owner: false,
    permissions: "0",
  },
  payload: { vendor: "Vendor" },
  ...overrides,
});
const makeClient = () => {
  const thread = { send: jest.fn() };
  const forum = { type: ChannelType.GuildForum };
  const guild = {
    channels: {
      fetch: jest.fn(async (id: string) => id === "forum-1" ? forum : null),
    },
  };
  const interaction = {
    guild,
    channel: thread,
    client: { user: { id: "bot" } },
  };
  getInteractionContext.mockResolvedValue({ interaction, channel: thread });
  return {
    client: {
      guilds: { fetch: jest.fn(async () => guild) },
    } as unknown as Client,
    thread,
  };
};

describe("payout export operations", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    queuePayoutSheetOperation.mockImplementation(
      async (work: () => Promise<unknown>) => work(),
    );
    getSignupSheet.mockResolvedValue(structuredClone(sheet));
    sendExport.mockResolvedValue("Export published.");
    requireShareEditor.mockResolvedValue(undefined);
    syncPayoutExport.mockResolvedValue("Sheets synchronized.");
    getSharePost.mockResolvedValue({
      thread: { send: jest.fn() },
      starter: { content: "Roster\n-# Export ID: existing", edit: jest.fn() },
      botId: "bot",
    });
  });

  it("publishes a signup export and returns its notice", async () => {
    const { client } = makeClient();

    await expect(executeSignupExportOperation(
      client,
      exportOperation(),
    )).resolves.toEqual({ notices: ["Export published."] });
    expect(sendExport).toHaveBeenCalledWith(
      "organizer",
      expect.any(Object),
      expect.objectContaining({ channelId: "signup-1" }),
      expect.objectContaining({ vendor: "Vendor" }),
    );
  });

  it("rejects signup export by someone other than the organizer", async () => {
    const { client } = makeClient();
    const operation = exportOperation();
    operation.actor = { ...operation.actor, userId: "not-organizer" };

    await expect(executeSignupExportOperation(client, operation)).rejects.toThrow(
      "Only the run organizer can export this signup sheet.",
    );
    expect(sendExport).not.toHaveBeenCalled();
  });

  it("marks an uncertain export publication for manual review", async () => {
    const { client } = makeClient();
    sendExport.mockRejectedValue(new Error("forum unavailable"));

    await expect(executeSignupExportOperation(
      client,
      exportOperation(),
    )).rejects.toMatchObject({
      name: "ManualReviewError",
      message: expect.stringContaining("forum unavailable"),
    });
  });

  it("resynchronizes an export and reports the result notice", async () => {
    const { client } = makeClient();

    await expect(executeExportActionOperation(client, exportOperation({
      type: "export-action",
      channelId: undefined,
      threadId: "thread-1",
      action: "resyncexport",
      payload: {},
    }))).resolves.toEqual({ notice: "Sheets synchronized." });
    expect(syncPayoutExport).toHaveBeenCalled();
  });

  it("rejects export thread actions from a user without editor access", async () => {
    const { client } = makeClient();
    requireShareEditor.mockRejectedValue(new Error("Editor access required."));

    await expect(executeExportActionOperation(client, exportOperation({
      type: "export-action",
      channelId: undefined,
      threadId: "thread-1",
      action: "resyncexport",
      payload: {},
    }))).rejects.toThrow("Editor access required.");
    expect(syncPayoutExport).not.toHaveBeenCalled();
  });
});
