import {
  ChannelType,
  escapeMarkdown,
  MessageFlags,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type Client,
  type Guild,
  type GuildMember,
  type Message,
  type MessageCreateOptions,
  type MessagePayload,
  type TextBasedChannel,
  type User,
} from "discord.js";
import {
  DISCORD_SETTINGS,
  PAYOUT_GUILD_IDS,
  SIGNUP_GUILD_IDS,
} from "../config/discord-settings.js";
import {
  executeAdd,
  executeCharNote,
  executeRemove,
  executeRemoveCharNote,
  executeRemoveTbc,
  executeSwap,
  executeTbc,
  publishToChannel,
  resolveAddTarget,
  sendActionNotices,
  sendReplacementNotices,
  type AddOptions,
} from "../services/signup-actions.service.js";
import {
  getSignupSheet,
  mutateSignupSheet,
  createSignupSheet,
} from "../services/signup-sheet.service.js";
import {
  getGuildSettings,
  updateGuildSettings,
} from "../services/guild-settings.service.js";
import {
  publishGuildScheduleAnnouncement,
  refreshGuildScheduleAfterSignupSave,
} from "../services/guild-schedule-announcement.service.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import type { GuildSettings } from "../types/discord-settings.js";
import {
  parseNewRunTimestamp,
  parseServerTimezone,
  parseTimeShift,
  createEmptySlots,
  formatSlotLabel,
  mergeActionNotices,
  validateInstanceTypeEmbedLimits,
  isUserInRosterOrOrganizer,
} from "../utils/signup-sheet.js";
import { getSignupSheetRevision } from "../utils/signup-sheet-revision.js";
import {
  ManualReviewError,
  OperationConflictError,
  OperationValidationError,
  type BotOperationActor,
  type BotOperationRequest,
} from "./types.js";

const asRecord = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Operation payload must be an object.");
  }
  return value as Record<string, unknown>;
};

const stringValue = (
  payload: Record<string, unknown>,
  name: string,
  required = true,
): string | undefined => {
  const value = payload[name];
  if (typeof value === "string") return value;
  if (required) throw new Error(`${name} must be a string.`);
  return undefined;
};

export const canActorManageGuild = (actor: BotOperationActor): boolean => {
  try {
    const bits = BigInt(actor.permissions);
    return (
      actor.owner ||
      (bits & BigInt(PermissionFlagsBits.Administrator)) !== 0n ||
      (bits & BigInt(PermissionFlagsBits.ManageGuild)) !== 0n
    );
  } catch {
    return actor.owner;
  }
};

export const isActorAdministrator = (actor: BotOperationActor): boolean => {
  try {
    return (
      actor.owner ||
      (BigInt(actor.permissions) &
        BigInt(PermissionFlagsBits.Administrator)) !==
        0n
    );
  } catch {
    return actor.owner;
  }
};

const sheetRevision = getSignupSheetRevision;

const assertExpectedRevision = (
  sheet: SignupSheet,
  expectedUpdatedAt: string | undefined,
): void => {
  if (expectedUpdatedAt && expectedUpdatedAt !== sheetRevision(sheet)) {
    throw new OperationConflictError(
      "The signup sheet changed. Refresh it and retry the operation.",
    );
  }
};

interface WebInteraction {
  readonly guildId: string;
  readonly channelId: string;
  readonly guild: Guild;
  readonly channel: TextBasedChannel;
  readonly client: Client;
  readonly user: User;
  deferred: boolean;
  replied: boolean;
  lastMessage?: Message;
  privateContent?: string;
  memberPermissions: { has: (permission: bigint) => boolean };
  deferReply(): Promise<void>;
  reply(options: unknown): Promise<Message>;
  editReply(options: unknown): Promise<Message>;
  followUp(options: unknown): Promise<Message>;
  fetchReply(): Promise<Message>;
  deleteReply(): Promise<void>;
  webExpectedRevision?: string;
  failed?: boolean;
}

type DiscordMessageOptions = string | MessagePayload | MessageCreateOptions;

const sendMessage = async (
  channel: TextBasedChannel,
  options: DiscordMessageOptions,
): Promise<Message> => {
  if (!("send" in channel) || typeof channel.send !== "function") {
    throw new Error("The selected Discord channel is not writable.");
  }
  return channel.send(options);
};

const channelPermissionsFor = (
  channel: TextBasedChannel,
  member: GuildMember,
): boolean => {
  if (!("permissionsFor" in channel)) return false;
  const permissions = channel.permissionsFor(member);
  return Boolean(
    permissions?.has([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.UseApplicationCommands,
    ]),
  );
};

