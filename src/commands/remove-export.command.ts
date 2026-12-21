import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  escapeMarkdown,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  DISCORD_SETTINGS,
  PAYOUT_GUILD_IDS,
} from "../config/discord-settings.js";
import { getSharePost, canEditShare } from "./payout-thread.command.js";
import {
  getSignupExportOrganizerId,
  withSignupExportHistory,
} from "../services/signup-export.service.js";
import { getGuildSignupSheets } from "../services/signup-sheet.service.js";
import {
  PayoutSheetNoWriteAttemptError,
  queuePayoutSheetOperation,
  removePayoutExportColumn,
} from "../services/payout-sheet-export.service.js";
import {
  buildExportIdentifierFromRunKey,
  getExportRunKey,
} from "../utils/signup-export.js";
import type { Command } from "../types/command.js";
import type { SignupExportHistoryEntry } from "../types/signup-export.js";
import { logger } from "../utils/logger.js";

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const requireEditor = async (
  interaction: ChatInputCommandInteraction,
  threadId: string,
): Promise<void> => {
  const organizerId = await getSignupExportOrganizerId(
    interaction.guildId!,
    threadId,
  );
  if (
    !canEditShare(
      organizerId,
      interaction.user.id,
      interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ??
        false,
    )
  ) {
    throw new Error(
      "Only the original organizer or a member with Manage Server permission can remove this payout.",
    );
  }
};

const confirmRemoval = async (
  interaction: ChatInputCommandInteraction,
): Promise<boolean> => {
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("remove-export-yes")
      .setLabel("Yes")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId("remove-export-no")
      .setLabel("No")
      .setStyle(ButtonStyle.Secondary),
  );
  const prompt = await interaction.editReply({
    content:
      "Remove this pending payout thread and its Export ID column? This is final and irrevocable.",
    components: [buttons],
  });
  let confirmation;
  try {
    confirmation = await prompt.awaitMessageComponent({
      componentType: ComponentType.Button,
      filter: (button) =>
        button.user.id === interaction.user.id &&
        ["remove-export-yes", "remove-export-no"].includes(button.customId),
      time: 60_000,
    });
  } catch (error) {
    logger.warn("Export removal confirmation failed:", error);
    await interaction.editReply({
      content: "Removal confirmation expired; nothing was removed.",
      components: [],
    });
    return false;
  }
  await confirmation.deferUpdate();
  if (confirmation.customId === "remove-export-no") {
    await interaction.editReply({
      content: "Removal cancelled; nothing was removed.",
      components: [],
    });
    return false;
  }
  return true;
};

const findSignupChannelId = async (
  guildId: string,
  historyKey: string,
  entry: SignupExportHistoryEntry,
): Promise<string | undefined> => {
  if (entry.signupChannelId) return entry.signupChannelId;
  try {
    const sheets = await getGuildSignupSheets(guildId);
    const baseKey = JSON.parse(historyKey) as string[];
    const candidates = Object.values(sheets).filter(
      (sheet) =>
        sheet.timestamp !== null &&
        getExportRunKey(sheet) === JSON.stringify(baseKey.slice(0, 2)),
    );
    return candidates.length === 1 ? candidates[0]!.channelId : undefined;
  } catch (error) {
    logger.warn("Could not find the original signup channel:", error);
    return undefined;
  }
};

const validateRemovalEntry = (
  entry: SignupExportHistoryEntry,
  guildId: string,
  historyKey: string,
  identifier: string,
): void => {
  if (
    buildExportIdentifierFromRunKey(guildId, historyKey) !== identifier ||
    (entry.sheetsSync && entry.sheetsSync.identifier !== identifier)
  ) {
    throw new Error(
      "The Export ID does not match saved history; nothing was removed.",
    );
  }
  if (entry.shareFinalization) {
    throw new Error(
      "Only pending exports can be removed; this payout has a share finalization.",
    );
  }
  if (
    entry.removal?.sheets === "manual" ||
    entry.removal?.sheets === "in-progress"
  ) {
    throw new Error(
      "A previous removal has an uncertain Sheets outcome; inspect Google Sheets and resolve it manually.",
    );
  }
};

const removeLinkedColumn = async (
  entry: SignupExportHistoryEntry,
  save: () => Promise<void>,
  worksheet: string,
  identifier: string,
): Promise<void> => {
  if (entry.removal) return;
  entry.removal = { sheets: "in-progress" };
  await save();
  try {
    await removePayoutExportColumn(worksheet, identifier);
  } catch (error) {
    if (error instanceof PayoutSheetNoWriteAttemptError) delete entry.removal;
    else entry.removal.sheets = "manual";
    await save();
    throw error;
  }
  entry.removal.sheets = "confirmed";
  await save();
};

