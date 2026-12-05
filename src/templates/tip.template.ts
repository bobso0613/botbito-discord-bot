import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
  type APIEmbedField,
} from "discord.js";
import { TIP_PAGE_SIZE } from "../constants/tip.js";
import type { InteractionContext } from "../types/interaction-context.js";
import type { TipBalances, TipRecord, TipUser } from "../types/tip.js";
import { formatZeny } from "../utils/format-zeny.js";
import { getEmbedFooter } from "../utils/payout-embed.js";
import { formatTipTimestamp } from "../utils/tip.js";
import {
  buildPayoutClaimableField,
  PAYOUT_CLAIMABLE_EMOJI,
} from "./payout.template.js";

/**
 * Formats a ledger amount with a sign from the viewed user's perspective.
 * @param record Tip record whose raw positive amount must remain unchanged.
 * @param userId User whose sent and received tips are being displayed.
 * @returns Monospace zeny amount, negative for sent tips and positive for received tips.
 */
const formatTipAmount = (record: TipRecord, userId: string): string => {
  const amount = record.fromUser.id === userId ? -record.amount : record.amount;
  const formatted = amount.toLocaleString("en-US", { signDisplay: "always" });
  return `\`${formatted} z\``;
};

/**
 * Formats a saved identity without relying on Discord's mention resolution or member cache.
 * @param user Ledger identity, preferring the guild display name over Discord name fallbacks.
 * @returns Clickable `@name` profile link with a readable label independent of mention resolution.
 */
const formatTipUserName = (user: TipUser): string => {
  const name =
    [user.displayName, user.globalName, user.username, user.discordTag]
      .find((value) => value?.trim())
      ?.replace(/\s+/g, " ")
      .trim() ?? "Unknown user";
  const escapedName = escapeMarkdown(name);
  if (escapedName.length <= 30)
    return `[@${escapedName}](https://discord.com/users/${encodeURIComponent(user.id)})`;
  let shortened = "";
  for (const character of name) {
    const escapedCharacter = escapeMarkdown(character);
    if (shortened.length + escapedCharacter.length > 27) break;
    shortened += escapedCharacter;
  }
  return `[@${shortened}...](https://discord.com/users/${encodeURIComponent(user.id)})`;
};

/**
 * Groups linked ledger rows into aligned fields without exceeding Discord's field limit.
 * @param rows Records on the current page, already limited to 15.
 * @param userId Viewed user ID determining the amount sign.
 * @param showFrom Whether to display both sender and recipient profile links.
 * @returns Repeated three-column groups with each field value at most 1,024 characters.
 */
const buildTipLedgerFields = (
  rows: readonly TipRecord[],
  userId: string,
  showFrom: boolean,
): APIEmbedField[] => {
  const groups: string[][][] = [];
  let group: string[][] = [];
  for (const record of rows) {
    const values = [
      showFrom
        ? `${formatTipUserName(record.fromUser)} -> ${formatTipUserName(record.toUser)}`
        : formatTipUserName(record.toUser),
      formatTipAmount(record, userId),
      formatTipTimestamp(record.tipDate),
    ];
    const fits = values.every(
      (value, column) =>
        [...group.map((entry) => entry[column]), value].join("\n").length <=
        1024,
    );
    if (!fits && group.length) {
      groups.push(group);
      group = [];
    }
    group.push(values);
  }
  if (group.length) groups.push(group);
  const headings = [showFrom ? "From -> To" : "To", "Amount", "Date"];
  return groups.flatMap((entries) =>
    headings.map((name, column) => ({
      name,
      value: entries.map((entry) => entry[column]).join("\n"),
      inline: true,
    })),
  );
};

/**
 * Builds one tip ledger page without sending messages or changing ledger state.
 * Uses the payout author, avatar thumbnail, guild footer and timestamp conventions.
 * Appends a desktop-viewing note because Discord stacks inline columns on mobile.
 * Uses linked `@name` labels so uncached or departed members remain readable without pinging.
 * @param records Confirmed, filtered and sorted ledger records.
 * @param context Selected user's identity, avatar and invoking guild presentation data.
 * @param invokerId Requesting user ID; determines whether the From column is needed.
 * @param page Zero-based page index within the filtered results.
 * @param claimable Current Share Ready balance, or null if the lookup failed.
 * @returns Embed containing up to 15 records, or an empty-state message.
 */