const assertMemberCanWriteChannel = async (
  guild: Guild,
  userId: string,
  channel: TextBasedChannel,
): Promise<void> => {
  const member = await guild.members.fetch(userId);
  const channelAllowed = channelPermissionsFor(channel, member);
  let parentAllowed = true;
  if (channel.isThread()) {
    const parent =
      channel.parent ??
      (channel.parentId ? await guild.channels.fetch(channel.parentId) : null);
    parentAllowed = Boolean(
      parent?.isTextBased() &&
      channelPermissionsFor(parent as TextBasedChannel, member),
    );
  }
  if (!channelAllowed || !parentAllowed) {
    const error = new Error(
      "You do not have permission to view and post to this Discord channel.",
    );
    Object.assign(error, { code: "FORBIDDEN" });
    throw error;
  }
};

export const filterAccessibleSignupSheetChannels = async (
  client: Client,
  guildId: string,
  userId: string,
  channelIds: readonly string[],
): Promise<string[]> => {
  const guild = await client.guilds.fetch(guildId);
  const member = await guild.members.fetch(userId);
  const ids = [...new Set(channelIds)];
  const accessible = await Promise.all(
    ids.map(async (id) => {
      try {
        const channel = await guild.channels.fetch(id);
        if (!channel?.isTextBased()) return null;
        if (!channelPermissionsFor(channel as TextBasedChannel, member))
          return null;
        if (channel.isThread()) {
          const parent =
            channel.parent ??
            (channel.parentId
              ? await guild.channels.fetch(channel.parentId)
              : null);
          if (
            !parent?.isTextBased() ||
            !channelPermissionsFor(parent as TextBasedChannel, member)
          ) {
            return null;
          }
        }
        return id;
      } catch {
        return null;
      }
    }),
  );
  return accessible.filter((id): id is string => id !== null);
};

const assertOperationGuildAllowed = (operation: BotOperationRequest): void => {
  if (operation.type === "guild-settings") return;
  const allowedGuilds =
    operation.type === "payout-release" ||
    operation.type === "export-action" ||
    operation.type === "signup-export"
      ? PAYOUT_GUILD_IDS
      : SIGNUP_GUILD_IDS;
  if (!allowedGuilds.includes(operation.guildId)) {
    const error = new Error("This guild is not enabled for this operation.");
    Object.assign(error, { code: "FORBIDDEN" });
    throw error;
  }
};

const replyContent = (options: unknown): string => {
  if (typeof options === "string") return options;
  if (options && typeof options === "object" && "content" in options) {
    const content = (options as { content?: unknown }).content;
    if (typeof content === "string") return content;
  }
  return "";
};

const isEphemeralReply = (options: unknown): boolean =>
  Boolean(
    options &&
    typeof options === "object" &&
    "flags" in options &&
    ((options as { flags?: unknown }).flags === MessageFlags.Ephemeral ||
      (typeof (options as { flags?: unknown }).flags === "number" &&
        (BigInt((options as { flags: number }).flags) &
          BigInt(MessageFlags.Ephemeral)) !==
          0n)),
  );

const createWebInteraction = (
  client: Client,
  guild: WebInteraction["guild"],
  channel: TextBasedChannel,
  actor: BotOperationActor,
  user: User,
): WebInteraction => {
  const interaction: WebInteraction = {
    guildId: guild.id,
    channelId: channel.id,
    guild,
    channel,
    client,
    user,
    deferred: false,
    replied: false,
    memberPermissions: {
      has: (permission) => {
        try {
          const bits = BigInt(actor.permissions);
          return actor.owner || (bits & BigInt(permission)) !== 0n;
        } catch {
          return actor.owner;
        }
      },
    },
    async deferReply() {
      this.deferred = true;
    },
    async reply(options) {
      this.replied = true;
      if (this.failed || isEphemeralReply(options)) {
        this.failed = true;
        this.privateContent = replyContent(options);
        return {
          id: "web-private-reply",
          channel,
          content: this.privateContent,
        } as Message;
      }
      this.lastMessage = await sendMessage(
        channel,
        options as DiscordMessageOptions,
      );
      return this.lastMessage;
    },
    async editReply(options) {
      this.replied = true;
      if (this.failed || isEphemeralReply(options)) {
        this.failed = true;
        this.privateContent = replyContent(options);
        return {
          id: "web-private-edit-reply",
          channel,
          content: this.privateContent,
        } as Message;
      }
      this.lastMessage = await sendMessage(
        channel,
        options as DiscordMessageOptions,
      );
      return this.lastMessage;
    },
    async followUp(options) {
      this.replied = true;
      if (this.failed || isEphemeralReply(options)) {
        this.failed = true;
        this.privateContent = replyContent(options);
        return {
          id: "web-private-follow-up",
          channel,
          content: this.privateContent,
        } as Message;
      }
      this.lastMessage = await sendMessage(
        channel,
        options as DiscordMessageOptions,
      );
      return this.lastMessage;
    },
    async fetchReply() {
      if (!this.lastMessage)
        throw new Error("The operation has no published message.");
      return this.lastMessage;
    },
    async deleteReply() {
      this.failed = true;
    },
  };
  return interaction;
};

