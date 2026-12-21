import { describe, expect, it } from "@jest/globals";
import type { GuildSettings } from "../types/discord-settings.js";
import type { SignupExportHistoryEntry } from "../types/signup-export.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import {
  canManageGuild,
  toExportMetadataDto,
  toGuildSettingsDto,
  toSignupSheetDto,
} from "./dto.js";

const settings = {
  payoutSheetChannelId: undefined,
  guildScheduleSource: {
    categoryIds: ["category-1"],
    scheduleTextChannelIds: ["channel-1"],
    excludedChannelIds: [],
    roleRestrictedChannels: {},
  },
  cooldownInstanceTypes: [],
  multiplierInstanceTypes: [],
  guildIcons: {},
} as GuildSettings;

const sheet = {
  guildId: "guild-1",
  channelId: "channel-1",
  title: "Run",
  organizerId: null,
  organizerName: "Organizer",
  organizerAvatarUrl: "avatar",
  partySizes: [1],
  slots: [
    {
      number: 1,
      role: "Party 1",
      signupUserId: null,
      signupDisplayName: null,
      charNote: null,
      isTbc: undefined,
    },
  ],
  reserves: [
    {
      userId: "user-2",
      displayName: "Reserve",
      charNote: null,
      isTbc: false,
    },
  ],
  notes: null,
  thumbnailUrl: null,
  color: null,
  instanceType: null,
  timestamp: null,
  scheduleTimezone: null,
  serverTimezone: "GMT+8",
  messageId: undefined,
} as SignupSheet;

describe("web API DTOs", () => {
  it("derives guild management permission and handles malformed bits", () => {
    expect(canManageGuild(true, "not-a-number")).toBe(true);
    expect(canManageGuild(false, "not-a-number")).toBe(false);
    expect(canManageGuild(false, "8")).toBe(true);
    expect(canManageGuild(false, "32")).toBe(true);
    expect(canManageGuild(false, "0")).toBe(false);
  });

  it("normalizes settings and stable signup-sheet DTO fields", () => {
    expect(toGuildSettingsDto(settings)).toMatchObject({
      payoutSheetChannelId: null,
      guildScheduleSource: settings.guildScheduleSource,
    });

    const first = toSignupSheetDto(sheet);
    const second = toSignupSheetDto(sheet);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      organizer: { id: null, name: "Organizer", avatarUrl: "avatar" },
      slots: [{ number: 1, isTbc: false }],
      reserves: [{ userId: "user-2" }],
      messageId: null,
    });
    expect(first.updatedAt).toMatch(/^[a-f0-9]{64}$/);
  });

  it("maps export metadata with and without optional completion data", () => {
    const minimal = {
      threadId: "thread-1",
      signupChannelId: undefined,
      organizerId: undefined,
      organizerName: undefined,
      organizerAvatarUrl: undefined,
    } as SignupExportHistoryEntry;
    const completed = {
      threadId: "thread-2",
      signupChannelId: "channel-1",
      organizerId: "user-1",
      organizerName: "Organizer",
      organizerAvatarUrl: "avatar",
      sheetsSync: { status: "synced" },
      removal: { sheets: "confirmed" },
      shareFinalization: {
        status: "done-no-share",
        sheets: "synced",
        completed: undefined,
      },
    } as unknown as SignupExportHistoryEntry;

    expect(toExportMetadataDto({ minimal, completed })).toEqual([
      {
        runKey: "minimal",
        threadId: "thread-1",
        signupChannelId: null,
        organizer: { id: null, name: null, avatarUrl: null },
        syncStatus: null,
        removalStatus: null,
        finalizationStatus: null,
      },
      {
        runKey: "completed",
        threadId: "thread-2",
        signupChannelId: "channel-1",
        organizer: {
          id: "user-1",
          name: "Organizer",
          avatarUrl: "avatar",
        },
        syncStatus: "synced",
        removalStatus: "confirmed",
        finalizationStatus: {
          status: "done-no-share",
          sheets: "synced",
          completed: false,
        },
      },
    ]);
  });
});
