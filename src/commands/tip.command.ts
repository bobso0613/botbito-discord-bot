import {
  ComponentType,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type User,
} from "discord.js";
import { PAYOUT_GUILD_IDS } from "../config/discord-settings.js";
import {
  TIP_PAGE_SIZE,
  TIP_PAGE_TIMEOUT_MS,
  tipFilterChoices,
} from "../constants/tip.js";
import { giveTip, readTipLedger, selectTips } from "../services/tip.service.js";
import { getPayoutDetails } from "../services/payout.service.js";
import {
  buildTipConfirmationMessage,
  buildTipPage,
  buildTipPageComponents,
  buildTipPageContent,
  buildTipRecipientMessage,
} from "../templates/tip.template.js";
import type { Command } from "../types/command.js";
import type { TipUser } from "../types/tip.js";
import { getInteractionContext } from "../utils/interaction-context.js";
import { logger } from "../utils/logger.js";

/**
 * Captures a current guild member identity for the durable tip ledger.
 * @param interaction Interaction in a validated payout-enabled guild.
 * @param user Sender or recipient who must belong to that guild.
 * @returns Discord identity fields and the member's current guild display name.
 * @throws When the guild member cannot be fetched.
 */
const snapshotUser = async (
  interaction: ChatInputCommandInteraction,
  user: User,
): Promise<TipUser> => {
  const member = await interaction.guild!.members.fetch(user.id);
  return {
    id: user.id,
    discordTag: user.tag,
    username: user.username,
    globalName: user.globalName,
    displayName: member.displayName,
  };
};

/**
 * Reads the same claimable balance as payout without invalidating a confirmed tip on failure.
 * @param guildId Guild whose Combined payout columns should be read.
 * @param discordTag Current Discord tag of the selected member.
 * @returns Share Ready balance, or null when the sheet lookup fails.
 */
const readTipClaimableBalance = async (
  guildId: string,
  discordTag: string,
): Promise<number | null> => {
  try {
    const details = await getPayoutDetails({ guildId, discordTag });
    return details.shareReady;
  } catch (error) {
    logger.warn("Could not read tip claimable balance:", error);
    return null;
  }
};

/**
 * Sends filtered tip history and attaches invoker-only pagination controls.
 * @param interaction Tip-show interaction in a validated payout-enabled guild.
 * @returns Resolves after sending the initial page and registering the collector.
 * @throws When reading the ledger or sending the initial Discord reply fails.
 */