export const getInteractionContext = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<{
  interaction: ChatInputCommandInteraction;
  channel: TextBasedChannel;
}> => {
  assertOperationGuildAllowed(operation);
  const guild = await client.guilds.fetch(operation.guildId);
  const channelId = operation.channelId ?? operation.threadId;
  if (!channelId) throw new Error("A Discord channel is required.");
  const channel = await guild.channels.fetch(channelId);
  if (!channel?.isTextBased()) {
    throw new Error("The Discord channel is unavailable or not text based.");
  }
  await assertMemberCanWriteChannel(
    guild,
    operation.actor.userId,
    channel as TextBasedChannel,
  );
  const user = await client.users.fetch(operation.actor.userId);
  const interaction = createWebInteraction(
    client,
    guild,
    channel as TextBasedChannel,
    operation.actor,
    user,
  );
  interaction.webExpectedRevision = operation.expectedUpdatedAt;
  return {
    channel: channel as TextBasedChannel,
    interaction: interaction as unknown as ChatInputCommandInteraction,
  };
};

const publishUpdatedSheet = async (
  interaction: ChatInputCommandInteraction,
  sheet: SignupSheet,
  action: string,
  actorName: string,
): Promise<void> => {
  const message = await publishToChannel(interaction, sheet);
  if (!message)
    throw new ManualReviewError(
      "The signup data was saved, but its updated Discord embed could not be confirmed.",
    );
  await sendMessage(message.channel, {
    content: `**${escapeMarkdown(actorName)}** performed \`${action}\` from the web dashboard.`,
    allowedMentions: { parse: [] },
  });
};

const getAddNoticeDetail = (options: AddOptions): string | undefined => {
  const character = options.char?.trim();
  if (character) {
    return `Character: ${character}${options.tbc === true ? " · TBC" : ""}`;
  }
  return options.tbc === true ? "TBC" : undefined;
};

const executeOccupiedAdd = async (
  operation: BotOperationRequest,
  interaction: ChatInputCommandInteraction,
  requested: number[],
  addOptions: AddOptions,
  target: Pick<User, "id" | "displayName">,
): Promise<Record<string, unknown>> => {
  const appliedLabels: string[] = [];
  const replacedEntries: { userId: string; label: string }[] = [];
  const { sheet, error } = await mutateSignupSheet(
    operation.guildId,
    operation.channelId!,
    (current) => {
      assertExpectedRevision(current, operation.expectedUpdatedAt);
      for (const number of requested) {
        const slot = current.slots.find(
          (candidate) => candidate.number === number,
        );
        if (!slot) return `Slot ${number} does not exist.`;
        if (slot.signupUserId && slot.signupUserId !== target.id) {
          replacedEntries.push({
            userId: slot.signupUserId,
            label: formatSlotLabel(slot),
          });
        }
        slot.signupUserId = target.id;
        slot.signupDisplayName = target.displayName;
        slot.charNote = addOptions.char?.trim() || null;
        slot.isTbc = addOptions.tbc ?? false;
        appliedLabels.push(formatSlotLabel(slot));
      }
      return null;
    },
  );
  if (!sheet || error) {
    throw new OperationConflictError(error ?? "Signup sheet not found.");
  }
  await publishUpdatedSheet(
    interaction,
    sheet,
    operation.action!,
    operation.actor.displayName,
  );
  await sendActionNotices(
    interaction,
    "added",
    [{ userId: target.id, labels: appliedLabels }],
    sheet.title,
    getAddNoticeDetail(addOptions),
  );
  await sendReplacementNotices(
    interaction,
    mergeActionNotices(replacedEntries),
    target.id,
    target.displayName,
    sheet.title,
  );
  return { sheet, updatedAt: sheetRevision(sheet) };
};

const parseWebOccupiedAdd = (
  rawInput: string,
): { numbers: number[]; mention: string } | null => {
  const input = rawInput.trim();
  const positionMatch = /^\d+(?:\s*,\s*\d+)*/.exec(input);
  if (!positionMatch?.[0]) return null;
  const position = positionMatch[0];
  const remainder = input.slice(position.length);
  if (/^\s+\d/.test(remainder)) {
    throw new OperationValidationError("Separate slot numbers with commas.");
  }
  if (remainder.startsWith(",")) return null;
  const parts = position.split(",").map((part) => part.trim());
  const numbers = parts.map(Number);
  if (numbers.some((number) => !Number.isInteger(number) || number < 1)) {
    return null;
  }
  return {
    numbers: [...new Set(numbers)],
    mention: remainder.trim(),
  };
};

