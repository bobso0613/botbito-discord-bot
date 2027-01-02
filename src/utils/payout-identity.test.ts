import { describe, expect, it } from "@jest/globals";
import type { ExportHistory } from "../types/signup-export.js";
import {
  getExportPayoutIdentityParticipants,
  normalizePayoutTag,
} from "./payout-identity.js";

const exports = {
  verified: {
    threadId: "thread",
    participantUserIds: ["current-user"],
    sheetsSync: {
      identifier: "run",
      title: "Run",
      vendor: "Vendor",
      userIds: ["current-user"],
      members: [
        {
          userId: "current-user",
          displayName: "Original User",
          discordTag: "historical-name",
        },
      ],
      mode: "create",
      status: "synced",
    },
  },
} satisfies ExportHistory;

describe("payout identity verification", () => {
  it("normalizes payout tags and extracts every saved roster identity", () => {
    expect(normalizePayoutTag(" @Alice ")).toBe("alice");
    expect(
      getExportPayoutIdentityParticipants({
        run: {
          ...exports.verified,
          sheetsSync: {
            ...exports.verified.sheetsSync!,
            pendingRosters: [
              {
                userIds: ["pending-user"],
                members: [
                  {
                    userId: "pending-user",
                    displayName: "Pending",
                    discordTag: "pending",
                  },
                ],
              },
            ],
            previousPendingRoster: {
              userIds: ["previous-user"],
              members: [
                {
                  userId: "previous-user",
                  displayName: "Previous",
                  discordTag: "previous",
                },
              ],
            },
            syncedMembers: [
              {
                userId: "synced-user",
                displayName: "Synced",
                discordTag: "synced",
              },
            ],
          },
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: "current-user" }),
        expect.objectContaining({ userId: "pending-user" }),
        expect.objectContaining({ userId: "previous-user" }),
        expect.objectContaining({ userId: "synced-user" }),
      ]),
    );
    expect(getExportPayoutIdentityParticipants({ legacy: { threadId: "old" } }))
      .toEqual([]);
  });

});
