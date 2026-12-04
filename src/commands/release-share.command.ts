import {
  escapeMarkdown,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  DISCORD_SETTINGS,
  PAYOUT_GUILD_IDS,
} from "../config/discord-settings.js";
import {
  hideCompletedPayoutColumns,
  releasePayoutShares,
} from "../services/payout-sheet-export.service.js";
import type { Command } from "../types/command.js";
import { formatZeny } from "../utils/format-zeny.js";
import { logger } from "../utils/logger.js";
import { renderPayout } from "./payout.command.js";

/** Releases ready shares for a selected user, restricted to the configured payout contact. */
export const releaseShareCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("releaseshare")
    .setDescription("Release a user's ready payout shares")
    .addUserOption((option) =>
      option
        .setName("user")
        .setDescription("User receiving their shares")
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("amount")
        .setDescription(
          "Nonzero whole zeny amount, including negatives, or all",
        )
        .setRequired(true),
    ) as SlashCommandBuilder,
  guildIds: PAYOUT_GUILD_IDS,
  execute: async (interaction: ChatInputCommandInteraction) => {
    if (
      interaction.user.id !== DISCORD_SETTINGS.payoutToPingId ||
      !interaction.guildId ||
      !PAYOUT_GUILD_IDS.includes(interaction.guildId)
    ) {
      await interaction.reply({
        content:
          "Only the configured payout contact can release shares in a payout-enabled server.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const user = interaction.options.getUser("user", true);
    const input = interaction.options
      .getString("amount", true)
      .trim()
      .toLowerCase();
    const normalized = /^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(input)
      ? Number(input.replaceAll(",", ""))
      : Number.NaN;
    if (
      input !== "all" &&
      (!Number.isSafeInteger(normalized) || normalized === 0)
    ) {
      await interaction.reply({
        content: "Amount must be a nonzero whole number or 'all'.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply();
    let result;
    try {
      result = await releasePayoutShares(
        interaction.guildId,
        user.tag,
        input === "all" ? "all" : normalized,
      );
    } catch (error) {
      logger.error("Could not release shares:", error);
      await interaction.editReply({
        content: `Could not release shares: ${(error instanceof Error ? error.message : String(error)).slice(0, 1000)}`,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const invokerName = escapeMarkdown(
      (interaction.user.globalName ?? interaction.user.username).replace(
        /[\r\n]/g,
        " ",
      ),
    );
    const released = formatZeny(Math.trunc(result.released));
    const content = `**${invokerName}** has released shares for <@${user.id}> (${released}). Please double check.`;
    try {
      await renderPayout(interaction, false, user, content, result.details);
    } catch (error) {
      logger.error("Could not display released payout:", error);
      await interaction.editReply({
        content: `${content}\nThe updated payout could not be displayed.`,
        allowedMentions: { parse: [] },
      });
    } finally {
      void hideCompletedPayoutColumns(
        interaction.client,
        interaction.guildId,
      ).catch((error: unknown) => {
        logger.error("Could not check completed payout columns:", error);
      });
    }
  },
};