const hasSlotOccupiedByAnotherUser = (
  sheet: SignupSheet,
  numbers: number[],
  target: Pick<User, "id"> | null,
): boolean =>
  numbers.some((number) => {
    const signupUserId = sheet.slots.find(
      (slot) => slot.number === number,
    )?.signupUserId;
    return Boolean(signupUserId) && signupUserId !== target?.id;
  });

const executeWebAddAction = async (
  operation: BotOperationRequest,
  interaction: ChatInputCommandInteraction,
  existing: SignupSheet,
  payload: Record<string, unknown>,
  addOptions: AddOptions,
): Promise<Record<string, unknown> | null> => {
  const input = stringValue(payload, "input", true)!;
  const parsed = parseWebOccupiedAdd(input);
  const requestedValid = parsed?.numbers.every((number) =>
    existing.slots.some((slot) => slot.number === number),
  );
  if (parsed && requestedValid) {
    const target = await resolveAddTarget(interaction, parsed.mention);
    const occupied = hasSlotOccupiedByAnotherUser(
      existing,
      parsed.numbers,
      target,
    );
    if (occupied && payload.replaceOccupied !== true) {
      throw new OperationConflictError(
        "An occupied slot needs explicit replacement confirmation.",
      );
    }
    const anyOccupied = parsed.numbers.some(
      (number) =>
        existing.slots.find((slot) => slot.number === number)?.signupUserId,
    );
    if (anyOccupied && target) {
      return executeOccupiedAdd(
        operation,
        interaction,
        parsed.numbers,
        addOptions,
        target,
      );
    }
  }
  await executeAdd(interaction, input, addOptions);
  return null;
};

const executeSimpleSignupAction = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<Record<string, unknown>> => {
  const action = operation.action!;
  const payload = asRecord(operation.payload ?? {});
  const existing = await getSignupSheet(
    operation.guildId,
    operation.channelId!,
  );
  if (!existing) throw new Error("Signup sheet not found.");
  assertExpectedRevision(existing, operation.expectedUpdatedAt);
  const { interaction } = await getInteractionContext(client, operation);

  const addOptions: AddOptions = {
    char: stringValue(payload, "char", false) ?? null,
    tbc: payload.tbc === true,
  };
  switch (action) {
    case "add": {
      const result = await executeWebAddAction(
        operation,
        interaction,
        existing,
        payload,
        addOptions,
      );
      if (result) return result;
      break;
    }
    case "remove":
      await executeRemove(interaction, stringValue(payload, "position", false));
      break;
    case "swap":
      await executeSwap(
        interaction,
        stringValue(payload, "first", true)!,
        stringValue(payload, "second", false),
      );
      break;
    case "tbc":
      await executeTbc(interaction, stringValue(payload, "input", false));
      break;
    case "removetbc":
      await executeRemoveTbc(interaction, stringValue(payload, "input", false));
      break;
    case "charnote":
      await executeCharNote(
        interaction,
        stringValue(payload, "note", true)!,
        typeof payload.position === "number"
          ? payload.position
          : stringValue(payload, "position", false),
      );
      break;
    case "removecharnote":
      await executeRemoveCharNote(
        interaction,
        stringValue(payload, "input", false),
      );
      break;
    default:
      return executeManagedSignupAction(
        client,
        operation,
        interaction,
        existing,
      );
  }
  if ((interaction as unknown as WebInteraction).failed) {
    const errorMessage = (interaction as unknown as WebInteraction)
      .privateContent;
    throw new OperationConflictError(
      errorMessage || "The Discord signup action rejected the request.",
    );
  }
  const updated = await getSignupSheet(operation.guildId, operation.channelId!);
  return {
    sheet: updated,
    updatedAt: updated ? sheetRevision(updated) : null,
  };
};

const applyScheduleDate = (
  sheet: SignupSheet,
  datetime: string,
): string | null => {
  if (/^tbd$/i.test(datetime)) {
    sheet.timestamp = null;
    sheet.scheduleTimezone = null;
    return null;
  }
  const parsed = parseNewRunTimestamp(datetime);
  if (!parsed) {
    return "Use date/time format `DD/MM HH:MM GMT+8`, or `TBD`.";
  }
  sheet.timestamp = parsed.timestamp;
  sheet.scheduleTimezone = parsed.scheduleTimezone;
  return null;
};

const clearSignupRoster = (sheet: SignupSheet): void => {
  for (const slot of sheet.slots) {
    Object.assign(slot, {
      signupUserId: null,
      signupDisplayName: null,
      charNote: null,
      isTbc: false,
    });
  }
  sheet.reserves = [];
};

