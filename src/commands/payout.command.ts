import {
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type User,
} from "discord.js";
import { PAYOUT_GUILD_IDS } from "../config/discord-settings.js";
import { getPayoutDetails } from "../services/payout.service.js";
import { getCurrentlyVendingThreads } from "../services/signup-export.service.js";
import {
  buildPayoutEmbeds,
  buildPayoutEmbedNotJoined,
} from "../templates/payout.template.js";
import type { Command } from "../types/command.js";
import type { PayoutDetails } from "../types/payout.js";
import { getInteractionContext } from "../utils/interaction-context.js";
import { logger } from "../utils/logger.js";
import { PayoutFinalizationAmountsNotReadyError } from "../utils/payout-sheet-export.js";

export type PayoutInteraction = ChatInputCommandInteraction | ButtonInteraction;

/**
 * Sends the selected member's sheet balances and qualifying signup-export vending threads.
 * Shows the not-joined response only when all balances are zero and no vending threads qualify.
 * Selected-user requests are always public, regardless of the privacy option.
 * @param interaction Slash-command or payout-status button interaction in a supported guild.
 * @param sendPrivately Whether to send the response ephemerally instead of publicly.
 * @param selectedUser Optional user whose payout details should be shown.
 */
export const sendPayout = async (
  interaction: PayoutInteraction,
  sendPrivately: boolean,
  selectedUser: User | null = null,
): Promise<void> => {
  if (!interaction.guildId || !PAYOUT_GUILD_IDS.includes(interaction.guildId)) {
    await interaction.reply({
      content:
        "This command is not available in this server because it has no configured payout data.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const isPrivate = sendPrivately && !selectedUser;
  await interaction.deferReply(
    isPrivate ? { flags: MessageFlags.Ephemeral } : {},
  );
  try {
    await renderPayout(interaction, isPrivate, selectedUser);
  } catch (error) {
    if (!(error instanceof PayoutFinalizationAmountsNotReadyError)) throw error;
    logger.warn("Payout totals are unavailable:", error);
    await interaction.editReply({
      content: "Payout totals are unavailable right now. Please try again shortly.",
      allowedMentions: { parse: [] },
    });
  }
};

/**
 * Renders payout details and vending threads on an already deferred interaction.
 * @param interaction Deferred interaction in a supported guild.
 * @param isPrivate Whether follow-up pages should be ephemeral.
 * @param selectedUser Optional user whose payout details should be shown.
 * @param content Optional text to include with the first payout page.
 * @param confirmedDetails Optional previously verified balances, avoiding another sheet read.
 */
export const renderPayout = async (
  interaction: PayoutInteraction,
  isPrivate: boolean,
  selectedUser: User | null = null,
  content?: string,
  confirmedDetails?: PayoutDetails,
): Promise<void> => {
  const invokingContext = getInteractionContext(interaction);
  const selectedMember = selectedUser
    ? await interaction.guild?.members
        .fetch(selectedUser.id)
        .catch(() => undefined)
    : undefined;
  const context = selectedUser
    ? {
        ...invokingContext,
        userId: selectedUser.id,
        username: selectedUser.username,
        discordTag: selectedUser.tag,
        displayName:
          selectedMember?.displayName ??
          selectedUser.globalName ??
          selectedUser.username,
        userAvatarUrl: selectedUser.displayAvatarURL(),
      }
    : invokingContext;
  const details =
    confirmedDetails ??
    (await getPayoutDetails({
      guildId: interaction.guildId!,
      discordTag: context.discordTag,
    }));
  const vendingThreads = await getCurrentlyVendingThreads(
    interaction.client,
    interaction.guildId!,
    context.userId,
  );
  const embeds =
    confirmedDetails != null ||
    details.distributed !== 0 ||
    details.pending !== 0 ||
    details.shareReady !== 0 ||
    vendingThreads.length > 0
      ? buildPayoutEmbeds(details, context, vendingThreads)
      : [buildPayoutEmbedNotJoined(context)];
  await interaction.editReply({
    ...(content ? { content, allowedMentions: { parse: [] } } : {}),
    embeds: [embeds[0]!],
  });
  await embeds.slice(1).reduce(async (previous, embed) => {
    await previous;
    await interaction.followUp({
      embeds: [embed],
      ...(isPrivate ? { flags: MessageFlags.Ephemeral } : {}),
    });
  }, Promise.resolve());
};

/** Gets the member's payout balances and current vending threads in a supported guild. */
export const payoutCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("payout")
    .setDescription("Get payout details for yourself or another user")
    .addUserOption((option) =>
      option
        .setName("user")
        .setDescription("Show this user's payout details")
        .setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName("sendprivately")
        .setDescription("Send the payout details privately")
        .setRequired(false),
    ) as SlashCommandBuilder,
  guildIds: PAYOUT_GUILD_IDS,
  execute: async (interaction: ChatInputCommandInteraction) => {
    await sendPayout(
      interaction,
      interaction.options.getBoolean("sendprivately") ?? false,
      interaction.options.getUser("user"),
    );
  },
};
