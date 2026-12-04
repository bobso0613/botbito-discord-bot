import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import { PAYOUT_GUILD_IDS } from "../config/discord-settings.js";
import { sendShareNotification } from "../services/share-status.service.js";
import type { Command } from "../types/command.js";
import { logger } from "../utils/logger.js";

/** Registers the payout-thread recovery command and requires manual balance verification. */
export const sendShareNotificationCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("sendsharenotification")
    .setDescription("Send missed Ready payout notifications in this thread")
    .addBooleanOption((option) =>
      option
        .setName("verified")
        .setDescription("I verified the repaired run and recalculated balances")
        .setRequired(true),
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild) as SlashCommandBuilder,
  guildIds: PAYOUT_GUILD_IDS,
  execute: async (interaction: ChatInputCommandInteraction) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (!interaction.options.getBoolean("verified", true)) {
        throw new Error(
          "First correct and verify the run column and recalculated Combined balances, then set verified to True.",
        );
      }
      await sendShareNotification(interaction);
    } catch (error) {
      logger.error("Could not send share notifications:", error);
      const message = error instanceof Error ? error.message : String(error);
      await interaction.editReply({
        content: `Could not send share notifications: ${message.slice(0, 250)}`,
        allowedMentions: { parse: [] },
      });
    }
  },
};