const applyScheduleShift = (
  sheet: SignupSheet,
  action: string,
  payload: Record<string, unknown>,
): string | null => {
  const value = stringValue(payload, "value", action !== "gonow");
  const delta = value ? parseTimeShift(value) : 0;
  if (delta === null) return "Invalid time shift.";
  if (action === "gonow") {
    sheet.timestamp = Math.floor(Date.now() / 1000) + delta;
    return null;
  }
  if (sheet.timestamp === null) return "The schedule is TBD.";
  sheet.timestamp += delta;
  if (action === "next") clearSignupRoster(sheet);
  return null;
};

const applyOrganizerChange = (
  sheet: SignupSheet,
  member: GuildMember,
): void => {
  sheet.organizerId = member.id;
  sheet.organizerName = member.displayName;
  sheet.organizerAvatarUrl = member.displayAvatarURL({
    extension: "png",
    size: 512,
  });
};

const applyPartySizes = (sheet: SignupSheet, value: unknown): string | null => {
  if (
    !Array.isArray(value) ||
    value.some((size) => !Number.isInteger(size) || (size as number) < 1)
  ) {
    return "partySizes must contain positive integers.";
  }
  const sizes = value as number[];
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const dropped = sheet.slots
    .slice(total)
    .some((slot) => Boolean(slot.signupUserId || slot.signupDisplayName));
  if (dropped) return "Cannot shrink party sizes over occupied slots.";
  sheet.partySizes = sizes;
  sheet.slots = createEmptySlots(sizes).map((empty, index) =>
    sheet.slots[index]
      ? { ...sheet.slots[index]!, number: empty.number }
      : empty,
  );
  return null;
};

const normalizeInstanceTypes = (
  value: unknown,
): SignupSheet["instanceType"] | undefined => {
  if (value === null || typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value;
  }
  return undefined;
};

const applyInstanceType = (
  sheet: SignupSheet,
  value: unknown,
  guildId: string,
): string | null => {
  const normalized = normalizeInstanceTypes(value);
  if (normalized === undefined) {
    return "instanceType must be a string, string array, or null.";
  }
  let types: string[] = [];
  if (normalized !== null) {
    types = Array.isArray(normalized) ? normalized : [normalized];
  }
  const configured =
    DISCORD_SETTINGS.cooldownInstanceTypesByGuild[guildId] ?? [];
  if (types.some((type) => !configured.some(({ name }) => name === type))) {
    return "An instance type is not configured for this guild.";
  }
  const validation = validateInstanceTypeEmbedLimits(
    types,
    sheet.organizerName,
    configured,
  );
  if (validation) return validation;
  sheet.instanceType = normalized ?? null;
  return null;
};

const applySignupSetupChange = (
  sheet: SignupSheet,
  payload: Record<string, unknown>,
  guildId: string,
): string | null => {
  const title = stringValue(payload, "title", false);
  if (title !== undefined) {
    if (!title.trim()) return "The run title cannot be empty.";
    sheet.title = title.trim();
  }
  const timezoneValue = stringValue(payload, "serverTimezone", false);
  if (timezoneValue !== undefined) {
    const timezone = parseServerTimezone(timezoneValue);
    if (timezone === undefined) return "Invalid server timezone.";
    sheet.serverTimezone = timezone;
  }
  if (payload.partySizes !== undefined) {
    const partyError = applyPartySizes(sheet, payload.partySizes);
    if (partyError) return partyError;
  }
  if (payload.instanceType !== undefined) {
    return applyInstanceType(sheet, payload.instanceType, guildId);
  }
  return null;
};

const executeManagedSignupAction = async (
  client: Client,
  operation: BotOperationRequest,
  interaction: ChatInputCommandInteraction,
  existing: SignupSheet,
): Promise<Record<string, unknown>> => {
  const action = operation.action!;
  const payload = asRecord(operation.payload ?? {});
  if (!isUserInRosterOrOrganizer(existing, { id: operation.actor.userId })) {
    const error = new Error(
      "Only the organizer or players on the roster can change the signup sheet.",
    );
    Object.assign(error, { code: "FORBIDDEN" });
    throw error;
  }
  let refreshSchedule = false;
  let notice = "";
  const organizerMember =
    action === "swaporganizer"
      ? await interaction.guild!.members.fetch(
          stringValue(payload, "userId", true)!,
        )
      : null;
  const applyMutation = (sheet: SignupSheet): string | null => {
    assertExpectedRevision(sheet, operation.expectedUpdatedAt);
    if (action === "sdt") {
      const datetime = stringValue(payload, "datetime", true)!.trim();
      const error = applyScheduleDate(sheet, datetime);
      if (error) return error;
      refreshSchedule = true;
      notice = "set the run schedule";
      return null;
    }
    if (action === "postpone" || action === "next" || action === "gonow") {
      const error = applyScheduleShift(sheet, action, payload);
      if (error) return error;
      refreshSchedule = true;
      notice = "updated the run schedule";
      return null;
    }
    if (action === "swaporganizer") {
      applyOrganizerChange(sheet, organizerMember!);
      notice = "changed the organizer";
      return null;
    }
    if (action === "change") {
      const error = applySignupSetupChange(sheet, payload, operation.guildId);
      if (error) return error;
      refreshSchedule = true;
      notice = "changed the party setup";
      return null;
    }
    return `Unsupported signup action "${action}".`;
  };
  const { sheet, error } = await mutateSignupSheet(
    operation.guildId,
    operation.channelId!,
    applyMutation,
  );
  if (error || !sheet) throw new Error(error ?? "Signup sheet not found.");
  await publishUpdatedSheet(
    interaction,
    sheet,
    action,
    operation.actor.displayName,
  );
  if (refreshSchedule) {
    const synthetic = interaction as ChatInputCommandInteraction & {
      lastMessage?: Message;
    };
    await refreshGuildScheduleAfterSignupSave(synthetic);
  }
  if (notice) {
    await sendMessage(interaction.channel!, {
      content: `**${escapeMarkdown(operation.actor.displayName)}** has ${notice}.`,
      allowedMentions: { parse: [] },
    });
  }
  return { sheet, updatedAt: sheetRevision(sheet) };
};