export const buildTipPage = (
  records: readonly TipRecord[],
  context: InteractionContext,
  invokerId: string,
  page: number,
  claimable: number | null,
): EmbedBuilder => {
  const rows = records.slice(page * TIP_PAGE_SIZE, (page + 1) * TIP_PAGE_SIZE);
  const showFrom =
    context.userId !== invokerId ||
    rows.some((record) => record.fromUser.id !== invokerId);
  const footer = getEmbedFooter(context);
  const embed = new EmbedBuilder()
    .setAuthor({
      name: `\u{1f4b5} ${context.displayName} (@${context.discordTag})`,
    })
    .setColor(0x2d936c)
    .setTitle("Tips Given/Received")
    .setThumbnail(context.userAvatarUrl)
    .setFooter({
      ...footer,
      text: `${footer.text}\nBest viewed on desktop; mobile stacks columns.`,
    })
    .setTimestamp();
  if (rows.length) {
    embed.addFields(buildTipLedgerFields(rows, context.userId, showFrom));
  } else {
    embed.setDescription("No tips found.");
  }
  const claimableField = buildPayoutClaimableField(claimable ?? 0);
  embed.addFields(
    claimable == null
      ? { ...claimableField, value: "Unavailable" }
      : claimableField,
  );
  return embed;
};

/**
 * Formats the page indicator displayed above the Tips embed.
 * @param recordCount Number of filtered records across all pages.
 * @param context Selected user's display information.
 * @param page Current zero-based page index.
 * @returns Markdown-safe page indicator, including the selected user's name.
 */
export const buildTipPageContent = (
  recordCount: number,
  context: InteractionContext,
  page: number,
): string => {
  const totalPages = Math.max(1, Math.ceil(recordCount / TIP_PAGE_SIZE));
  const displayName = escapeMarkdown(context.displayName).slice(0, 80);
  return `Showing page **${page + 1}** of **${totalPages}** tips of ${displayName}:`;
};

/**
 * Builds pagination controls with stable IDs scoped to one slash-command reply.
 * @param interactionId ID of the interaction that created the reply.
 * @param page Current zero-based page index.
 * @param totalPages Number of pages in the filtered ledger.
 * @param disabled Whether all controls must be disabled after collector expiry.
 * @returns Button row, or no controls when the results fit on one page.
 */
export const buildTipPageComponents = (
  interactionId: string,
  page: number,
  totalPages: number,
  disabled = false,
): ActionRowBuilder<ButtonBuilder>[] => {
  if (totalPages <= 1) return [];
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`tip:${interactionId}:previous`)
        .setLabel("Previous")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled || page === 0),
      new ButtonBuilder()
        .setCustomId(`tip:${interactionId}:next`)
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled || page === totalPages - 1),
    ),
  ];
};

/**
 * Formats the recipient DM for a confirmed private tip.
 * @param fromUser Sender's identity snapshot, including their guild display name.
 * @param amount Transferred whole zeny amount.
 * @param guildName Name of the server where the transfer occurred.
 * @param claimable Recipient's updated Share Ready balance, or null if the lookup failed.
 * @returns Markdown-safe message text; callers must suppress allowed mentions.
 */
export const buildTipRecipientMessage = (
  fromUser: TipUser,
  amount: number,
  guildName: string,
  claimable: number | null,
): string => {
  const balance = claimable == null ? "Unavailable" : formatZeny(claimable);
  return `${escapeMarkdown(fromUser.displayName)} (<@${fromUser.id}>) gave you ${formatZeny(amount)} in ${escapeMarkdown(guildName)}.\n${PAYOUT_CLAIMABLE_EMOJI} New claimable balance: ${balance}`;
};

/**
 * Formats a confirmed transfer reply without claiming the recipient DM was delivered.
 * @param fromUser Sender's Discord identity, including their global name and username.
 * @param toUser Recipient's Discord identity, including their global name and username.
 * @param amount Confirmed whole zeny amount.
 * @param dmFailed Whether an attempted recipient DM failed.
 * @param balances Updated sender and recipient Share Ready balances, if available.
 * @returns Confirmation text with an optional DM warning; callers must restrict allowed mentions.
 */
export const buildTipConfirmationMessage = (
  fromUser: TipUser,
  toUser: TipUser,
  amount: number,
  dmFailed = false,
  balances?: TipBalances,
): string => {
  const notice = dmFailed
    ? " The transfer succeeded, but the recipient's DM could not be delivered."
    : "";
  const confirmation = `<@${fromUser.id}> gave <@${toUser.id}> ${formatZeny(amount)}.${notice}`;
  if (!balances) return confirmation;
  const senderBalance =
    balances.fromUser == null ? "Unavailable" : formatZeny(balances.fromUser);
  const recipientBalance =
    balances.toUser == null ? "Unavailable" : formatZeny(balances.toUser);
  const senderName = escapeMarkdown(fromUser.globalName ?? fromUser.username);
  const recipientName = escapeMarkdown(toUser.globalName ?? toUser.username);
  return `${confirmation}\n\n${PAYOUT_CLAIMABLE_EMOJI} New claimable balances:\n**${senderName}**: ${senderBalance}\n**${recipientName}**: ${recipientBalance}`;
};
