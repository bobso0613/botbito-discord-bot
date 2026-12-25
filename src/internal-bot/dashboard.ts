import type { Client, Guild, GuildMember } from "discord.js";
import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import { countCooldowns } from "../utils/cooldowns.js";
import { getScheduleWeekWindow } from "../utils/guild-schedule.js";
import { getActiveGuildSchedules } from "../services/guild-schedule.service.js";
import { getGuildSignupSheets } from "../services/signup-sheet.service.js";
import type { GuildSchedule } from "../types/guild-schedule.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import { logger } from "../utils/logger.js";

export type BotDashboardScheduleSection =
  "upcoming-runs" | "available-runs" | "cooldowns";

export interface DashboardRun {
  id: string;
  channelId: string;
  channelName: string | null;
  title: string;
  organizerName: string | null;
  timestamp: number;
  instanceType: string | null;
  role: string | null;
  characterName: string | null;
  isTbc: boolean;
  signupCount?: number;
  slotCount?: number;
  reserveCount?: number;
}

export interface BotDashboardScheduleResult {
  upcomingRuns?: DashboardRun[];
  availableRuns?: DashboardRun[];
  cooldowns?: {
    rangeStart: string;
    rangeEnd: string;
    instances: Array<{
      name: string;
      emoji?: string;
      attempts: number;
      maximumAttempts: number;
      availableAt: string;
    }>;
    disclaimer: string;
  };
}

const timestampMilliseconds = (schedule: GuildSchedule): number =>
  Number(/\d+/.exec(schedule.timestamp)?.[0] ?? "0") * 1_000;

const readMember = async (client: Client, guildId: string, userId: string) => {
  const guild = await client.guilds.fetch(guildId);
  return { guild, member: await guild.members.fetch(userId) };
};

const readSchedules = async (
  guild: Guild,
  member: GuildMember,
  section: BotDashboardScheduleSection,
  timeWindow?: ReturnType<typeof getScheduleWeekWindow>,
): Promise<GuildSchedule[]> => {
  const source = DISCORD_SETTINGS.guildScheduleSourceByGuild[guild.id];
  if (
    !source ||
    (source.categoryIds.length === 0 &&
      source.scheduleTextChannelIds.length === 0)
  ) {
    return [];
  }
  const excludedChannelIds =
    section === "available-runs"
      ? (source.excludedChannelIds ?? []).filter(
          (channelId) =>
            !source.roleRestrictedChannels ||
            !(channelId in source.roleRestrictedChannels),
        )
      : [];
  return getActiveGuildSchedules(
    guild,
    member,
    source.categoryIds,
    excludedChannelIds,
    timeWindow,
    source.roleRestrictedChannels,
    { includedChannelIds: source.scheduleTextChannelIds },
  );
};

const mapRuns = async (
  guildId: string,
  userId: string,
  schedules: readonly GuildSchedule[],
): Promise<DashboardRun[]> => {
  let sheets: Record<string, SignupSheet>;
  try {
    sheets = await getGuildSignupSheets(guildId);
  } catch (error) {
    logger.warn("Could not read signup sheets for dashboard runs:", error);
    sheets = {};
  }
  return schedules.map((schedule) => {
    const channelId = schedule.channelId ?? "";
    const sheet = sheets[channelId];
    const slot = sheet?.slots.find((entry) => entry.signupUserId === userId);
    const reserve = sheet?.reserves.find((entry) => entry.userId === userId);
    const timestamp = timestampMilliseconds(schedule);
    return {
      id: `${channelId}:${timestamp}`,
      channelId,
      channelName: schedule.channelName ?? null,
      title: schedule.title,
      organizerName: sheet?.organizerName ?? null,
      timestamp,
      instanceType: schedule.instanceTypes?.join(" | ") ?? null,
      role: slot?.role ?? (reserve ? "Reserve" : null),
      characterName: slot?.charNote ?? reserve?.charNote ?? schedule.charNote ?? null,
      isTbc: slot?.isTbc ?? reserve?.isTbc ?? schedule.isTbc ?? false,
      ...(sheet
        ? {
            signupCount: sheet.slots.filter((slot) => slot.signupUserId).length,
            slotCount: sheet.slots.length,
            reserveCount: sheet.reserves.length,
          }
        : {}),
    };
  });
};

/** Resolves one independently callable schedule/cooldown dashboard section. */
export const getBotDashboardScheduleSection = async (
  client: Client,
  guildId: string,
  userId: string,
  section: BotDashboardScheduleSection,
): Promise<BotDashboardScheduleResult> => {
  const { guild, member } = await readMember(client, guildId, userId);
  if (section === "cooldowns") {
    const week = getScheduleWeekWindow();
    const schedules = (await readSchedules(guild, member, section, week)).filter(
      (schedule) => schedule.isSignedUp || schedule.isReserve,
    );
    const instanceTypes =
      DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guildId] ?? [];
    const counts = countCooldowns(
      schedules.map((schedule) => ({ ...schedule, guildName: guild.name })),
      instanceTypes,
      DISCORD_SETTINGS.multiplierInstanceTypesByGuild[guildId] ?? [],
    );
    return {
      cooldowns: {
        rangeStart: week.start.toISOString(),
        rangeEnd: week.end.toISOString(),
        instances: instanceTypes.map((type) => ({
          name: type.name,
          emoji: type.emoji,
          attempts: counts.get(type.name)?.count ?? 0,
          maximumAttempts: type.maxAttempts,
          availableAt: week.end.toISOString(),
        })),
        disclaimer:
          "Only this server's accessible schedules are counted; in-game lockouts may differ.",
      },
    };
  }

  const schedules = await readSchedules(guild, member, section);
  const runs = schedules.filter((schedule) =>
    section === "upcoming-runs"
      ? schedule.isSignedUp || schedule.isReserve
      : !schedule.isSignedUp && !schedule.isReserve,
  );
  const mapped = await mapRuns(guildId, userId, runs);
  return section === "upcoming-runs"
    ? { upcomingRuns: mapped }
    : { availableRuns: mapped };
};
