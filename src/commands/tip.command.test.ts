import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import { MessageFlags } from "discord.js";
import type { TipBalances, TipRecord } from "../types/tip.js";

const getTipClaimableBalance =
  jest.fn<(guildId: string, discordTag: string) => Promise<number | null>>();
const giveTip = jest.fn<(...args: unknown[]) => Promise<TipBalances>>();
const readTipLedger = jest.fn<() => Promise<TipRecord[]>>();
const selectTips = jest.fn<
  (records: TipRecord[], ...args: unknown[]) => TipRecord[]
>((records) => records);
jest.unstable_mockModule("../config/discord-settings.js", () => ({
  PAYOUT_GUILD_IDS: ["123"],
  DISCORD_SETTINGS: {},
}));
jest.unstable_mockModule("../services/tip.service.js", () => ({
  giveTip,
  getTipClaimableBalance,
  readTipLedger,
  selectTips,
}));
const { tipCommand } = await import("./tip.command.js");
const claimableEmoji = `<a:pepemoneyrain:${process.env.PEPEMONEYRAIN_EMOJI_ID}>`;
const user = (id: string) => ({
  id,
  username: `user${id}`,
  tag: `user${id}`,
  globalName: null,
  displayName: `User ${id}`,
  displayAvatarURL: jest
    .fn()
    .mockReturnValue(`https://example.com/user${id}.png`),
  bot: false,
  send: jest.fn<() => Promise<void>>().mockResolvedValue(),
});
const record = (id: number): TipRecord => ({
  id: String(id),
  guildId: "123",
  amount: 100,
  fromUser: {
    id: "1",
    username: "user1",
    discordTag: "user1",
    globalName: null,
    displayName: "One",
  },
  toUser: {
    id: "2",
    username: "user2",
    discordTag: "user2",
    globalName: null,
    displayName: "Two",
  },
  tipDate: new Date().toISOString(),
  status: "confirmed",
});
const interaction = (
  subcommand = "show",
  selected: ReturnType<typeof user> | null = null,
  privateReply = false,
  amount = "100",
) => {
  const collector = { on: jest.fn() };
  const message = {
    createMessageComponentCollector: jest.fn().mockReturnValue(collector),
  };
  return {
    id: "interaction1",
    user: user("1"),
    guildId: "123",
    guild: {
      name: "Guild",
      iconURL: jest.fn().mockReturnValue("https://example.com/guild.png"),
      members: {
        fetch: jest.fn(async (id: string) => ({ displayName: `Member ${id}` })),
      },
    },
    options: {
      getSubcommand: () => subcommand,
      getUser: () => selected,
      getBoolean: () => privateReply,
      getString: (name: string) => (name === "amount" ? amount : null),
    },
    reply: jest.fn(),
    deferReply: jest.fn(),
    editReply: jest
      .fn<(...args: unknown[]) => Promise<typeof message>>()
      .mockResolvedValue(message),
    deferred: true,
    ephemeral: privateReply,
    deleteReply: jest.fn<() => Promise<void>>().mockResolvedValue(),
    followUp: jest
      .fn<(...args: unknown[]) => Promise<void>>()
      .mockResolvedValue(),
    collector,
    message,
  };
};
beforeEach(() => {
  jest.clearAllMocks();
  giveTip.mockResolvedValue({ fromUser: 500, toUser: 500 });
  readTipLedger.mockResolvedValue([]);
  getTipClaimableBalance.mockResolvedValue(500);
});
describe("tip command", () => {
  test("registers give required options before privacy and optional show options", () => {
    expect(tipCommand.data.toJSON()).toMatchObject({
      name: "tip",
      options: [
        {
          name: "show",
          options: [
            { name: "user" },
            { name: "sendprivately" },
            { name: "filter" },
            { name: "sort" },
          ],
        },
        {
          name: "give",
          options: [
            { name: "touser", required: true },
            { name: "amount", required: true },
            { name: "sendprivately" },
          ],
        },
      ],
    });
  });
  test("defaults to invoker, last 30 days, descending, public", async () => {
    const command = interaction();
    await tipCommand.execute(command as never);
    expect(command.deferReply).toHaveBeenCalledWith({});
    expect(selectTips).toHaveBeenCalledWith([], "1", "30", "desc");
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [
          expect.objectContaining({
            data: expect.objectContaining({ description: "No tips found." }),
          }),
        ],
      }),
    );
  });
  test.each([null, "1", "2"])(
    "honors privacy only for the invoker, selected=%s",
    async (id) => {
      const command = interaction("show", id ? user(id) : null, true);
      await tipCommand.execute(command as never);
      expect(command.deferReply).toHaveBeenCalledWith(
        id === "2" ? {} : { flags: MessageFlags.Ephemeral },
      );
    },
  );
  test("uses the selected member's identity and avatar with the invoking guild footer", async () => {
    const command = interaction("show", user("2"));
    await tipCommand.execute(command as never);
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [
          expect.objectContaining({
            data: expect.objectContaining({
              author: { name: "\u{1f4b5} Member 2 (@user2)" },
              title: "Tips Given/Received",
              thumbnail: { url: "https://example.com/user2.png" },
              footer: {
                text: "Guild\nBest viewed on desktop; mobile stacks columns.",
                icon_url: "https://example.com/guild.png",
              },
            }),
          }),
        ],
      }),
    );
  });
  test("private giving transfers first then DMs recipient", async () => {
    const recipient = user("2");
    const command = interaction("give", recipient, true, "1,000");
    giveTip.mockResolvedValueOnce({ fromUser: 400, toUser: 700 });
    await tipCommand.execute(command as never);
    expect(command.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
    expect(giveTip).toHaveBeenCalledWith(
      "123",
      "interaction1",
      expect.objectContaining({ id: "1", displayName: "Member 1" }),
      expect.objectContaining({ id: "2" }),
      1000,
    );
    expect(recipient.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          `\n${claimableEmoji} New claimable balance: \`700 z\``,
        ),
      }),
    );
    expect(giveTip.mock.invocationCallOrder[0]).toBeLessThan(
      recipient.send.mock.invocationCallOrder[0]!,
    );
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ allowedMentions: { parse: [], users: [] } }),
    );
  });
  test("does not DM for public giving", async () => {
    const recipient = user("2");
    const command = interaction("give", recipient);
    await tipCommand.execute(command as never);
    expect(recipient.send).not.toHaveBeenCalled();
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedMentions: { parse: [], users: ["1", "2"] },
      }),
    );
  });
  test("shows both new balances after the transfer is confirmed", async () => {
    giveTip.mockResolvedValueOnce({ fromUser: 400, toUser: 700 });
    const command = interaction("give", user("2"));
    await tipCommand.execute(command as never);
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          `\n\n${claimableEmoji} New claimable balances:\n**user1**: \`400 z\`\n**user2**: \`700 z\``,
        ),
      }),
    );
    expect(getTipClaimableBalance).not.toHaveBeenCalled();
  });
  test("balance lookup failures do not undo a successful tip or suppress the private recipient DM", async () => {
    giveTip.mockResolvedValueOnce({ fromUser: null, toUser: 500 });
    const recipient = user("2");
    const command = interaction("give", recipient, true);
    await tipCommand.execute(command as never);
    expect(giveTip).toHaveBeenCalledTimes(1);
    expect(recipient.send).toHaveBeenCalled();
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          "**user1**: Unavailable\n**user2**: `500 z`",
        ),
      }),
    );
  });
  test("show includes the selected user's claimable balance, including an empty ledger", async () => {
    const command = interaction("show", user("2"));
    await tipCommand.execute(command as never);
    expect(getTipClaimableBalance).toHaveBeenCalledWith("123", "user2");
    const payload = command.editReply.mock.calls[0]![0] as {
      embeds: Array<{
        data: { fields: Array<{ name: string; value: string }> };
      }>;
    };
    expect(payload.embeds[0]!.data.fields.at(-1)).toMatchObject({
      name: expect.stringContaining("Claimable"),
      value: "`500 z`",
    });
  });
  test("reports blocked DMs without repeating or undoing the transfer", async () => {
    const recipient = user("2");
    recipient.send.mockRejectedValue(new Error("blocked"));
    const command = interaction("give", recipient, true);
    await tipCommand.execute(command as never);
    expect(giveTip).toHaveBeenCalledTimes(1);
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("transfer succeeded"),
      }),
    );
  });
  test("does not DM or claim success when a transfer fails", async () => {
    giveTip.mockRejectedValueOnce(new Error("insufficient"));
    const recipient = user("2");
    const command = interaction("give", recipient, true);
    await tipCommand.execute(command as never);
    expect(recipient.send).not.toHaveBeenCalled();
    expect(command.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "insufficient" }),
    );
  });
  test.each([
    "I cannot find your details in the payout sheet",
    "Unclaimed is insufficient to cover the requested amount. Current Unclaimed balance: `1,500 z`.",
    "Insufficient claimable shares: your requested tip exceeds your balance of `1,800 z`.",
    "The recipient has no payout row",
    "Inspect worksheet Secret and ledger entry tip1",
  ])("keeps deferred public transfer failures private: %s", async (detail) => {
    giveTip.mockRejectedValueOnce(new Error(detail));
    const command = interaction("give", user("2"));
    await tipCommand.execute(command as never);
    expect(command.editReply).not.toHaveBeenCalled();
    expect(command.deleteReply).toHaveBeenCalledTimes(1);
    expect(command.followUp).toHaveBeenCalledWith({
      content: detail,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });
  test("rejects missing guild members before publicly deferring or transferring", async () => {
    const command = interaction("give", user("2"));
    command.guild.members.fetch
      .mockResolvedValueOnce({ displayName: "Sender" })
      .mockRejectedValueOnce(new Error("Unknown member"));
    await tipCommand.execute(command as never);
    expect(command.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(command.deferReply).not.toHaveBeenCalled();
    expect(giveTip).not.toHaveBeenCalled();
  });
  test("still sends recovery details privately if removing the public acknowledgment fails", async () => {
    giveTip.mockRejectedValueOnce(new Error("Private recovery details"));
    const command = interaction("give", user("2"));
    command.deleteReply.mockRejectedValueOnce(new Error("Unknown message"));
    await tipCommand.execute(command as never);
    expect(command.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Private recovery details",
        flags: MessageFlags.Ephemeral,
      }),
    );
    expect(command.editReply).not.toHaveBeenCalled();
  });
  test.each(["0", "-1", "1.5", "all", "NaN", "1,00"])(
    "rejects invalid amount %s before transfer",
    async (amount) => {
      const command = interaction("give", user("2"), false, amount);
      await tipCommand.execute(command as never);
      expect(command.reply).toHaveBeenCalled();
      expect(giveTip).not.toHaveBeenCalled();
    },
  );
  test("rejects self tipping", async () => {
    const command = interaction("give", user("1"));
    await tipCommand.execute(command as never);
    expect(command.reply).toHaveBeenCalledWith({
      content: "You cannot tip yourself.",
      flags: MessageFlags.Ephemeral,
    });
    expect(command.deferReply).not.toHaveBeenCalled();
    expect(giveTip).not.toHaveBeenCalled();
  });
  test("paginates by 15 records, restricts controls and disables on expiry", async () => {
    readTipLedger.mockResolvedValue(
      Array.from({ length: 16 }, (_value, index) => record(index)),
    );
    const command = interaction();
    await tipCommand.execute(command as never);
    const payload = command.editReply.mock.calls[0]![0] as {
      content: string;
      embeds: Array<{
        data: { title: string; fields: Array<{ value: string }> };
      }>;
    };
    expect(payload.content).toContain("Showing page **1** of **2**");
    expect(payload.embeds[0]!.data.title).toBe("Tips Given/Received");
    expect(payload.embeds[0]!.data.fields[0]!.value.split("\n")).toHaveLength(
      15,
    );
    const collect = command.collector.on.mock.calls.find(
      ([event]) => event === "collect",
    )![1] as (button: unknown) => void;
    const stranger = { user: user("3"), reply: jest.fn(), update: jest.fn() };
    collect(stranger);
    expect(stranger.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(stranger.update).not.toHaveBeenCalled();
    const next = {
      user: user("1"),
      customId: "tip:interaction1:next",
      update: jest.fn(),
    };
    collect(next);
    expect(next.update).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Showing page **2** of **2**"),
        embeds: [
          expect.objectContaining({
            data: expect.objectContaining({
              title: "Tips Given/Received",
            }),
          }),
        ],
      }),
    );
    const end = command.collector.on.mock.calls.find(
      ([event]) => event === "end",
    )![1] as () => void;
    end();
    const ended = command.editReply.mock.calls[1]![0] as {
      components: Array<{ components: Array<{ data: { disabled: boolean } }> }>;
    };
    expect(
      ended.components[0]!.components.every((button) => button.data.disabled),
    ).toBe(true);
  });
});
