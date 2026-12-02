import {
  ChannelType,
  PermissionFlagsBits,
  type Embed,
  type Guild,
  type GuildMember,
  type Message,
  type TextChannel,
} from "discord.js";
import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import {
  COOLDOWN_INSTANCE_TYPES,
  type InstanceType,
} from "../constants/cooldowns.js";
import type {
  GuildSchedule,
  GuildScheduleTimeWindow,
} from "../types/guild-schedule.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import { getGuildSignupSheets } from "./signup-sheet.service.js";

const scheduleTimestampPattern = /Your\s+Time:\s*(<t:(\d+):F>)/i;
const clearedScheduleTimePattern = /Your\s+Time:\s*TBD\b/i;

/** Escapes a value for literal use in a regular expression. */
const escapeRegularExpression = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** Combines all searchable embed text, including fields. */
const getEmbedText = (embed: Embed): string =>
  [
    embed.description,
    ...embed.fields.flatMap((field) => [field.name, field.value]),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n");

/**
 * Reads explicit Instance Type(s) fields or configured legacy Organizer footer
 * suffixes. Explicit None yields []; absent or unrecognized footer metadata yields
 * undefined so downstream consumers can preserve title-based matching.
 */
const getEmbedInstanceTypes = (
  embed: Embed,
  instanceTypes: readonly InstanceType[],
): readonly string[] | undefined => {
  const field = embed.fields.find((candidate) =>
    /^instance\s*types?\s*:?$/i.test(
      candidate.name.replace(/[*_]/g, "").trim(),
    ),
  );
  if (field) return /^none$/i.test(field.value.trim()) ? [] : [field.value];
  const footer = embed.footer?.text;
  if (footer?.startsWith("Organizer - ")) {
    const selectedTypes = footer
      .split(" | ")
      .slice(1)
      .flatMap((value) => {
        const normalizedValue = value.trim().toLowerCase();
        const matchedType = instanceTypes.find((type) => {
          const names = new Set(
            [type.name, ...type.keywords].map((name) => name.toLowerCase()),
          );
          return (
            names.has(normalizedValue) ||
            (value.startsWith(`${type.emoji} `) &&
              names.has(value.slice(type.emoji.length).trim().toLowerCase()))
          );
        });
        return matchedType
          ? [
              value.startsWith(`${matchedType.emoji} `)
                ? value.slice(matchedType.emoji.length).trim()
                : value.trim(),
            ]
          : [];
      });
    return selectedTypes.length ? selectedTypes : undefined;
  }
  return undefined;
};

/** Returns a Discord timestamp when it is active or inside the requested window. */
const getActiveScheduleTimestamp = (
  embedText: string,
  timeWindow?: GuildScheduleTimeWindow,
  includePast = false,
): string | undefined => {
  const match = scheduleTimestampPattern.exec(embedText);
  if (!match) return undefined;

  const [, timestamp, unixSeconds] = match;
  const timestampMilliseconds = Number(unixSeconds) * 1_000;
  if (Number.isNaN(timestampMilliseconds)) return undefined;

  if (timeWindow) {
    return timestampMilliseconds >= timeWindow.start.getTime() &&
      timestampMilliseconds < timeWindow.end.getTime()
      ? timestamp
      : undefined;
  }

  return includePast || timestampMilliseconds >= Date.now()
    ? timestamp
    : undefined;
};

/** Checks whether a roster line has a name entry (bold or plain) matching the pattern after a dash/comma. */
const isNameOnLine = (line: string, displayNamePattern: string): boolean => {
  const pattern = new RegExp(
    String.raw`[-,]\s*\*{0,2}${displayNamePattern}\*{0,2}(?=\s|,|\(|$)`,
    "i",
  );
  return pattern.test(line);
};

/** Checks for a non-reserve roster entry matching the invoking member. */
const isMemberSignedUp = (
  embedText: string,
  displayNamePattern: string,
): boolean =>
  embedText
    .split("\n")
    .some(
      (line) =>
        !/\bReserve\b/i.test(line) && isNameOnLine(line, displayNamePattern),
    );

/** Checks for a reserve roster entry matching the invoking member. */
const isMemberReserve = (
  embedText: string,
  displayNamePattern: string,
): boolean =>
  embedText
    .split("\n")
    .some(
      (line) =>
        /\bReserve\b/i.test(line) && isNameOnLine(line, displayNamePattern),
    );

/** Checks whether the invoking member's roster entry is marked as TBC. */
const isMemberTbc = (embedText: string, displayNamePattern: string): boolean =>
  embedText
    .split("\n")
    .some(
      (line) => line.includes("❓") && isNameOnLine(line, displayNamePattern),
    );

/** Extracts the character note from a schedule embed for the invoking member. */
const getMemberCharNote = (
  embedText: string,
  displayNamePattern: string,
): string | undefined => {
  const charNotePattern = new RegExp(
    String.raw`\*{0,2}${displayNamePattern}\*{0,2}\s*\*?\(([^)]+)\)\*?`,
    "i",
  );
  const match = charNotePattern.exec(embedText);
  return match?.[1];
};

/** Checks whether a member can view and read a candidate schedule channel. An empty `categoryIds` tracks every category. */
const isAccessibleScheduleChannel = (
  channel: TextChannel,
  member: GuildMember,
  categoryIds: string[],
): boolean =>
  (categoryIds.length === 0 || categoryIds.includes(channel.parentId ?? "")) &&
  channel
    .permissionsFor(member)
    ?.has([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
    ]) === true;

/** Returns whether a Discord timestamp (`<t:unix:F>`) is already in the past. */
const isPastTimestamp = (timestamp: string): boolean => {
  const match = /\d+/.exec(timestamp);
  return Number(match?.[0] ?? "0") * 1_000 < Date.now();
};

const SCHEDULE_MESSAGE_PAGE_LIMIT = 100;
const MAX_SCHEDULE_MESSAGE_PAGES = 5;

const getMemberScheduleStatus = (
  embedText: string,
  displayNamePattern: string,
  matchingSheet: SignupSheet | null,
  memberId: string,
): Pick<GuildSchedule, "isSignedUp" | "isReserve" | "isTbc" | "charNote"> => {
  if (!matchingSheet) {
    const isReserve = isMemberReserve(embedText, displayNamePattern);
    const isTbc = isMemberTbc(embedText, displayNamePattern);
    return {
      isSignedUp: !isReserve && isMemberSignedUp(embedText, displayNamePattern),
      isReserve,
      ...(isTbc ? { isTbc: true } : {}),
      charNote: getMemberCharNote(embedText, displayNamePattern),
    };
  }
  const slots = matchingSheet.slots.filter(
    (slot) => slot.signupUserId === memberId,
  );
  const reserve = matchingSheet.reserves.find(
    (entry) => entry.userId === memberId,
  );
  const isTbc = Boolean(reserve?.isTbc || slots.some((slot) => slot.isTbc));
  return {
    isSignedUp: !reserve && slots.length > 0,
    isReserve: Boolean(reserve),
    ...(isTbc ? { isTbc: true } : {}),
    charNote: reserve?.charNote ?? slots[0]?.charNote ?? undefined,
  };
};

const getScheduleFromMessage = (
  message: Message,
  channel: TextChannel,
  memberPatterns: { primary: string; fallback: string },
  timeWindow: GuildScheduleTimeWindow | undefined,
  isRoleRestricted: boolean | undefined,
  includePast: boolean,
  options: {
    clearedBotIds: Set<string>;
    instanceTypes: readonly InstanceType[];
    signupSheet: SignupSheet | null;
    memberId: string;
  },
): GuildSchedule | undefined => {
  if (options.clearedBotIds.has(message.author.id) && !timeWindow)
    return undefined;
  const schedule = message.embeds.flatMap((embed) => {
    const embedText = getEmbedText(embed);
    const displayNamePattern = embedText
      .split("\n")
      .some((line) => isNameOnLine(line, memberPatterns.primary))
      ? memberPatterns.primary
      : memberPatterns.fallback;
    const timestamp = getActiveScheduleTimestamp(
      embedText,
      timeWindow,
      includePast,
    );
    const storedSheet = options.signupSheet;
    const matchingSheet =
      storedSheet?.messageId &&
      storedSheet.messageId === message.id &&
      timestamp === `<t:${storedSheet.timestamp}:F>`
        ? storedSheet
        : null;
    let selectedTypes = getEmbedInstanceTypes(embed, options.instanceTypes);
    if (matchingSheet) {
      selectedTypes = matchingSheet.instanceType
        ? [matchingSheet.instanceType].flat()
        : undefined;
    }
    return timestamp && embed.title
      ? [
          {
            title: embed.title,
            ...(selectedTypes === undefined
              ? {}
              : { instanceTypes: selectedTypes }),
            timestamp,
            channelName: channel.name,
            channelUrl: channel.url,
            ...getMemberScheduleStatus(
              embedText,
              displayNamePattern,
              matchingSheet,
              options.memberId,
            ),
            isRoleRestricted,
          },
        ]
      : [];
  })[0];
  if (
    schedule &&
    (!options.clearedBotIds.has(message.author.id) ||
      isPastTimestamp(schedule.timestamp))
  ) {
    return schedule;
  }
  const embedText = message.embeds.map(getEmbedText).join("\n");
  if (clearedScheduleTimePattern.test(embedText)) {
    options.clearedBotIds.add(message.author.id);
  }
  return undefined;
};

/**
 * Gets the newest active schedule within the requested time window from the configured
 * schedule bots' recent replies. Scheduled replies outside the window are skipped.
 * Replies without a `Your Time:` label, such as command confirmations or cancelled
 * interactions, are ignored. A reply with `Your Time: TBD` clears an older schedule,
 * but only for the bot that posted it, so a cleared sheet from one bot does not hide
 * another bot's active sheet in the same channel.
 * When a time window is requested, a cleared reply still keeps that bot's already
 * finished in-window run visible, since clearing sets up the next run rather than
 * undoing the one that already happened.
 * A single page of 100 messages can miss an in-window run that has been pushed
 * further back by channel activity, so additional pages are fetched (oldest-first
 * cursor) while a time window is requested and the oldest fetched message is still
 * newer than the window's start.
 */
const getNewestChannelSchedule = async (
  channel: TextChannel,
  member: GuildMember,
  timeWindow: GuildScheduleTimeWindow | undefined,
  isRoleRestricted: boolean,
  includePast: boolean,
  instanceTypes: readonly InstanceType[],
  options: { signupSheet: SignupSheet | null; clientUserId?: string },
): Promise<GuildSchedule | undefined> => {
  const buildPattern = (names: Array<string | null | undefined>): string => {
    const aliases = [
      ...new Set(names.filter((name): name is string => Boolean(name))),
    ];
    return aliases.length
      ? `(?:${aliases.map(escapeRegularExpression).join("|")})`
      : "(?!)";
  };
  const memberPatterns = {
    primary: buildPattern([
      member.displayName,
      ...(member.id ? [`<@${member.id}>`, `<@!${member.id}>`] : []),
    ]),
    fallback: buildPattern([member.user?.globalName, member.user?.username]),
  };
  const clearedBotIds = new Set<string>();
  let before: string | undefined;

  for (let page = 0; page < MAX_SCHEDULE_MESSAGE_PAGES; page++) {
    const messages = await channel.messages.fetch(
      before
        ? { limit: SCHEDULE_MESSAGE_PAGE_LIMIT, before }
        : { limit: SCHEDULE_MESSAGE_PAGE_LIMIT },
    );
    const pageMessages = Array.from(messages.values());
    if (pageMessages.length === 0) break;

    const scheduleMessages = pageMessages
      .filter(
        (message) =>
          message.author.id === options.clientUserId ||
          DISCORD_SETTINGS.guildScheduleBotIds.includes(message.author.id),
      )
      .sort(
        (first, second) => second.createdTimestamp - first.createdTimestamp,
      );

    for (const message of scheduleMessages) {
      const schedule = getScheduleFromMessage(
        message,
        channel,
        memberPatterns,
        timeWindow,
        isRoleRestricted,
        includePast,
        {
          clearedBotIds,
          instanceTypes,
          signupSheet: options.signupSheet,
          memberId: member.id,
        },
      );
      if (schedule) return schedule;
    }

    const oldestMessage = pageMessages.reduce(
      (oldest, current) =>
        current.createdTimestamp < oldest.createdTimestamp ? current : oldest,
      pageMessages[0]!,
    );
    const hasMorePages = pageMessages.length === SCHEDULE_MESSAGE_PAGE_LIMIT;
    if (
      !timeWindow ||
      !hasMorePages ||
      oldestMessage.createdTimestamp < timeWindow.start.getTime()
    ) {
      break;
    }
    before = oldestMessage.id;
  }

  return undefined;
};

/**
 * Lists accessible active schedules, keeping the newest active schedule per channel.
 * Time-less schedule-bot replies are ignored, while a newer `Your Time: TBD` embed
 * clears that bot's older schedules in the channel without hiding another bot's
 * active schedule there.
 * Results are ordered from earliest to latest scheduled time.
 * When a time window is provided, schedules inside that window are included even
 * when their scheduled time has already passed; neither a newer scheduled reply
 * outside the window nor a newer cleared reply hides an older in-window schedule
 * that already happened.
 * @param guild The guild to search for schedules
 * @param member The member requesting schedules (used for permission checks)
 * @param categoryIds Array of category IDs to search within
 * @param excludedChannelIds Channels to exclude from results
 * @param timeWindow Optional time window for filtering schedules
 * @param roleRestrictedChannels Map of channel IDs to their required role IDs
 * @param includePast If true, includes schedules whose timestamp has passed
 * @returns Array of accessible schedules ordered by time, with isRoleRestricted flag set appropriately
 */
export const getActiveGuildSchedules = async (
  guild: Guild,
  member: GuildMember,
  categoryIds: string[],
  excludedChannelIds: readonly string[] = [],
  timeWindow?: GuildScheduleTimeWindow,
  roleRestrictedChannels?: Readonly<Record<string, string>>,
  includePast = false,
): Promise<GuildSchedule[]> => {
  const scheduleChannels = Array.from(guild.channels.cache.values()).filter(
    (channel): channel is TextChannel =>
      channel.type === ChannelType.GuildText &&
      !excludedChannelIds.includes(channel.id) &&
      isAccessibleScheduleChannel(channel, member, categoryIds),
  );
  const signupSheets: Record<string, SignupSheet> =
    guild.id && scheduleChannels.length
      ? await getGuildSignupSheets(guild.id).catch(() => ({}))
      : {};
  const schedules = await Promise.all(
    scheduleChannels.map((channel) => {
      const isRoleRestricted = Boolean(
        roleRestrictedChannels && channel.id in roleRestrictedChannels,
      );
      return getNewestChannelSchedule(
        channel,
        member,
        timeWindow,
        isRoleRestricted,
        includePast,
        DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guild.id] ??
          COOLDOWN_INSTANCE_TYPES,
        {
          signupSheet: signupSheets[channel.id] ?? null,
          clientUserId: guild.client?.user?.id,
        },
      );
    }),
  );

  return schedules
    .filter((schedule): schedule is GuildSchedule => Boolean(schedule))
    .sort((first, second) => {
      const firstTime = Number(/\d+/.exec(first.timestamp)?.[0] ?? "0");
      const secondTime = Number(/\d+/.exec(second.timestamp)?.[0] ?? "0");
      return firstTime - secondTime;
    });
};

/** Resolves tracked category IDs to display names; an empty list means every category is tracked. */
export const resolveCategoryDisplayNames = (
  guild: Guild,
  categoryIds: readonly string[],
): string[] => {
  if (categoryIds.length === 0) return ["all categories"];
  const names = categoryIds
    .map((categoryId) => guild.channels.cache.get(categoryId)?.name)
    .filter((name): name is string => Boolean(name));
  return names.length > 0 ? names : ["configured categories"];
};
