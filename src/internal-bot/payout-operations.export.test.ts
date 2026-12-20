import { ChannelType, type Client } from "discord.js";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { SignupSheet } from "../types/signup-sheet.js";
import type { BotOperationRequest } from "./types.js";

const getInteractionContext =
  jest.fn<typeof import("./operation.service.js").getInteractionContext>();
const getSignupSheet =
  jest.fn<
    typeof import("../services/signup-sheet.service.js").getSignupSheet
  >();
const sendExport =
  jest.fn<
    typeof import("../services/signup-export-forum.service.js").sendExport
  >();
const getSharePost =
  jest.fn<typeof import("../commands/payout-thread.command.js").getSharePost>();
const requireShareEditor =
  jest.fn<
    typeof import("../commands/payout-thread.command.js").requireShareEditor
  >();
const editRoster =
  jest.fn<typeof import("../commands/payout-thread.command.js").editRoster>();
const removeExport =
  jest.fn<typeof import("../commands/remove-export.command.js").removeExport>();
const notifyRemoval =
  jest.fn<
    typeof import("../commands/remove-export.command.js").notifyRemoval
  >();
const assertSignupExportEditable =
  jest.fn<
    typeof import("../services/signup-export.service.js").assertSignupExportEditable
  >();
const queuePayoutSheetOperation = jest.fn(
  async (work: () => Promise<unknown>) => work(),
);
const syncPayoutExport =
  jest.fn<
    typeof import("../services/payout-sheet-export.service.js").syncPayoutExport
  >();
const finalizeShareStatus =
  jest.fn<
    typeof import("../services/share-status.service.js").finalizeShareStatus
  >();
const releasePayoutShares =
  jest.fn<
    typeof import("../services/payout-sheet-export.service.js").releasePayoutShares
  >();
const renderPayout =
  jest.fn<typeof import("../commands/payout.command.js").renderPayout>();
const hideCompletedPayoutColumns =
  jest.fn<
    typeof import("../services/payout-sheet-export.service.js").hideCompletedPayoutColumns
  >();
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
  editRoster,
  getSharePost,
  requireShareEditor,
}));
jest.unstable_mockModule("../commands/remove-export.command.js", () => ({
  removeExport,
  notifyRemoval,
}));
jest.unstable_mockModule("../services/signup-export.service.js", () => ({
  assertSignupExportEditable,
}));
jest.unstable_mockModule("../services/payout-sheet-export.service.js", () => ({
  hideCompletedPayoutColumns,
  queuePayoutSheetOperation,
  releasePayoutShares,
  syncPayoutExport,
}));
jest.unstable_mockModule("../services/share-status.service.js", () => ({
  finalizeShareStatus,
}));
jest.unstable_mockModule("../commands/payout.command.js", () => ({
  renderPayout,
}));