const buildSetupSheet = (operation: BotOperationRequest): SignupSheet => {
  const payload = asRecord(operation.payload ?? {});
  const title = stringValue(payload, "title", true)!.trim();
  const datetime = stringValue(payload, "datetime", true)!.trim();
  const schedule = /^tbd$/i.test(datetime)
    ? null
    : parseNewRunTimestamp(datetime);
  if (!title || (!schedule && !/^tbd$/i.test(datetime))) {
    throw new Error("Use a run title and valid date/time or TBD.");
  }
  if (
    !Array.isArray(payload.partySizes) ||
    payload.partySizes.length === 0 ||
    payload.partySizes.some(
      (size) => !Number.isInteger(size) || (size as number) < 1,
    )
  ) {
    throw new Error("partySizes must contain positive integers.");
  }
  const timezone = parseServerTimezone(
    stringValue(payload, "serverTimezone", false) ?? "",
  );
  if (timezone === undefined) throw new Error("Invalid server timezone.");
  return {
    guildId: operation.guildId,
    channelId: operation.channelId!,
    title,
    organizerId: operation.actor.userId,
    organizerName: operation.actor.displayName,
    organizerAvatarUrl: operation.actor.avatarUrl ?? "",
    partySizes: payload.partySizes as number[],
    slots: createEmptySlots(payload.partySizes as number[]),
    reserves: [],
    notes: typeof payload.notes === "string" ? payload.notes : null,
    thumbnailUrl:
      typeof payload.thumbnailUrl === "string" ? payload.thumbnailUrl : null,
    color: typeof payload.color === "number" ? payload.color : null,
    instanceType: null,
    timestamp: schedule?.timestamp ?? null,
    scheduleTimezone: schedule?.scheduleTimezone ?? null,
    serverTimezone: timezone,
    messageId: null,
  };
};

const executeSignupSetup = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<unknown> => {
  const { interaction } = await getInteractionContext(client, operation);
  const sheet = buildSetupSheet(operation);
  if (!(await createSignupSheet(sheet))) {
    throw new OperationConflictError(
      "A signup sheet already exists. Use the change action.",
    );
  }
  await publishUpdatedSheet(
    interaction,
    sheet,
    "setup",
    operation.actor.displayName,
  );
  await refreshGuildScheduleAfterSignupSave(interaction);
  return { sheet, updatedAt: sheetRevision(sheet) };
};

export const executeSignupOperation = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<unknown> => {
  assertOperationGuildAllowed(operation);
  if (!operation.channelId) throw new Error("channelId is required.");
  if (!operation.action) throw new Error("Signup action is required.");
  if (operation.action === "setup") {
    return executeSignupSetup(client, operation);
  }
  return executeSimpleSignupAction(client, operation);
};

const applyPayoutChannelPatch = async (
  guild: Guild,
  patch: Record<string, unknown>,
  prospective: GuildSettings,
): Promise<void> => {
  if ("payoutSheetChannelId" in patch) {
    const channelId = patch.payoutSheetChannelId;
    if (channelId !== null && typeof channelId !== "string") {
      throw new Error("payoutSheetChannelId must be a string or null.");
    }
    if (channelId === null)
      throw new Error("Clearing the payout channel is not supported safely.");
    const channel = await guild.channels.fetch(channelId);
    if (channel?.type !== ChannelType.GuildForum)
      throw new Error("Select a forum channel.");
    prospective.payoutSheetChannelId = channelId;
  }
};

