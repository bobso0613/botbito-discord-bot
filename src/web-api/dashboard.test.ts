import { describe, expect, it } from "@jest/globals";
import type { ExportHistory } from "../types/signup-export.js";
import { toDashboardExports, toDashboardSummary } from "./dashboard.js";

describe("dashboard mappers", () => {
  it.each([
    ["not-a-number", true, false, true, true],
    ["not-a-number", false, false, false, false],
    ["8", false, false, true, false],
    ["32", false, false, false, true],
  ])(
    "maps summary permissions %p (owner: %p)",
    (permissions, owner, payoutEnabled, administrator, manageGuild) => {
      expect(
        toDashboardSummary(
          "guild-1",
          {
            id: "guild-1",
            name: "Guild",
            iconUrl: null,
            owner,
            permissions,
          },
          payoutEnabled,
          true,
        ),
      ).toMatchObject({
        guild: {
          isPayoutEnabled: payoutEnabled,
          isSignupEnabled: true,
          permissions: { administrator, manageGuild },
        },
      });
    },
  );

  it("maps export history compatibility and status fallbacks", () => {
    const history = {
      removal: {
        threadId: "thread-removal",
        removal: { sheets: "manual" },
      },
      sheets: {
        threadId: null,
        sheetsSync: { status: "synced", userIds: ["one", "two"] },
        shareFinalization: { status: "done-no-share" },
      },
      synced: {
        threadId: "thread-synced",
        organizerName: "Organizer",
        signupChannelId: "channel-1",
        participantUserIds: ["one"],
      },
      pending: { threadId: null },
    } as unknown as ExportHistory;

    expect(toDashboardExports(history)).toEqual({
      exports: [
        {
          id: "removal",
          threadId: "thread-removal",
          organizerName: null,
          signupChannelId: null,
          participantCount: 0,
          status: "removal:manual",
          finalizationStatus: null,
        },
        {
          id: "sheets",
          threadId: null,
          organizerName: null,
          signupChannelId: null,
          participantCount: 2,
          status: "synced",
          finalizationStatus: "done-no-share",
        },
        {
          id: "synced",
          threadId: "thread-synced",
          organizerName: "Organizer",
          signupChannelId: "channel-1",
          participantCount: 1,
          status: "synced",
          finalizationStatus: null,
        },
        {
          id: "pending",
          threadId: null,
          organizerName: null,
          signupChannelId: null,
          participantCount: 0,
          status: "pending",
          finalizationStatus: null,
        },
      ],
    });
  });
});
