import { describe, expect, test } from "@jest/globals";
import type { TipRecord } from "../types/tip.js";
import {
  buildTipConfirmationMessage,
  buildTipPage,
  buildTipPageComponents,
  buildTipPageContent,
  buildTipRecipientMessage,
} from "./tip.template.js";
import { formatTipTimestamp } from "../utils/tip.js";
import { PAYOUT_CLAIMABLE_EMOJI } from "./payout.template.js";

const sender = {
  id: "1",
  username: "alice",
  discordTag: "alice",
  globalName: null,
  displayName: "Alice",
  userId: "1",
  userAvatarUrl: "https://example.com/alice.png",
  guildId: "123",
  guildName: "Test Guild",
  guildIconUrl: "https://example.com/guild.png",
};
const recipient = {
  ...sender,
  id: "2",
  userId: "2",
  username: "bob",
  displayName: "Bob",
};
const record: TipRecord = {
  id: "tip1",
  guildId: "123",
  fromUser: sender,
  toUser: recipient,
  amount: 100,
  tipDate: new Date(0).toISOString(),
  status: "confirmed",
};

describe("tip templates", () => {
  test("uses payout-style author, thumbnail and guild footer with the Tips title", () => {
    const embed = buildTipPage([record], sender, "1", 0, 500).toJSON();
    expect(embed).toMatchObject({
      author: { name: "\u{1f4b5} Alice (@alice)" },
      title: "Tips Given/Received",
      thumbnail: { url: sender.userAvatarUrl },
      footer: {
        text: "Test Guild\nBest viewed on desktop; mobile stacks columns.",
        icon_url: sender.guildIconUrl,
      },
      timestamp: expect.any(String),
    });
    expect(
      buildTipPage([], { ...sender, guildIconUrl: null }, "1", 0, 500).toJSON()
        .footer,
    ).toEqual({
      text: "Test Guild\nBest viewed on desktop; mobile stacks columns.",
    });
  });
  test("shows From only when needed for the selected user or another sender", () => {
    expect(
      buildTipPage([record], sender, "1", 0, 500).data.fields?.[0]?.name,
    ).not.toContain("From");
    expect(
      buildTipPage([record], recipient, "2", 0, 500).data.fields?.[0]?.name,
    ).toContain("From");
    expect(
      buildTipPage([record], recipient, "2", 0, 500).data.fields?.[0]?.value,
    ).toBe(
      "[@Alice](https://discord.com/users/1) -> [@Bob](https://discord.com/users/2)",
    );
    const received = { ...record, fromUser: recipient, toUser: sender };
    expect(
      buildTipPage([received], sender, "1", 0, 500).data.fields?.[0]?.name,
    ).toContain("From");
  });
  test("renders signed amounts, native timestamps and current claimable without changing raw amounts", () => {
    const sent = buildTipPage([record], sender, "1", 0, 500).toJSON();
    const received = buildTipPage([record], recipient, "1", 0, 600).toJSON();
    expect(sent.fields?.[1]).toMatchObject({
      name: "Amount",
      value: "`-100 z`",
      inline: true,
    });
    expect(received.fields?.[1]?.value).toBe("`+100 z`");
    expect(sent.fields?.[2]).toMatchObject({
      name: "Date",
      value: "<t:0:R>",
      inline: true,
    });
    expect(sent.fields?.at(-1)).toMatchObject({
      name: expect.stringContaining("Claimable"),
      value: "`500 z`",
    });
    expect(record.amount).toBe(100);
    expect(formatTipTimestamp("<t:1796448240:R>")).toBe("<t:1796448240:R>");
  });
  test("shows saved names without requiring Discord to resolve user IDs", () => {
    const records = [record, { ...record, id: "tip2" }];
    expect(
      buildTipPage(records, sender, "1", 0, 500).data.fields?.[0]?.value,
    ).toBe(
      "[@Bob](https://discord.com/users/2)\n[@Bob](https://discord.com/users/2)",
    );
    const fallback = { ...recipient, displayName: " ", globalName: "Keira" };
    expect(
      buildTipPage([{ ...record, toUser: fallback }], sender, "1", 0, 500).data
        .fields?.[0]?.value,
    ).toBe("[@Keira](https://discord.com/users/2)");
    expect(
      buildTipPage(
        [{ ...record, toUser: { ...fallback, globalName: null } }],
        sender,
        "1",
        0,
        500,
      ).data.fields?.[0]?.value,
    ).toBe("[@bob](https://discord.com/users/2)");
    expect(
      buildTipPage(
        [
          {
            ...record,
            toUser: {
              ...fallback,
              globalName: null,
              username: "",
              discordTag: "keira",
            },
          },
        ],
        sender,
        "1",
        0,
        500,
      ).data.fields?.[0]?.value,
    ).toBe("[@keira](https://discord.com/users/2)");
    expect(
      buildTipPage(
        [{ ...record, toUser: { ...recipient, displayName: "*Bob*\nTest" } }],
        sender,
        "1",
        0,
        500,
      ).data.fields?.[0]?.value,
    ).toBe("[@\\*Bob\\* Test](https://discord.com/users/2)");
  });
  test("renders at most 15 records and preserves the empty state", () => {
    const records = Array.from({ length: 16 }, () => record);
    expect(
      buildTipPage(records, sender, "1", 0, 500).data.fields?.[0]?.value.split(
        "\n",
      ),
    ).toHaveLength(15);
    const last = buildTipPage(records, sender, "1", 1, 500).data;
    expect(last.title).toBe("Tips Given/Received");
    expect(buildTipPageContent(records.length, sender, 1)).toBe(
      "Showing page **2** of **2** tips of Alice:",
    );
    expect(last.fields?.[0]?.value.split("\n")).toHaveLength(1);
    expect(buildTipPage([], sender, "1", 0, 500).data.description).toBe(
      "No tips found.",
    );
  });
  test("keeps all aligned columns within Discord's field and embed limits", () => {
    const records = Array.from({ length: 15 }, () => ({
      ...record,
      fromUser: {
        ...sender,
        id: "12345678901234567890",
        displayName: "*".repeat(100),
      },
      toUser: {
        ...recipient,
        id: "22345678901234567890",
        displayName: "Long recipient name ".repeat(10),
      },
      amount: Number.MAX_SAFE_INTEGER,
      tipDate: "<t:1796448240:R>",
    }));
    const embed = buildTipPage(records, sender, "1", 0, 500);
    const fields = embed.toJSON().fields!;
    for (const field of fields)
      expect(field.value.length).toBeLessThanOrEqual(1024);
    const ledgerFields = fields.slice(0, -1);
    for (const field of ledgerFields) {
      expect(field.inline).toBe(true);
    }
    expect(
      ledgerFields
        .filter((field) => field.name === "From -> To")
        .reduce((total, field) => total + field.value.split("\n").length, 0),
    ).toBe(15);
    for (let index = 0; index < ledgerFields.length; index += 3) {
      const count = ledgerFields[index]!.value.split("\n").length;
      expect(ledgerFields[index + 1]!.value.split("\n")).toHaveLength(count);
      expect(ledgerFields[index + 2]!.value.split("\n")).toHaveLength(count);
    }
    expect(fields.length).toBeLessThanOrEqual(25);
    expect(embed.length).toBeLessThanOrEqual(6000);
    expect(
      buildTipPage([], sender, "1", 0, null).data.fields?.at(-1)?.value,
    ).toBe("Unavailable");
  });
  test("hides single-page controls and disables boundaries or expired controls", () => {
    expect(buildTipPageComponents("request", 0, 1)).toEqual([]);
    const first = buildTipPageComponents("request", 0, 2)[0]!.toJSON()
      .components;
    expect(first).toMatchObject([
      { custom_id: "tip:request:previous", disabled: true },
      { custom_id: "tip:request:next", disabled: false },
    ]);
    const last = buildTipPageComponents("request", 1, 2)[0]!.toJSON()
      .components;
    expect(last).toMatchObject([{ disabled: false }, { disabled: true }]);
    expect(
      buildTipPageComponents("request", 0, 2, true)[0]!.toJSON().components,
    ).toMatchObject([{ disabled: true }, { disabled: true }]);
  });
  test("formats confirmation text and reports DM failure only when requested", () => {
    expect(buildTipConfirmationMessage(sender, recipient, 100)).toBe(
      "<@1> gave <@2> `100 z`.",
    );
    expect(buildTipConfirmationMessage(sender, recipient, 100, true)).toContain(
      "transfer succeeded, but the recipient's DM could not be delivered",
    );
    expect(
      buildTipRecipientMessage(
        { ...sender, displayName: "*Alice*" },
        1000,
        "*Guild*",
        600,
      ),
    ).toBe(
      `\\*Alice\\* (<@1>) gave you \`1,000 z\` in \\*Guild\\*.\n${PAYOUT_CLAIMABLE_EMOJI} New claimable balance: \`600 z\``,
    );
    expect(buildTipRecipientMessage(sender, 100, "Guild", null)).toContain(
      `\n${PAYOUT_CLAIMABLE_EMOJI} New claimable balance: Unavailable`,
    );
    expect(
      buildTipConfirmationMessage(sender, recipient, 100, false, {
        fromUser: 500,
        toUser: 600,
      }),
    ).toContain(
      `\n\n${PAYOUT_CLAIMABLE_EMOJI} New claimable balances:\n**alice**: \`500 z\`\n**bob**: \`600 z\``,
    );
    expect(
      buildTipConfirmationMessage(
        { ...sender, globalName: "*Alice*" },
        recipient,
        100,
        false,
        { fromUser: 500, toUser: null },
      ),
    ).toContain("**\\*Alice\\***: `500 z`\n**bob**: Unavailable");
  });
});
