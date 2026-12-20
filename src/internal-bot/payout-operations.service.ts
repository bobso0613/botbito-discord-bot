import {
  ChannelType,
  escapeMarkdown,
  type ChatInputCommandInteraction,
  type Client,
} from "discord.js";
import {
  DISCORD_SETTINGS,
  PAYOUT_GUILD_IDS,
  SIGNUP_GUILD_IDS,
} from "../config/discord-settings.js";
import { logger } from "../utils/logger.js";
import { ORGANIZER_EXPORT_ERROR } from "../constants/signup.js";
import {
  editRoster,
  getSharePost,
  requireShareEditor,
} from "../commands/payout-thread.command.js";
import {
  removeExport,
  notifyRemoval,
} from "../commands/remove-export.command.js";
import {
  buildExportIdentifier,
  canExportSheet,
  getExportInstanceTypes,
  getExportRunKey,
  parseExportAbsentSlots,
} from "../utils/signup-export.js";
import { buildExportContents } from "../templates/signup-export.template.js";
import { getSignupSheet } from "../services/signup-sheet.service.js";
import { sendExport } from "../services/signup-export-forum.service.js";
import {
  assertSignupExportEditable,
} from "../services/signup-export.service.js";
import {
  hideCompletedPayoutColumns,
  queuePayoutSheetOperation,
  releasePayoutShares,
  syncPayoutExport,
} from "../services/payout-sheet-export.service.js";
import { finalizeShareStatus } from "../services/share-status.service.js";
import { renderPayout } from "../commands/payout.command.js";
import type { SignupExportPart } from "../types/signup-export.js";
import {
  getInteractionContext,
  canActorManageGuild,
} from "./operation.service.js";
import {
  ManualReviewError,
  type BotOperationRequest,
} from "./types.js";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const stringPayload = (
  payload: Record<string, unknown>,
  name: string,
  required = true,
): string => {
  const value = payload[name];
  if (typeof value === "string") return value.trim();
  if (required) throw new Error(`${name} is required.`);
  return "";
};

const exportParts = (
  sheet: NonNullable<Awaited<ReturnType<typeof getSignupSheet>>>,
  payload: Record<string, unknown>,
): { parts: SignupExportPart[]; split: boolean } => {
  const firstVendor = stringPayload(payload, "vendor");
  const secondVendor = stringPayload(payload, "secondVendor", false) || firstVendor;
  const filled = sheet.slots.filter((slot) => slot.signupUserId && !slot.isTbc);
  if (!filled.length) throw new Error("There are no filled, non-TBC signup slots to export.");
  const types = getExportInstanceTypes(sheet);
  const split = payload.split === true && types.length > 1;
  const absent = [
    parseExportAbsentSlots(
      typeof payload.firstRunAbsentSlots === "string" ? payload.firstRunAbsentSlots : null,
      sheet,
      "first",
    ),
    parseExportAbsentSlots(
      typeof payload.secondRunAbsentSlots === "string" ? payload.secondRunAbsentSlots : null,
      sheet,
      "second",
    ),
  ];
  const ordered = payload.reverseInstanceOrder === true && types.length > 1
    ? [types[1]!, types[0]!, ...types.slice(2)]
    : types;
  const parts = (split ? ordered : [undefined]).map((type, index) => {
    const partSheet = type ? { ...sheet, instanceType: [type.name] } : sheet;
    const excluded = split ? [absent[index] ?? new Set<number>()] : absent;
    const slots = filled.filter((slot) => !excluded.some((set) => set.has(slot.number)));
    const identifier = buildExportIdentifier(sheet, type?.name);
    return {
      runKey: getExportRunKey(sheet, type?.name),
      identifier,
      sheet: partSheet,
      slots,
      vendor: split && index > 0 ? secondVendor : firstVendor,
      initials: type?.initials,
      contents: buildExportContents(
        partSheet,
        slots,
        identifier,
        split && index > 0 ? secondVendor : firstVendor,
      ),
    } satisfies SignupExportPart;
  });
  if (parts.some((part) => part.slots.length === 0)) {
    throw new Error("There are no signup slots left after removing absent slots.");
  }
  if (parts.some((part) => !part.contents)) {
    throw new Error("The export exceeds Discord's message limit.");
  }
  return { parts, split };
};