const validateRoleRestrictedChannels = (
  value: unknown,
): Record<string, string> => {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.values(value).some((entry) => typeof entry !== "string")
  ) {
    throw new Error("roleRestrictedChannels must map channel IDs to role IDs.");
  }
  return value as Record<string, string>;
};

const applySchedulePatchValues = (
  sourcePatch: Record<string, unknown>,
  prospectiveSource: GuildSettings["guildScheduleSource"],
): void => {
  const arrayFields = [
    "categoryIds",
    "excludedChannelIds",
    "scheduleTextChannelIds",
  ] as const;
  for (const field of arrayFields) {
    if (!(field in sourcePatch)) continue;
    const values = sourcePatch[field];
    if (
      !Array.isArray(values) ||
      values.some((value) => typeof value !== "string")
    ) {
      throw new Error(`${field} must be a string array.`);
    }
    prospectiveSource[field] = [...new Set(values as string[])];
  }
  if ("roleRestrictedChannels" in sourcePatch) {
    prospectiveSource.roleRestrictedChannels = validateRoleRestrictedChannels(
      sourcePatch.roleRestrictedChannels,
    );
  }
};

const validateSchedulePatchReferences = async (
  guild: Guild,
  source: GuildSettings["guildScheduleSource"],
): Promise<void> => {
  const [channels, roles] = await Promise.all([
    guild.channels.fetch(),
    guild.roles.fetch(),
  ]);
  for (const id of source.categoryIds) {
    if (channels.get(id)?.type !== ChannelType.GuildCategory) {
      throw new Error(`Invalid tracked category ${id}.`);
    }
  }
  for (const field of [
    "excludedChannelIds",
    "scheduleTextChannelIds",
  ] as const) {
    for (const id of source[field] ?? []) {
      if (channels.get(id)?.type !== ChannelType.GuildText) {
        throw new Error(`Invalid text channel ${id}.`);
      }
    }
  }
  for (const [channelId, roleId] of Object.entries(
    source.roleRestrictedChannels ?? {},
  )) {
    if (
      channels.get(channelId)?.type !== ChannelType.GuildText ||
      !roles.has(roleId)
    ) {
      throw new Error("A role-restricted channel mapping is invalid.");
    }
  }
};

const applyGuildSchedulePatch = async (
  guild: Guild,
  patch: Record<string, unknown>,
  current: GuildSettings,
  prospective: GuildSettings,
): Promise<void> => {
  if (!("guildScheduleSource" in patch)) return;
  const prospectiveSource = structuredClone(current.guildScheduleSource);
  applySchedulePatchValues(
    asRecord(patch.guildScheduleSource),
    prospectiveSource,
  );
  await validateSchedulePatchReferences(guild, prospectiveSource);
  prospective.guildScheduleSource = prospectiveSource;
};

const isValidInstanceType = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const instance = value as Record<string, unknown>;
  return (
    typeof instance.name === "string" &&
    instance.name.trim().length > 0 &&
    Array.isArray(instance.keywords) &&
    instance.keywords.every((keyword) => typeof keyword === "string") &&
    typeof instance.maxAttempts === "number" &&
    Number.isInteger(instance.maxAttempts) &&
    instance.maxAttempts > 0 &&
    typeof instance.emoji === "string" &&
    (!("initials" in instance) || typeof instance.initials === "string")
  );
};

const applyCooldownInstanceTypes = (
  value: unknown,
  prospective: GuildSettings,
): void => {
  if (
    !Array.isArray(value) ||
    value.some((item) => !isValidInstanceType(item))
  ) {
    throw new Error("cooldownInstanceTypes contains invalid instance data.");
  }
  const types = value as GuildSettings["cooldownInstanceTypes"];
  if (new Set(types.map(({ name }) => name)).size !== types.length) {
    throw new Error("Cooldown instance type names must be unique.");
  }
  prospective.cooldownInstanceTypes = types;
};

const applyMultiplierInstanceTypes = (
  value: unknown,
  prospective: GuildSettings,
): void => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("multiplierInstanceTypes must be a string array.");
  }
  const types = value as string[];
  const configured = new Set(
    prospective.cooldownInstanceTypes.map(({ name }) => name),
  );
  if (
    new Set(types).size !== types.length ||
    types.some((name) => !name.trim() || !configured.has(name))
  ) {
    throw new Error("Every multiplier type must be configured.");
  }
  prospective.multiplierInstanceTypes = types;
};

const applyInstanceSettingsPatch = (
  patch: Record<string, unknown>,
  prospective: GuildSettings,
): void => {
  if ("cooldownInstanceTypes" in patch) {
    applyCooldownInstanceTypes(patch.cooldownInstanceTypes, prospective);
  }
  if ("multiplierInstanceTypes" in patch) {
    applyMultiplierInstanceTypes(patch.multiplierInstanceTypes, prospective);
  }
  const configuredNames = new Set(
    prospective.cooldownInstanceTypes.map(({ name }) => name),
  );
  if (
    prospective.multiplierInstanceTypes.some(
      (name) => !configuredNames.has(name),
    )
  ) {
    throw new Error("Every multiplier type must be configured.");
  }
};

