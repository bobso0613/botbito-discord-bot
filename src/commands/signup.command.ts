import { createHash } from "node:crypto";
import {
  ApplicationIntegrationType,
  type AutocompleteInteraction,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type SlashCommandOptionsOnlyBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  DISCORD_SETTINGS,
  SIGNUP_GUILD_IDS,
} from "../config/discord-settings.js";
import { COOLDOWN_INSTANCE_TYPES } from "../constants/cooldowns.js";
import { refreshGuildScheduleAfterSignupSave } from "../services/guild-schedule-announcement.service.js";
import {
  MAX_DISCORD_MESSAGE_LENGTH,
  INSTANCE_TYPE_NONE_VALUE,
  MAX_INSTANCE_TYPES,
  MAX_PING_MESSAGE_LENGTH,
} from "../constants/signup.js";
import {
  executeAdd,
  executeCharNote,
  executeRemove,
  executeRemoveCharNote,
  executeRemoveTbc,
  executeSwap,
  executeTbc,
  executeWhen,
  getSheet,
  replyMissing,
  sendSignupNotice,
  signupSheetKey,
  update,
} from "../services/signup-actions.service.js";
import {
  buildRosterPromptButtons,
  pendingNoteUsers,
  pendingRosterUsers,
  pendingSetupDrafts,
  pendingSetupSnapshots,
  showSetup,
} from "../services/signup-setup.service.js";
import { getSignupSheet } from "../services/signup-sheet.service.js";
import type { Command } from "../types/command.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import { logger } from "../utils/logger.js";
import {
  getInvokingUserSlot,
  getRosterPrompt,
  isUserInRosterOrOrganizer,
  parseNewRunTimestamp,
  parseServerTimezone,
  parseTimeShift,
  validateInstanceTypeEmbedLimits,
} from "../utils/signup-sheet.js";

const INSTANCE_TYPE_AUTOCOMPLETE_HASH_LENGTH = 10;

const getInstanceTypeAutocompleteToken = (name: string): string =>
  `~${createHash("sha256")
    .update(name)
    .digest("hex")
    .slice(0, INSTANCE_TYPE_AUTOCOMPLETE_HASH_LENGTH)}`;

const resolveInstanceTypeAutocompleteValue = (
  value: string,
  instanceTypes: readonly { name: string }[],
): string => {
  if (!/^~[a-f\d]{10}$/.test(value)) return value;
  const matches = instanceTypes.filter(
    (type) => getInstanceTypeAutocompleteToken(type.name) === value,
  );
  return matches.length === 1 ? matches[0]!.name : value;
};

// Re-export constants, action handlers, setup handlers, and button handlers
export * from "../constants/signup.js";
export * from "../services/signup-actions.service.js";
export * from "../services/signup-setup.service.js";
export * from "./signup-buttons.js";