const showTips = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  const user = interaction.options.getUser("user") ?? interaction.user;
  const isPrivate =
    user.id === interaction.user.id &&
    (interaction.options.getBoolean("sendprivately") ?? false);
  await interaction.deferReply(
    isPrivate ? { flags: MessageFlags.Ephemeral } : {},
  );
  const records = selectTips(
    await readTipLedger(interaction.guildId!),
    user.id,
    interaction.options.getString("filter") ?? "30",
    interaction.options.getString("sort") ?? "desc",
  );
  const invokingContext = getInteractionContext(interaction);
  const selectedMember =
    user.id !== interaction.user.id
      ? await interaction.guild!.members.fetch(user.id).catch(() => undefined)
      : undefined;
  const context =
    user.id === interaction.user.id
      ? invokingContext
      : {
          ...invokingContext,
          userId: user.id,
          username: user.username,
          discordTag: user.tag,
          displayName:
            selectedMember?.displayName ?? user.globalName ?? user.username,
          userAvatarUrl: user.displayAvatarURL(),
        };
  let page = 0;
  const claimable = await readTipClaimableBalance(
    interaction.guildId!,
    user.tag,
  );
  const totalPages = Math.max(1, Math.ceil(records.length / TIP_PAGE_SIZE));
  const message = await interaction.editReply({
    content: buildTipPageContent(records.length, context, page),
    embeds: [
      buildTipPage(records, context, interaction.user.id, page, claimable),
    ],
    components: buildTipPageComponents(interaction.id, page, totalPages),
    allowedMentions: { parse: [] },
  });
  if (totalPages <= 1) return;
  const collector = message.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: TIP_PAGE_TIMEOUT_MS,
  });
  /**
   * Updates the current page only for the user who requested this reply.
   * @param button Pagination button interaction collected from the tip message.
   * @returns Resolves after updating the page or privately rejecting another user.
   */
  const handlePageButton = async (button: ButtonInteraction): Promise<void> => {
    if (button.user.id !== interaction.user.id) {
      await button.reply({
        content: "Only the person who requested these tips can change pages.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    page = Math.max(
      0,
      Math.min(
        totalPages - 1,
        page + (button.customId.endsWith(":next") ? 1 : -1),
      ),
    );
    await button.update({
      content: buildTipPageContent(records.length, context, page),
      embeds: [
        buildTipPage(records, context, interaction.user.id, page, claimable),
      ],
      components: buildTipPageComponents(interaction.id, page, totalPages),
      allowedMentions: { parse: [] },
    });
  };
  collector.on("collect", (button) => {
    void handlePageButton(button).catch((error: unknown) =>
      logger.warn("Could not change tip page:", error),
    );
  });
  collector.on("end", () => {
    void interaction
      .editReply({
        components: buildTipPageComponents(
          interaction.id,
          page,
          totalPages,
          true,
        ),
      })
      .catch((error: unknown) =>
        logger.warn("Could not disable tip pagination:", error),
      );
  });
};

/**
 * Validates a tip, transfers shares and optionally notifies the recipient by DM.
 * @param interaction Tip-give interaction in a validated payout-enabled guild.
 * @returns Resolves after validation feedback or a confirmed transfer reply.
 * @throws When member lookup, transfer persistence, Sheets writes or the reply fail.
 * Recipient DM failures are logged and reported without undoing the transfer.
 */
const sendTip = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  const user = interaction.options.getUser("touser", true);
  const input = interaction.options.getString("amount", true).trim();
  const amount = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(input)
    ? Number(input.replaceAll(",", ""))
    : Number.NaN;
  if (
    user.id === interaction.user.id ||
    user.bot ||
    !Number.isSafeInteger(amount) ||
    amount <= 0
  ) {
    await interaction.reply({
      content:
        "Choose another non-bot server member and a positive whole zeny amount.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const isPrivate = interaction.options.getBoolean("sendprivately") ?? false;
  await interaction.deferReply(
    isPrivate ? { flags: MessageFlags.Ephemeral } : {},
  );
  const [fromUser, toUser] = await Promise.all([
    snapshotUser(interaction, interaction.user),
    snapshotUser(interaction, user),
  ]);
  await giveTip(interaction.guildId!, interaction.id, fromUser, toUser, amount);
  const [senderBalance, recipientBalance] = await Promise.all([
    readTipClaimableBalance(interaction.guildId!, fromUser.discordTag),
    readTipClaimableBalance(interaction.guildId!, toUser.discordTag),
  ]);
  let dmFailed = false;
  if (isPrivate) {
    try {
      await user.send({
        content: buildTipRecipientMessage(
          fromUser,
          amount,
          interaction.guild!.name,
          recipientBalance,
        ),
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      logger.warn("Could not send tip recipient DM:", error);
      dmFailed = true;
    }
  }
  await interaction.editReply({
    content: buildTipConfirmationMessage(fromUser, toUser, amount, dmFailed, {
      fromUser: senderBalance,
      toUser: recipientBalance,
    }),
    allowedMentions: {
      parse: [],
      users: isPrivate ? [] : [fromUser.id, toUser.id],
    },
  });
};

/** Registers the guild-scoped tip subcommands with public-by-default responses. */
export const tipCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("tip")
    .setDescription("Give unclaimed shares or view tip history")
    .addSubcommand((subcommand) =>
      subcommand
        .setName("show")
        .setDescription("View a user's tip ledger")
        .addUserOption((option) =>
          option
            .setName("user")
            .setDescription("User whose tips to show (defaults to you)"),
        )
        .addBooleanOption((option) =>
          option
            .setName("sendprivately")
            .setDescription("Show your own tips privately"),
        )
        .addStringOption((option) =>
          option
            .setName("filter")
            .setDescription("Tip date range (last 30 days by default)")
            .addChoices(...tipFilterChoices),
        )
        .addStringOption((option) =>
          option
            .setName("sort")
            .setDescription("Date order (newest first by default)")
            .addChoices(
              { name: "Ascending", value: "asc" },
              { name: "Descending", value: "desc" },
            ),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("give")
        .setDescription("Give part of your unclaimed shares to a member")
        .addUserOption((option) =>
          option
            .setName("touser")
            .setDescription("Member receiving the tip")
            .setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName("amount")
            .setDescription("Positive whole zeny amount")
            .setRequired(true),
        )
        .addBooleanOption((option) =>
          option
            .setName("sendprivately")
            .setDescription("Reply privately and DM the recipient"),
        ),
    ) as SlashCommandBuilder,
  guildIds: PAYOUT_GUILD_IDS,
  execute: async (interaction) => {
    if (
      !interaction.guildId ||
      !interaction.guild ||
      !PAYOUT_GUILD_IDS.includes(interaction.guildId)
    ) {
      await interaction.reply({
        content: "Tips are only available in payout-enabled servers.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      if (interaction.options.getSubcommand() === "give")
        await sendTip(interaction);
      else await showTips(interaction);
    } catch (error) {
      logger.error("Could not process tip command:", error);
      const content = (
        error instanceof Error
          ? error.message
          : "Could not process tip command."
      ).slice(0, 1500);
      if (interaction.deferred || interaction.replied)
        await interaction.editReply({
          content,
          allowedMentions: { parse: [] },
        });
      else
        await interaction.reply({
          content,
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
    }
  },
};