const persistGuildSettingsPatch = async (
  operation: BotOperationRequest,
  patch: Record<string, unknown>,
  prospective: GuildSettings,
): Promise<void> => {
  await updateGuildSettings(operation.guildId, (settings) => {
    if ("payoutSheetChannelId" in patch) {
      settings.payoutSheetChannelId = prospective.payoutSheetChannelId;
    }
    if ("guildScheduleSource" in patch) {
      const sourcePatch = asRecord(patch.guildScheduleSource);
      for (const field of [
        "categoryIds",
        "excludedChannelIds",
        "scheduleTextChannelIds",
        "roleRestrictedChannels",
      ] as const) {
        if (field in sourcePatch) {
          Object.assign(settings.guildScheduleSource, {
            [field]: structuredClone(prospective.guildScheduleSource[field]),
          });
        }
      }
    }
    if ("cooldownInstanceTypes" in patch) {
      settings.cooldownInstanceTypes = prospective.cooldownInstanceTypes;
    }
    if ("multiplierInstanceTypes" in patch) {
      settings.multiplierInstanceTypes = prospective.multiplierInstanceTypes;
    }
  });
};

const publishNewScheduleChannels = async (
  guild: Guild,
  operation: BotOperationRequest,
  current: GuildSettings,
  prospective: GuildSettings,
): Promise<void> => {
  if (
    JSON.stringify(prospective.guildScheduleSource) !==
    JSON.stringify(current.guildScheduleSource)
  ) {
    const updatedSource = prospective.guildScheduleSource;
    const previousScheduleChannels = new Set(
      current.guildScheduleSource.scheduleTextChannelIds,
    );
    const added = updatedSource.scheduleTextChannelIds.filter(
      (id) => !previousScheduleChannels.has(id),
    );
    if (added.length) {
      await publishGuildScheduleAnnouncement(
        guild,
        added,
        updatedSource.categoryIds,
        (updatedSource.excludedChannelIds ?? []).filter(
          (id) => !updatedSource!.roleRestrictedChannels?.[id],
        ),
        updatedSource.roleRestrictedChannels,
        {
          userId: operation.actor.userId,
          username: operation.actor.username,
          discordTag: operation.actor.username,
          displayName: operation.actor.displayName,
          userAvatarUrl: operation.actor.avatarUrl ?? "",
          guildId: guild.id,
          guildName: guild.name,
          guildIconUrl: guild.iconURL(),
        },
      );
    }
  }
};

export const executeGuildSettingsOperation = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<unknown> => {
  assertOperationGuildAllowed(operation);
  const guild = await client.guilds.fetch(operation.guildId);
  const member = await guild.members.fetch(operation.actor.userId);
  if (
    member.id !== guild.ownerId &&
    !member.permissions.has(PermissionFlagsBits.Administrator)
  ) {
    const error = new Error("Administrator permission is required.");
    Object.assign(error, { code: "FORBIDDEN" });
    throw error;
  }
  const patch = asRecord(operation.payload);
  const current = await getGuildSettings(operation.guildId);
  if (!current) throw new Error("Guild settings are not initialized.");
  const prospective = structuredClone(current);
  await applyPayoutChannelPatch(guild, patch, prospective);
  await applyGuildSchedulePatch(guild, patch, current, prospective);
  applyInstanceSettingsPatch(patch, prospective);
  const previousScheduleChannels = new Set(
    current.guildScheduleSource.scheduleTextChannelIds,
  );
  for (const channelId of prospective.guildScheduleSource
    .scheduleTextChannelIds) {
    if (previousScheduleChannels.has(channelId)) continue;
    const channel = await guild.channels.fetch(channelId);
    if (!channel?.isTextBased()) {
      throw new Error(`Invalid text channel ${channelId}.`);
    }
    await assertMemberCanWriteChannel(
      guild,
      operation.actor.userId,
      channel as TextBasedChannel,
    );
  }
  await persistGuildSettingsPatch(operation, patch, prospective);
  await publishNewScheduleChannels(guild, operation, current, prospective);
  return { guildId: operation.guildId, updated: Object.keys(patch) };
};

export const validateBotOperationActor = (
  operation: BotOperationRequest,
): void => {
  if (
    !operation.actor?.userId ||
    !operation.actor.username ||
    !operation.actor.displayName ||
    typeof operation.actor.permissions !== "string"
  ) {
    throw new Error("A complete web actor is required.");
  }
};