const restrictToGuild = (command: Command): Command => ({
  ...command,
  guildIds: SIGNUP_GUILD_IDS,
  requiresGuildScheduleSettings: true,
  data: command.data
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
  execute: async (interaction) => {
    if (!interaction.guildId) {
      await interaction.reply({
        content: "Signup sheets can only be used in a server text channel.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await command.execute(interaction);
  },
});

const setupCommand = (name: "newrun", description: string): Command => ({
  data: new SlashCommandBuilder().setName(name).setDescription(description),
  execute: async (interaction) => {
    const existingSheet = await getSheet(interaction);
    if (existingSheet) {
      await interaction.reply({
        content:
          "A signup sheet already exists in this text channel. Use `/change all` to update it.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await showSetup(interaction);
  },
});
const positionOption = (builder: SlashCommandBuilder): SlashCommandBuilder =>
  builder.addStringOption((option) =>
    option
      .setName("position")
      .setDescription(
        "Slot number(s) comma-separated, or reserve (blank removes all your signups)",
      )
      .setRequired(false),
  ) as unknown as SlashCommandBuilder;

const formatScheduleNotice = (timestamp: number | null): string =>
  timestamp === null ? "TBD" : `<t:${timestamp}:F> (<t:${timestamp}:R>)`;

const formatInvokerName = (interaction: ChatInputCommandInteraction): string =>
  `**${interaction.user.displayName}**`;

const addSignupOptions = (
  builder: SlashCommandOptionsOnlyBuilder,
): SlashCommandBuilder =>
  builder
    .addStringOption((option) =>
      option
        .setName("char")
        .setDescription("Character name")
        .setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName("tbc")
        .setDescription("Mark the signup as TBC")
        .setRequired(false),
    ) as SlashCommandBuilder;

type PingContentFormatter = (recipientMentions: string) => string;

const getPingRecipientIds = (sheet: SignupSheet, which: string): string[] => {
  const partyMatch = /^party-(\d+)$/.exec(which);
  if (partyMatch) {
    const partyIndex = Number(partyMatch[1]) - 1;
    if (partyIndex < 0 || partyIndex >= sheet.partySizes.length) return [];
    const partySize = sheet.partySizes[partyIndex];
    if (partySize === undefined) return [];
    const partyStart = sheet.partySizes
      .slice(0, partyIndex)
      .reduce((total, size) => total + size, 0);
    const partySlots = sheet.slots.slice(partyStart, partyStart + partySize);
    return [
      ...new Set(
        partySlots.flatMap((slot) =>
          slot.signupUserId ? [slot.signupUserId] : [],
        ),
      ),
    ];
  }

  const mainIds = sheet.slots.flatMap((slot) =>
    slot.signupUserId ? [slot.signupUserId] : [],
  );
  const reserveIds = sheet.reserves.map((reserve) => reserve.userId);
  const tbcIds = [
    ...sheet.slots.flatMap((slot) =>
      slot.signupUserId && slot.isTbc ? [slot.signupUserId] : [],
    ),
    ...sheet.reserves.flatMap((reserve) =>
      reserve.isTbc ? [reserve.userId] : [],
    ),
  ];
  return [
    ...new Set([
      ...(which === "main" || which === "all" ? mainIds : []),
      ...(which === "reserves" || which === "all" ? reserveIds : []),
      ...(which === "tbc" ? tbcIds : []),
    ]),
  ];
};

const buildChannelPingContents = (
  ids: readonly string[],
  formatPingContent: PingContentFormatter,
): string[] => {
  const mentionChunks: string[][] = [[]];
  for (const id of ids) {
    const currentChunk = mentionChunks.at(-1)!;
    const candidate = [...currentChunk, id]
      .map((mentionId) => `<@${mentionId}>`)
      .join(" ");
    if (
      currentChunk.length > 0 &&
      formatPingContent(candidate).length > MAX_DISCORD_MESSAGE_LENGTH
    ) {
      mentionChunks.push([id]);
    } else {
      currentChunk.push(id);
    }
  }
  return mentionChunks.map((chunk) =>
    formatPingContent(chunk.map((id) => `<@${id}>`).join(" ")),
  );
};

const sendChannelPing = async (
  interaction: ChatInputCommandInteraction,
  ids: readonly string[],
  formatPingContent: PingContentFormatter,
): Promise<void> => {
  const [firstContent, ...followUpContents] = buildChannelPingContents(
    ids,
    formatPingContent,
  );
  await interaction.reply({ content: firstContent! });
  await Promise.all(
    followUpContents.map((content) => interaction.followUp({ content })),
  );
};

const sendDirectMessagePing = async (
  interaction: ChatInputCommandInteraction,
  sheet: SignupSheet,
  ids: readonly string[],
  formatPingContent: PingContentFormatter,
): Promise<void> => {
  await interaction.deferReply();
  const failedUserIds = (
    await Promise.all(
      ids.map(async (id) => {
        try {
          const user = await interaction.client.users.fetch(id);
          await user.send({ content: formatPingContent(`<@${id}>`) });
          return null;
        } catch (error) {
          logger.warn(`Could not send signup ping DM to ${id}:`, error);
          return id;
        }
      }),
    )
  ).filter((id): id is string => id !== null);
  const displayNamesById = new Map<string, string>();
  for (const slot of sheet.slots) {
    if (slot.signupUserId) {
      displayNamesById.set(
        slot.signupUserId,
        slot.signupDisplayName ?? slot.signupUserId,
      );
    }
  }
  for (const reserve of sheet.reserves) {
    displayNamesById.set(reserve.userId, reserve.displayName);
  }
  const failedNames = failedUserIds.map((id) => displayNamesById.get(id) ?? id);
  const failureNotice = failedNames.length
    ? `\nI cannot ping ${failedNames.join(", ")}`
    : "";
  await interaction.editReply({
    content: `Sent ping through DM${failureNotice}`.slice(
      0,
      MAX_DISCORD_MESSAGE_LENGTH,
    ),
    allowedMentions: { parse: [] },
  });
};

const signupCommandDefinitions: Command[] = [
  setupCommand("newrun", "Create a signup sheet in this channel"),
  {
    data: new SlashCommandBuilder()
      .setName("change")
      .setDescription("Change a role or the complete party setup")
      .addSubcommand((subcommand) =>
        subcommand
          .setName("position")
          .setDescription("Change a slot role without removing its signup")
          .addStringOption((option) =>
            option
              .setName("value")
              .setDescription("New role")
              .setRequired(true),
          )
          .addIntegerOption((option) =>
            option
              .setName("position")
              .setDescription("Slot number")
              .setRequired(false),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName("all")
          .setDescription("Change the complete party setup"),
      )
      .addSubcommand((subcommand) =>
        subcommand.setName("roster").setDescription("Change only the roster"),
      ) as unknown as SlashCommandBuilder,
    execute: async (interaction) => {
      const sheet = await getSheet(interaction);
      if (!sheet) {
        await replyMissing(interaction);
        return;
      }
      if (!isUserInRosterOrOrganizer(sheet, interaction.user)) {
        await interaction.reply({
          content:
            "Only the organizer or players on the roster can change the signup sheet.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const subcommand = interaction.options.getSubcommand();
      if (subcommand === "all") {
        await showSetup(interaction, sheet);
        return;
      }
      if (subcommand === "roster") {
        const key = signupSheetKey(
          interaction.guildId!,
          interaction.channelId!,
        );
        pendingSetupSnapshots.set(key, structuredClone(sheet));
        pendingSetupDrafts.set(key, structuredClone(sheet));
        pendingRosterUsers.set(key, interaction.user.id);
        await interaction.reply({
          content: getRosterPrompt(sheet.slots, sheet.partySizes),
          components: [buildRosterPromptButtons()],
        });
        return;
      }
      const position = interaction.options.getInteger("position");
      const slot = position
        ? sheet.slots.find((candidate) => candidate.number === position)
        : getInvokingUserSlot(sheet, interaction.user.id);
      if (!slot) {
        await interaction.reply({
          content: "That slot does not exist.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await update(interaction, (s) => {
        const targetSlot = position
          ? s.slots.find((candidate) => candidate.number === position)
          : getInvokingUserSlot(s, interaction.user.id);
        if (!targetSlot) return "That slot does not exist.";
        targetSlot.role = interaction.options.getString("value", true);
        return null;
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("name")
      .setDescription("Set the run title")
      .addStringOption((o) =>
        o.setName("input").setDescription("Run name").setRequired(true),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      const updatedSheet = await update(i, (s) => {
        s.title = i.options.getString("input", true);
        return null;
      });
      if (updatedSheet)
        await sendSignupNotice(
          i,
          `${formatInvokerName(i)} has set the run name to **${updatedSheet.title}**.`,
        );
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("note")
      .setDescription("Edit important notes"),
    execute: async (i) => {
      const sheet = await getSheet(i);
      if (!sheet) {
        await replyMissing(i);
        return;
      }
      pendingNoteUsers.set(signupSheetKey(i.guildId!, i.channelId!), i.user.id);
      await i.reply({
        content: `Current notes:\n\`\`\`\n${sheet.notes?.trim() || "None"}\n\`\`\`\nSend your updated notes as your next message in this channel, or type \`remove\` to clear them.`,
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("setpic")
      .setDescription("Set the sheet thumbnail")
      .addStringOption((o) =>
        o.setName("url").setDescription("Image URL").setRequired(true),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await update(i, (s) => {
        const url = i.options.getString("url", true);
        if (!/^https?:\/\//i.test(url)) return "Provide an http(s) image URL.";
        s.thumbnailUrl = url;
        return null;
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("color")
      .setDescription("Set the embed color")
      .addStringOption((o) =>
        o
          .setName("hexcodecolor")
          .setDescription("Hex color, e.g. #00b0f4")
          .setRequired(true),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await update(i, (s) => {
        const value = i.options
          .getString("hexcodecolor", true)
          .replace(/^#/, "");
        if (!/^[\da-f]{6}$/i.test(value))
          return "Provide a six-digit hex color, e.g. `#00b0f4`.";
        s.color = Number.parseInt(value, 16);
        return null;
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("setservertimezone")
      .setDescription("Set the server timezone")
      .addStringOption((o) =>
        o
          .setName("timezone")
          .setDescription("GMT, GMT+8, GMT-5, etc.")
          .setRequired(true),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await update(i, (s) => {
        const timezone = parseServerTimezone(
          i.options.getString("timezone", true),
        );
        if (timezone === undefined)
          return "Use a server timezone such as `GMT`, `GMT+8`, or `GMT-5`.";
        s.serverTimezone = timezone;
        return null;
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("setinstancetype")
      .setDescription("Set the instance types for this run")
      .addStringOption((o) =>
        o
          .setName("type")
          .setDescription("Instance types, separated by commas, or None")
          .setRequired(true)
          .setMaxLength(100)
          .setAutocomplete(true),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await update(i, (s) => {
        const type = i.options.getString("type", true);
        const configuredTypes = i.guildId
          ? (DISCORD_SETTINGS.cooldownInstanceTypesByGuild[i.guildId] ??
            COOLDOWN_INSTANCE_TYPES)
          : COOLDOWN_INSTANCE_TYPES;
        const types = [
          ...new Set(
            type
              .split(",")
              .map((value) => value.trim())
              .filter(Boolean)
              .map((value) =>
                resolveInstanceTypeAutocompleteValue(value, configuredTypes),
              ),
          ),
        ];
        const isNone =
          types.length === 1 &&
          types[0]?.toLowerCase() === INSTANCE_TYPE_NONE_VALUE;
        if (types.length > MAX_INSTANCE_TYPES) {
          return `Select at most ${MAX_INSTANCE_TYPES} instance types.`;
        }
        if (
          !isNone &&
          (types.length === 0 ||
            types.some(
              (name) =>
                !configuredTypes.some(
                  (instanceType) => instanceType.name === name,
                ),
            ))
        ) {
          return "That instance type is not configured for this guild.";
        }
        const embedLimitError = isNone
          ? null
          : validateInstanceTypeEmbedLimits(
              types,
              s.organizerName,
              configuredTypes,
            );
        if (embedLimitError) return embedLimitError;
        if (isNone) s.instanceType = null;
        else s.instanceType = types.length > 1 ? types : types[0];
        return null;
      });
    },
  },
  {
    data: addSignupOptions(
      new SlashCommandBuilder()
        .setName("add")
        .setDescription("Sign up for a slot or reserve")
        .addStringOption((option) =>
          option
            .setName("input")
            .setDescription(
              "Slot number(s), `random`, or `reserve`, optionally followed by @user",
            )
            .setRequired(true),
        ),
    ),
    execute: async (interaction) => {
      await executeAdd(
        interaction,
        interaction.options.getString("input", true),
        {
          char: interaction.options.getString("char"),
          tbc: interaction.options.getBoolean("tbc") ?? false,
        },
      );
    },
  },
  {
    data: addSignupOptions(
      new SlashCommandBuilder()
        .setName("a")
        .setDescription("Alias for add")
        .addStringOption((option) =>
          option
            .setName("input")
            .setDescription(
              "Slot number(s), `random`, or `reserve`, optionally followed by @user",
            )
            .setRequired(true),
        ),
    ),
    execute: (i) =>
      signupCommands.find((c) => c.data.name === "add")!.execute(i),
  },
  {
    data: positionOption(
      new SlashCommandBuilder()
        .setName("remove")
        .setDescription("Remove a signup or reserve"),
    ),
    execute: async (i) => {
      await executeRemove(i, i.options.getString("position"));
    },
  },
  {
    data: positionOption(
      new SlashCommandBuilder().setName("r").setDescription("Alias for remove"),
    ),
    execute: (i) =>
      signupCommands.find((c) => c.data.name === "remove")!.execute(i),
  },
  {
    data: new SlashCommandBuilder()
      .setName("clear")
      .setDescription("Clear the roster, schedule, or both")
      .addStringOption((o) =>
        o
          .setName("which")
          .setDescription("What to clear")
          .setRequired(true)
          .addChoices(
            { name: "Roster", value: "roster" },
            { name: "Schedule", value: "schedule" },
            { name: "All", value: "all" },
          ),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await update(i, (s) => {
        const which = i.options.getString("which", true);
        if (which === "roster" || which === "all") {
          for (const slot of s.slots) {
            slot.signupUserId = null;
            slot.signupDisplayName = null;
            slot.charNote = null;
            slot.isTbc = false;
          }
          s.reserves = [];
        }
        if (which === "schedule" || which === "all") {
          s.timestamp = null;
          s.scheduleTimezone = null;
        }
        return null;
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("c")
      .setDescription("Alias for clear")
      .addStringOption((o) =>
        o
          .setName("which")
          .setDescription("What to clear")
          .setRequired(true)
          .addChoices(
            { name: "Roster", value: "roster" },
            { name: "Schedule", value: "schedule" },
            { name: "All", value: "all" },
          ),
      ) as SlashCommandBuilder,
    execute: (i) =>
      signupCommands.find((c) => c.data.name === "clear")!.execute(i),
  },
  {
    data: new SlashCommandBuilder()
      .setName("swap")
      .setDescription("Join a slot or swap two slots")
      .addStringOption((o) =>
        o
          .setName("first")
          .setDescription("Your or first slot number, or reserve")
          .setRequired(true),
      )
      .addStringOption((o) =>
        o
          .setName("second")
          .setDescription("Second slot number, random, or reserve"),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await executeSwap(
        i,
        i.options.getString("first", true),
        i.options.getString("second"),
      );
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("charnote")
      .setDescription("Set a character note")
      .addStringOption((o) =>
        o.setName("note").setDescription("Character note").setRequired(true),
      )
      .addIntegerOption((o) =>
        o.setName("position").setDescription("Slot").setRequired(false),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await executeCharNote(
        i,
        i.options.getString("note", true),
        i.options.getInteger("position"),
      );
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("char")
      .setDescription("Alias for charnote")
      .addStringOption((o) =>
        o.setName("note").setDescription("Character note").setRequired(true),
      )
      .addIntegerOption((o) =>
        o.setName("position").setDescription("Slot").setRequired(false),
      ) as SlashCommandBuilder,
    execute: (i) =>
      signupCommands.find((c) => c.data.name === "charnote")!.execute(i),
  },
  {
    data: new SlashCommandBuilder()
      .setName("removecharnote")
      .setDescription("Remove character notes")
      .addStringOption((o) =>
        o
          .setName("input")
          .setDescription(
            "Slot number(s) comma-separated (blank removes all your character notes)",
          )
          .setRequired(false),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await executeRemoveCharNote(i, i.options.getString("input"));
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("rc")
      .setDescription("Alias for removecharnote")
      .addStringOption((o) =>
        o
          .setName("input")
          .setDescription(
            "Slot number(s) comma-separated (blank removes all your character notes)",
          )
          .setRequired(false),
      ) as SlashCommandBuilder,
    execute: (i) =>
      signupCommands.find((c) => c.data.name === "removecharnote")!.execute(i),
  },
  {
    data: new SlashCommandBuilder()
      .setName("tbc")
      .setDescription("Mark slots or yourself as To Be Confirmed (TBC)")
      .addStringOption((o) =>
        o
          .setName("input")
          .setDescription(
            "Slot number(s) comma-separated (blank toggles your own TBC status)",
          )
          .setRequired(false),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await executeTbc(i, i.options.getString("input"));
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("removetbc")
      .setDescription("Remove TBC markings from slots or yourself")
      .addStringOption((o) =>
        o
          .setName("input")
          .setDescription(
            "Slot number(s) comma-separated (blank removes your own TBC status)",
          )
          .setRequired(false),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      await executeRemoveTbc(i, i.options.getString("input"));
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("rtbc")
      .setDescription("Alias for removetbc")
      .addStringOption((o) =>
        o
          .setName("input")
          .setDescription(
            "Slot number(s) comma-separated (blank removes your own TBC status)",
          )
          .setRequired(false),
      ) as SlashCommandBuilder,
    execute: (i) =>
      signupCommands.find((c) => c.data.name === "removetbc")!.execute(i),
  },
  ...["postpone", "next"].map((name) => ({
    data: new SlashCommandBuilder()
      .setName(name)
      .setDescription(`${name} the run`)
      .addStringOption((o) =>
        o
          .setName("value")
          .setDescription("For example: next week, last hour, or 1.5 days")
          .setRequired(true),
      ) as SlashCommandBuilder,
    execute: async (i: ChatInputCommandInteraction) => {
      const updatedSheet = await update(i, (s) => {
        const delta = parseTimeShift(i.options.getString("value", true));
        if (delta === null)
          return "Use `next`, `last`, or a number in 0.5 increments followed by minutes, hours, days, weeks, or months.";
        if (s.timestamp === null)
          return "The schedule is TBD. Set a date first with `/sdt`.";
        s.timestamp += delta;
        if (name === "next")
          for (const slot of s.slots) {
            slot.signupUserId = null;
            slot.signupDisplayName = null;
            slot.charNote = null;
            slot.isTbc = false;
          }
        if (name === "next") s.reserves = [];
        return null;
      });
      if (updatedSheet) {
        await refreshGuildScheduleAfterSignupSave(i);
        await sendSignupNotice(
          i,
          `${formatInvokerName(i)} has set the run schedule to ${formatScheduleNotice(updatedSheet.timestamp)}.`,
        );
      }
    },
  })),
  {
    data: new SlashCommandBuilder()
      .setName("gonow")
      .setDescription("Set the run to now, optionally offset by a duration")
      .addStringOption((o) =>
        o
          .setName("value")
          .setDescription("For example: next week, last hour, or 1.5 days"),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      const updatedSheet = await update(i, (s) => {
        const value = i.options.getString("value");
        const delta = value ? parseTimeShift(value) : 0;
        if (delta === null)
          return "Use `next`, `last`, or a number in 0.5 increments followed by minutes, hours, days, weeks, or months.";
        s.timestamp = Math.floor(Date.now() / 1000) + delta;
        return null;
      });
      if (updatedSheet) {
        await refreshGuildScheduleAfterSignupSave(i);
        await sendSignupNotice(
          i,
          `${formatInvokerName(i)} has set the run schedule to ${formatScheduleNotice(updatedSheet.timestamp)}.`,
        );
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("sdt")
      .setDescription("Set date and time")
      .addStringOption((o) =>
        o
          .setName("datetime")
          .setDescription("Date/time, e.g. 10/09 20:00 GMT+8, or TBD")
          .setRequired(true),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      const updatedSheet = await update(i, (s) => {
        const datetimeValue = i.options.getString("datetime", true).trim();
        if (/^tbd$/i.test(datetimeValue)) {
          s.timestamp = null;
          s.scheduleTimezone = null;
          return null;
        }
        const schedule = parseNewRunTimestamp(datetimeValue);
        if (!schedule)
          return "Use date/time format `DD/MM HH:MM GMT+8`, or `TBD`.";
        s.timestamp = schedule.timestamp;
        s.scheduleTimezone = schedule.scheduleTimezone;
        return null;
      });
      if (updatedSheet) {
        await refreshGuildScheduleAfterSignupSave(i);
        await sendSignupNotice(
          i,
          `${formatInvokerName(i)} has set the run schedule to ${formatScheduleNotice(updatedSheet.timestamp)}.`,
        );
      }
    },
  },
  ...["last", "s", "show"].map((name) => ({
    data: new SlashCommandBuilder()
      .setName(name)
      .setDescription(
        "Show this channel's signup sheet",
      ) as SlashCommandBuilder,
    execute: async (interaction: ChatInputCommandInteraction) => {
      await interaction.deferReply();
      await update(interaction, () => null);
    },
  })),

  {
    data: new SlashCommandBuilder()
      .setName("when")
      .setDescription("Show the run time"),
    execute: async (i) => {
      await executeWhen(i);
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("ping")
      .setDescription("Ping signed-up players")
      .addStringOption((o) =>
        o
          .setName("message")
          .setDescription("Message")
          .setRequired(true)
          .setMaxLength(MAX_PING_MESSAGE_LENGTH),
      )
      .addStringOption((o) =>
        o
          .setName("which")
          .setDescription("Who to ping")
          .setRequired(false)
          .setAutocomplete(true),
      )
      .addStringOption((o) =>
        o
          .setName("where")
          .setDescription("Where to send the ping")
          .setRequired(false)
          .addChoices(
            { name: "Channel", value: "channel" },
            { name: "Direct Message", value: "dm" },
          ),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      const s = await getSheet(i);
      if (!s) {
        await replyMissing(i);
        return;
      }
      const which = i.options.getString("which") ?? "main";
      const where = i.options.getString("where") ?? "channel";
      const partyMatch = /^party-(\d+)$/.exec(which);
      const whichLabels: Record<string, string> = {
        main: "Main Roster",
        reserves: "Reserves",
        tbc: "TBC",
        all: "All",
      };
      const partyNumber = partyMatch ? Number(partyMatch[1]) : 0;
      let whichLabel = Object.hasOwn(whichLabels, which)
        ? whichLabels[which]
        : undefined;
      if (
        partyMatch &&
        which === `party-${partyNumber}` &&
        partyNumber >= 1 &&
        partyNumber <= s.partySizes.length
      ) {
        whichLabel = `Party ${partyNumber}`;
      }
      if (!whichLabel) {
        await i.reply({
          content: "Select a valid ping target from the suggested choices.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const ids = getPingRecipientIds(s, which);
      const message = i.options.getString("message", true);
      if (ids.length === 0) {
        await i.reply({
          content: `There are no ${whichLabel} users to ping.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const dmDetails =
        where === "dm"
          ? ` | in <#${s.channelId}> | ${formatScheduleNotice(s.timestamp)}`
          : "";
      const formatPingContent: PingContentFormatter = (recipientMentions) =>
        where === "dm"
          ? `-# 🔔Ping from **${i.user.displayName}** re: **${s.title}**:\n\n${message}\n\n${recipientMentions}\n-# ping to **${whichLabel}**${dmDetails}`
          : `-# 🔔Ping from **${i.user.displayName}**:\n\n${message}\n\n${recipientMentions}\n-# ping to **${whichLabel}** | re: **${s.title}**`;
      if (where === "dm") {
        await sendDirectMessagePing(i, s, ids, formatPingContent);
        return;
      }
      await sendChannelPing(i, ids, formatPingContent);
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("swaporganizer")
      .setDescription("Change the organizer")
      .addUserOption((o) =>
        o.setName("user").setDescription("New organizer").setRequired(true),
      ) as SlashCommandBuilder,
    execute: async (i) => {
      const user = i.options.getUser("user", true);
      const updatedSheet = await update(i, (s) => {
        s.organizerId = user.id;
        s.organizerName = user.displayName;
        s.organizerAvatarUrl = user.displayAvatarURL({
          extension: "png",
          size: 512,
        });
        return null;
      });
      if (updatedSheet)
        await sendSignupNotice(
          i,
          `<@${user.id}>, you have been set as this run's organizer by ${formatInvokerName(i)}.`,
        );
    },
  },
];

export const handlePingAutocomplete = async (
  interaction: AutocompleteInteraction,
): Promise<void> => {
  const sheet =
    interaction.guildId && interaction.channelId
      ? await getSignupSheet(interaction.guildId, interaction.channelId)
      : null;
  const focused = interaction.options.getFocused().trim().toLowerCase();
  const choices = [
    { name: "Main Roster", value: "main" },
    { name: "Reserves", value: "reserves" },
    { name: "TBC", value: "tbc" },
    ...Array.from({ length: sheet?.partySizes.length ?? 0 }, (_, index) => ({
      name: `Party ${index + 1}`,
      value: `party-${index + 1}`,
    })),
    { name: "All", value: "all" },
  ];
  await interaction.respond(
    choices
      .filter((choice) => choice.name.toLowerCase().includes(focused))
      .slice(0, 25),
  );
};

/** Responds with compact autocomplete values for configured instance types. */
export const handleSetInstanceTypeAutocomplete = async (
  interaction: AutocompleteInteraction,
): Promise<void> => {
  const source = interaction.guildId
    ? DISCORD_SETTINGS.cooldownInstanceTypesByGuild[interaction.guildId]
    : undefined;
  const input = interaction.options.getFocused();
  const parts = input.split(",");
  const focused = (parts.pop() ?? "").trim().toLowerCase();
  const prefix = parts.map((part) => part.trim()).filter(Boolean);
  const instanceTypes = source ?? COOLDOWN_INSTANCE_TYPES;
  const prefixNames = prefix.map((part) =>
    resolveInstanceTypeAutocompleteValue(part, instanceTypes),
  );
  const prefixValues = prefix.map((part, index) => {
    const prefixType = instanceTypes.find(
      (type) => type.name === prefixNames[index],
    );
    return prefixType
      ? getInstanceTypeAutocompleteToken(prefixType.name)
      : part;
  });
  const tokenCounts = new Map<string, number>();
  for (const type of instanceTypes) {
    const token = getInstanceTypeAutocompleteToken(type.name);
    tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
  }
  await interaction.respond(
    prefix.length >= MAX_INSTANCE_TYPES
      ? []
      : [
          ...(prefix.length === 0
            ? [{ name: "None", value: INSTANCE_TYPE_NONE_VALUE }]
            : []),
          ...instanceTypes
            .flatMap((type) =>
              type.name !== "Others" &&
              !prefixNames.includes(type.name) &&
              type.name.toLowerCase().includes(focused) &&
              tokenCounts.get(getInstanceTypeAutocompleteToken(type.name)) === 1
                ? [
                    {
                      name: [...prefixNames, type.name]
                        .join(", ")
                        .slice(0, 100),
                      value: [
                        ...prefixValues,
                        getInstanceTypeAutocompleteToken(type.name),
                      ].join(", "),
                    },
                  ]
                : [],
            )
            .slice(0, 24)
            .filter((choice) => choice.value.length <= 100),
        ],
  );
};

/**
 * Signup-sheet commands. `/ping` accepts up to `MAX_PING_MESSAGE_LENGTH`
 * characters and defaults to the Main Roster in-channel. Direct Messages are
 * sent once per unique participant after the interaction is acknowledged.
 */
export const signupCommands: Command[] =
  signupCommandDefinitions.map(restrictToGuild);
