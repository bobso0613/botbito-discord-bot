import { describe, expect, it } from "@jest/globals";
import type { ExportHistory } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import {
  toDashboardExports,
  toDashboardSignups,
  toDashboardSummary,
} from "./dashboard.js";

describe("dashboard mappers", () => {
  it("includes signup ownership IDs for frontend confirmation decisions", () => {
    const ownedSlot = {
      number: 1,
      role: "Party 1",
      signupUserId: "user-1",
      signupDisplayName: "Alice",
      charNote: null,
      isTbc: false,
    };
    const anonymousSlot = {
      ...ownedSlot,
      number: 2,
      signupUserId: null,
      signupDisplayName: null,
    };
    const signupSheet = {
      guildId: "guild-1",
      channelId: "channel-1",
      title: "Run",
      organizerId: "organizer",
      organizerName: "Organizer",
      organizerAvatarUrl: "",
      partySizes: [2],
      slots: [ownedSlot, anonymousSlot],
      reserves: [],
      notes: null,
      thumbnailUrl: null,
      color: null,
      instanceType: null,
      timestamp: null,
      scheduleTimezone: null,
      serverTimezone: "GMT+8",
      messageId: null,
    } satisfies SignupSheet;

    expect(
      toDashboardSignups({ "channel-1": signupSheet }).signups[0]?.slots,
    ).toEqual([
      expect.objectContaining({ number: 1, signupUserId: "user-1" }),
      expect.objectContaining({ number: 2, signupUserId: null }),
    ]);
  });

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