export const executeSignupExportOperation = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<unknown> => {
  if (!SIGNUP_GUILD_IDS.includes(operation.guildId)) {
    throw new Error("Signup operations are not enabled for this guild.");
  }
  await getInteractionContext(client, operation);
  const { sheet, forum } = await getExportContext(client, operation);
  const { parts, split } = exportParts(sheet, record(operation.payload));
  const created: string[] = [];
  for (const part of parts) {
    try {
      const notice = await sendExport(operation.actor.userId, forum, sheet, part);
      created.push(part.initials && split ? `(${part.initials}) ${notice}` : notice);
    } catch (error) {
      throw new ManualReviewError(
        `${created.length ? "Earlier export parts were published, but " : ""}the Discord/Sheets export outcome is unconfirmed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { notices: created };
};

const getExportContext = async (
  client: Client,
  operation: BotOperationRequest,
) => {
  if (!operation.channelId) throw new Error("Signup channel is required.");
  const sheet = await getSignupSheet(operation.guildId, operation.channelId);
  if (!sheet) throw new Error("Signup sheet not found.");
  if (!canExportSheet(sheet, operation.actor.userId)) {
    throw new Error(ORGANIZER_EXPORT_ERROR);
  }
  if (sheet.timestamp === null) {
    throw new Error("Set the run schedule before exporting.");
  }
  const payoutChannelId =
    DISCORD_SETTINGS.payoutSheetChannelIdByGuild?.[operation.guildId];
  if (!payoutChannelId) {
    throw new Error("The guild payout forum is not configured.");
  }
  const guild = await client.guilds.fetch(operation.guildId);
  const forum = await guild.channels.fetch(payoutChannelId);
  if (forum?.type !== ChannelType.GuildForum) {
    throw new Error("The configured payout channel is not a forum.");
  }
  return { sheet, forum };
};

const executeExportThreadAction = async (
  interaction: ChatInputCommandInteraction,
  operation: BotOperationRequest,
): Promise<unknown> => {
  const action = operation.action!;
  const guildId = operation.guildId;
  const threadId = operation.threadId!;
  const payload = record(operation.payload);
  const { thread, starter, botId } = await getSharePost(
    guildId,
    interaction.guild,
    interaction.channel,
    interaction.client.user?.id ?? null,
  );
  await requireShareEditor(
    guildId,
    threadId,
    operation.actor.userId,
    canActorManageGuild(operation.actor),
  );
  switch (action) {
    case "resyncexport": {
      const worksheet = DISCORD_SETTINGS.payoutWorksheets?.[guildId];
      if (!worksheet) throw new Error("This server has no configured payout worksheet.");
      const notice = await queuePayoutSheetOperation(() =>
        syncPayoutExport(interaction.guild!, threadId, undefined, {
          identifier: starter.content.trimEnd().split("\n").at(-1)!,
          column: stringPayload(payload, "column", false) || undefined,
        }),
      );
      await thread.send({ content: notice || "Export is synchronized.", allowedMentions: { parse: [] } });
      return { notice };
    }
    case "changesharevendor": {
      await assertSignupExportEditable(guildId, threadId);
      const vendor = stringPayload(payload, "vendor");
      if (!vendor) throw new Error("Enter a vendor name, `n/a`, or `none`.");
      const line = `Vendor: **${escapeMarkdown(vendor.replace(/[\r\n]/g, " "))}**`;
      const updated = /^Vendor:.*$/m.test(starter.content)
        ? starter.content.replace(/^Vendor:.*$/m, () => line)
        : starter.content.replace(
            /^(?:Instance Types:|\*Your Time:|-# Export ID:)/m,
            (match) => `${line}\n${match}`,
          );
      await queuePayoutSheetOperation(async () => {
        await starter.edit({ content: updated, allowedMentions: { parse: [] } });
        await syncPayoutExport(interaction.guild!, threadId, {
          starterContent: updated,
          vendor,
        });
      });
      const notice = `Vendor updated to **${escapeMarkdown(vendor)}** by **${escapeMarkdown(operation.actor.displayName)}**.`;
      await thread.send({ content: notice, allowedMentions: { parse: [] } });
      return { vendor };
    }
    case "changeshareparticipants": {
      await assertSignupExportEditable(guildId, threadId);
      const roster = stringPayload(payload, "roster");
      const edited = await queuePayoutSheetOperation(async () => {
        const result = await editRoster(thread, starter, botId, roster);
        await syncPayoutExport(interaction.guild!, threadId, {
          contents: result.contents,
          userIds: result.userIds,
        });
        return result;
      });
      const notice = `Roster updated from the web dashboard by **${escapeMarkdown(operation.actor.displayName)}**. Participants: **${edited.count}**.`;
      await thread.send({ content: notice, allowedMentions: { parse: [] } });
      return { participantCount: edited.count };
    }
    case "finalize": {
      const status = stringPayload(payload, "status");
      if (status !== "ready" && status !== "done-no-share" && status !== "cancelled") {
        throw new Error("status must be ready, done-no-share, or cancelled.");
      }
      await finalizeShareStatus(interaction, status);
      return { status };
    }
    case "removeexport": {
      if (payload.confirmed !== true) throw new Error("confirmed must be true.");
      const result = await removeExport(interaction);
      await notifyRemoval(interaction, result);
      return {
        removed: true,
        threadName: result.threadName,
        historySaveFailed: result.historySaveFailed,
      };
    }
    default:
      throw new Error(`Unsupported payout thread action "${action}".`);
  }
};

export const executeExportActionOperation = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<unknown> => {
  if (!PAYOUT_GUILD_IDS.includes(operation.guildId)) {
    throw new Error("Payout operations are not enabled for this guild.");
  }
  if (!operation.threadId || !operation.action) throw new Error("threadId and action are required.");
  const { interaction } = await getInteractionContext(client, operation);
  return executeExportThreadAction(interaction, operation);
};

export const executePayoutReleaseOperation = async (
  client: Client,
  operation: BotOperationRequest,
): Promise<unknown> => {
  if (!PAYOUT_GUILD_IDS.includes(operation.guildId)) {
    throw new Error("Payout operations are not enabled for this guild.");
  }
  if (operation.actor.userId !== DISCORD_SETTINGS.payoutToPingId) {
    throw new Error("Only the configured payout contact can release shares.");
  }
  if (!operation.channelId) throw new Error("A Discord output channel is required.");
  const payload = record(operation.payload);
  const userId = stringPayload(payload, "userId");
  const amount = payload.amount;
  if (
    amount !== "all" &&
    (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0)
  ) {
    throw new Error("Amount must be a positive whole number or 'all'.");
  }
  const { interaction } = await getInteractionContext(client, operation);
  const user = await client.users.fetch(userId);
  const result = await releasePayoutShares(
    operation.guildId,
    user.tag,
    amount as number | "all",
  );
  const released = new Intl.NumberFormat("en-US").format(Math.trunc(result.released));
  const content =
    `**${escapeMarkdown(operation.actor.displayName)}** released shares for ` +
    `<@${user.id}> (${released}z) from the web dashboard. Please double check.`;
  try {
    await renderPayout(interaction, false, user, content, result.details);
  } catch (error) {
    throw new ManualReviewError(
      `Shares were released, but the Discord payout result could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    void hideCompletedPayoutColumns(client, operation.guildId).catch((error) => {
      logger.error("Could not check completed payout columns:", error);
    });
  }
  return { released: result.released, userId: user.id };
};