const {
  executeExportActionOperation,
  executePayoutReleaseOperation,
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
  slots: [
    {
      number: 1,
      role: "Party 1",
      signupUserId: "player",
      signupDisplayName: "Player",
      charNote: null,
      isTbc: false,
    },
  ],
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
      fetch: jest.fn(async (id: string) => (id === "forum-1" ? forum : null)),
    },
  };
  const interaction = {
    guild,
    channel: thread,
    client: { user: { id: "bot" } },
  };
  getInteractionContext.mockResolvedValue({
    interaction: interaction as never,
    channel: thread as never,
  });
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
    } as never);
    assertSignupExportEditable.mockResolvedValue(undefined);
    editRoster.mockResolvedValue({
      contents: ["updated roster"],
      userIds: ["player"],
      count: 1,
    });
    removeExport.mockResolvedValue({
      threadName: "Run",
      historySaveFailed: false,
    });
    releasePayoutShares.mockResolvedValue({
      released: 250,
      details: {
        pending: 0,
        shareReady: 250,
        distributed: 0,
        currency: "z",
      },
    });
    renderPayout.mockResolvedValue(undefined);
    hideCompletedPayoutColumns.mockResolvedValue(undefined);
  });

  it("publishes a signup export and returns its notice", async () => {
    const { client } = makeClient();

    await expect(
      executeSignupExportOperation(client, exportOperation()),
    ).resolves.toEqual({ notices: ["Export published."] });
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

    await expect(
      executeSignupExportOperation(client, operation),
    ).rejects.toThrow("Only the run organizer can export this signup sheet.");
    expect(sendExport).not.toHaveBeenCalled();
  });

  it("marks an uncertain export publication for manual review", async () => {
    const { client } = makeClient();
    sendExport.mockRejectedValue(new Error("forum unavailable"));

    await expect(
      executeSignupExportOperation(client, exportOperation()),
    ).rejects.toMatchObject({
      name: "ManualReviewError",
      message: expect.stringContaining("forum unavailable"),
    });
  });

  it("resynchronizes an export and reports the result notice", async () => {
    const { client } = makeClient();

    await expect(
      executeExportActionOperation(
        client,
        exportOperation({
          type: "export-action",
          channelId: undefined,
          threadId: "thread-1",
          action: "resyncexport",
          payload: {},
        }),
      ),
    ).resolves.toEqual({ notice: "Sheets synchronized." });
    expect(syncPayoutExport).toHaveBeenCalled();
  });

  it("changes a share vendor and synchronizes the edited starter", async () => {
    const { client } = makeClient();
    const share = {
      thread: { send: jest.fn() },
      starter: {
        content: "Instance Types: Run\nVendor: Old\n-# Export ID: existing",
        edit: jest.fn(),
      },
      botId: "bot",
    };
    getSharePost.mockResolvedValue(share as never);

    await expect(
      executeExportActionOperation(
        client,
        exportOperation({
          type: "export-action",
          channelId: undefined,
          threadId: "thread-1",
          action: "changesharevendor",
          payload: { vendor: "New\nVendor" },
        }),
      ),
    ).resolves.toEqual({ vendor: "New\nVendor" });
    expect(share.starter.edit).toHaveBeenCalled();
    expect(syncPayoutExport).toHaveBeenCalledWith(
      expect.any(Object),
      "thread-1",
      expect.objectContaining({ vendor: "New\nVendor" }),
    );
  });

  it("updates participants, finalizes, and removes an export", async () => {
    const { client } = makeClient();

    await executeExportActionOperation(
      client,
      exportOperation({
        type: "export-action",
        channelId: undefined,
        threadId: "thread-1",
        action: "changeshareparticipants",
        payload: { roster: "<@player>" },
      }),
    );
    expect(editRoster).toHaveBeenCalled();

    await executeExportActionOperation(
      client,
      exportOperation({
        type: "export-action",
        channelId: undefined,
        threadId: "thread-1",
        action: "finalize",
        payload: { status: "ready" },
      }),
    );
    expect(finalizeShareStatus).toHaveBeenCalledWith(
      expect.any(Object),
      "ready",
    );

    await expect(
      executeExportActionOperation(
        client,
        exportOperation({
          type: "export-action",
          channelId: undefined,
          threadId: "thread-1",
          action: "removeexport",
          payload: { confirmed: true },
        }),
      ),
    ).resolves.toMatchObject({ removed: true, threadName: "Run" });
    expect(notifyRemoval).toHaveBeenCalled();
  });

  it("rejects invalid finalize and unsupported thread actions", async () => {
    const { client } = makeClient();
    await expect(
      executeExportActionOperation(
        client,
        exportOperation({
          type: "export-action",
          channelId: undefined,
          threadId: "thread-1",
          action: "finalize",
          payload: { status: "unknown" },
        }),
      ),
    ).rejects.toThrow("status must be ready");
    await expect(
      executeExportActionOperation(
        client,
        exportOperation({
          type: "export-action",
          channelId: undefined,
          threadId: "thread-1",
          action: "unknown",
        }),
      ),
    ).rejects.toThrow("Unsupported payout thread action");
  });

  it("releases payout shares and records the Discord result", async () => {
    const { client } = makeClient();
    const user = { id: "member-1", tag: "member#0001" };
    Object.assign(client, { users: { fetch: jest.fn(async () => user) } });

    await expect(
      executePayoutReleaseOperation(
        client,
        exportOperation({
          type: "payout-release",
          channelId: "thread-1",
          action: undefined,
          actor: {
            userId: "payout-contact",
            username: "payout-contact",
            displayName: "Payout Contact",
            avatarUrl: null,
            owner: false,
            permissions: "0",
          },
          payload: { userId: "member-1", amount: 250 },
        }),
      ),
    ).resolves.toEqual({ released: 250, userId: "member-1" });
    expect(renderPayout).toHaveBeenCalled();
    expect(hideCompletedPayoutColumns).toHaveBeenCalledWith(
      client,
      "payout-guild",
    );
  });

  it("rejects export thread actions from a user without editor access", async () => {
    const { client } = makeClient();
    requireShareEditor.mockRejectedValue(new Error("Editor access required."));

    await expect(
      executeExportActionOperation(
        client,
        exportOperation({
          type: "export-action",
          channelId: undefined,
          threadId: "thread-1",
          action: "resyncexport",
          payload: {},
        }),
      ),
    ).rejects.toThrow("Editor access required.");
    expect(syncPayoutExport).not.toHaveBeenCalled();
  });
});