interface RemovalResult {
  threadName: string;
  signupChannelId?: string;
  historySaveFailed: boolean;
}

export const removeExport = async (
  interaction: ChatInputCommandInteraction,
): Promise<RemovalResult> =>
  queuePayoutSheetOperation(async () => {
    const { thread, starter } = await getSharePost(
      interaction.guildId,
      interaction.guild,
      interaction.channel,
      interaction.client.user?.id ?? null,
    );
    await requireEditor(interaction, thread.id);
    const identifier = starter.content.trimEnd().split("\n").at(-1)!;
    const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[interaction.guildId!];
    if (!worksheet)
      throw new Error("This server has no configured payout worksheet.");
    return withSignupExportHistory(
      interaction.guildId!,
      thread.id,
      async (entry, save, history) => {
        const historyKey = Object.keys(history).find(
          (key) => history[key] === entry,
        )!;
        validateRemovalEntry(
          entry,
          interaction.guildId!,
          historyKey,
          identifier,
        );
        const signupChannelId = await findSignupChannelId(
          interaction.guildId!,
          historyKey,
          entry,
        );
        await removeLinkedColumn(entry, save, worksheet, identifier);
        const threadName = thread.name;
        await interaction.editReply({
          content: `Removed the Export ID column for **${escapeMarkdown(threadName)}**. The payout thread will now be deleted.`,
          components: [],
          allowedMentions: { parse: [] },
        });
        await thread.delete(`Export removed by ${interaction.user.id}`);
        delete history[historyKey];
        let historySaveFailed = false;
        try {
          await save();
        } catch (error) {
          logger.error("Export history cleanup failed:", error);
          historySaveFailed = true;
        }
        return { threadName, signupChannelId, historySaveFailed };
      },
    );
  });

export const notifyRemoval = async (
  interaction: ChatInputCommandInteraction,
  result: RemovalResult,
): Promise<void> => {
  const content = `Payout thread **${escapeMarkdown(result.threadName)}** was removed by <@${interaction.user.id}> in **${escapeMarkdown(interaction.guild!.name)}**.`;
  const failures: string[] = [];
  if (result.historySaveFailed)
    failures.push(
      "export history cleanup failed; an administrator should check it",
    );
  const recipientIds = [
    ...new Set([interaction.user.id, DISCORD_SETTINGS.payoutToPingId]),
  ];
  const dmFailures = await Promise.all(
    recipientIds.map(async (id) => {
      try {
        const user =
          id === interaction.user.id
            ? interaction.user
            : await interaction.client.users.fetch(id);
        await user.send({ content, allowedMentions: { parse: [] } });
        return null;
      } catch (error) {
        logger.warn(`Export removal DM to ${id} failed:`, error);
        return `DM to ${id} failed`;
      }
    }),
  );
  failures.push(
    ...dmFailures.filter((failure): failure is string => failure !== null),
  );
  if (result.signupChannelId) {
    try {
      const channel = await interaction.guild!.channels.fetch(
        result.signupChannelId,
      );
      if (!channel?.isTextBased() || !("send" in channel))
        throw new Error("Channel unavailable");
      await channel.send({ content, allowedMentions: { parse: [] } });
    } catch (error) {
      logger.warn("Export removal signup channel notification failed:", error);
      failures.push("signup channel notification failed");
    }
  } else {
    failures.push("original signup channel could not be identified");
  }
  if (failures.length) {
    logger.warn(
      `Export removal notification or cleanup failures in guild ${interaction.guildId}: ${failures.join("; ")}`,
    );
    await interaction.user
      .send({
        content: `Export removed, but ${failures.join("; ")}.`,
        allowedMentions: { parse: [] },
      })
      .catch((error: unknown) => {
        logger.warn("Export removal warning DM failed:", error);
      });
  }
};

export const removeExportCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("removeexport")
    .setDescription(
      "Permanently remove this payout export and its linked column",
    ) as SlashCommandBuilder,
  guildIds: PAYOUT_GUILD_IDS,
  execute: async (interaction: ChatInputCommandInteraction) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const post = await getSharePost(
        interaction.guildId,
        interaction.guild,
        interaction.channel,
        interaction.client.user?.id ?? null,
      );
      await requireEditor(interaction, post.thread.id);
      if (!(await confirmRemoval(interaction))) return;
      await interaction.editReply({
        content: "Removing the export...",
        components: [],
      });
      const result = await removeExport(interaction);
      await notifyRemoval(interaction, result);
    } catch (error) {
      logger.error("Could not remove export:", error);
      await interaction
        .editReply({
          content: `Could not remove export: ${errorMessage(error)}`,
          components: [],
          allowedMentions: { parse: [] },
        })
        .catch((replyError: unknown) => {
          logger.error(
            "Could not send export removal error response:",
            replyError,
          );
        });
    }
  },
};
