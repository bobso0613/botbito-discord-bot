import { describe, expect, it, jest } from "@jest/globals";
import { DISCORD_SETTINGS } from "../config/discord-settings.js";
import { MessageFlags, type ModalBuilder } from "discord.js";
import type { InstanceType } from "../constants/cooldowns.js";
import {
  INSTANCE_TYPE_NONE_VALUE,
  SIGNUP_CANCEL_SETUP_BUTTON_ID,
  SIGNUP_INSTANCE_TYPE_BACK_BUTTON_ID,
  SETUP_MODAL_ID,
  CHANGE_ALL_MODAL_ID,
  SIGNUP_MODAL_ADD_ID,
} from "../constants/signup.js";
import type { SignupSheet } from "../types/signup-sheet.js";
import {
  buildInstanceTypeSelectRow,
  buildRosterPromptButtons,
  buildSetupPromptButtons,
  handleSignupInstanceTypeButton,
  handleSignupInstanceTypeBackButton,
  handleSignupInstanceTypeSelect,
  handleSignupRosterButton,
  handleSignupEditPartySetupButton,
  handleSignupRosterMessage,
  handleSignupModal,
  handleSignupCancelSetupButton,
  handleSignupAddConfirmButton,
  handleSignupAddCancelButton,
  parseSetup,
  pendingRosterUsers,
  pendingSetupDrafts,
  pendingSetupSnapshots,
  showSetup,
} from "./signup-setup.service.js";

const createSheet = (): SignupSheet => ({
  guildId: "guild-id",
  channelId: "channel-id",
  title: "Existing run",
  organizerId: "organizer-id",
  organizerName: "Organizer",
  organizerAvatarUrl: "https://example.com/organizer.png",
  partySizes: [2],
  slots: [
    {
      number: 1,
      role: "Tank",
      signupUserId: null,
      signupDisplayName: null,
      charNote: null,
    },
    {
      number: 2,
      role: "Healer",
      signupUserId: "member-id",
      signupDisplayName: "Member",
      charNote: null,
    },
  ],
  reserves: [],
  notes: null,
  thumbnailUrl: null,
  color: null,
  instanceType: null,
  timestamp: null,
  scheduleTimezone: null,
  serverTimezone: "GMT",
});

const createModalInteraction = (values: Record<string, string>) =>
  ({
    guildId: "guild-id",
    channelId: "channel-id",
    user: {
      id: "organizer-id",
      displayName: "Organizer",
      displayAvatarURL: jest
        .fn()
        .mockReturnValue("https://example.com/avatar.png"),
    },
    fields: {
      getTextInputValue: jest.fn((name: string) => values[name] ?? ""),
    },
  }) as never;

describe("signup setup service", () => {
  beforeEach(() => {
    pendingSetupDrafts.clear();
    pendingSetupSnapshots.clear();
    pendingRosterUsers.clear();
  });

  it.each([undefined, null, "different-organizer-id"])(
    "does not replace an existing sheet's organizer with the editor (stored ID: %s)",
    (organizerId) => {
      const sheet = createSheet();
      sheet.organizerId = organizerId;
      sheet.organizerName = "Different Organizer";
      const result = parseSetup(
        createModalInteraction({
          title: "Edited Run",
          datetime: "TBD",
          timezone: "GMT",
          parties: "1",
          sizes: "2",
        }),
        sheet,
      );
      expect(result).toMatchObject({
        sheet: {
          organizerId: organizerId ?? null,
          organizerName: "Different Organizer",
          organizerAvatarUrl: sheet.organizerAvatarUrl,
        },
      });
    },
  );

  it("assigns the creator as organizer for a new run", () => {
    const result = parseSetup(
      createModalInteraction({
        title: "New Run",
        datetime: "TBD",
        timezone: "GMT",
        parties: "1",
        sizes: "2",
      }),
    );
    expect(result).toMatchObject({
      sheet: { organizerId: "organizer-id", organizerName: "Organizer" },
    });
  });

  it("builds the setup controls and roster prompt cancel button", () => {
    expect(
      buildSetupPromptButtons().components.map(
        (button) => (button.data as { label?: string }).label,
      ),
    ).toEqual([
      "Edit Roster",
      "Edit Party Setup",
      "Set Instance Type",
      "Save Changes",
      "Cancel",
    ]);
    expect(
      buildRosterPromptButtons().components.map(
        (button) => (button.data as { label?: string }).label,
      ),
    ).toEqual(["Cancel"]);
  });

  it.each([
    handleSignupRosterButton,
    handleSignupEditPartySetupButton,
    handleSignupInstanceTypeButton,
    handleSignupInstanceTypeBackButton,
    handleSignupInstanceTypeSelect,
    handleSignupCancelSetupButton,
  ])("rejects setup controls belonging to another user", async (handler) => {
    pendingSetupDrafts.set("guild-id:channel-id", createSheet());
    pendingRosterUsers.set("guild-id:channel-id", "organizer-id");
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "other" },
      reply: jest.fn(),
    };
    await handler(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "This roster setup expired or belongs to another user.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    handleSignupRosterButton,
    handleSignupEditPartySetupButton,
    handleSignupInstanceTypeButton,
    handleSignupInstanceTypeBackButton,
    handleSignupInstanceTypeSelect,
    handleSignupCancelSetupButton,
    handleSignupAddConfirmButton,
    handleSignupAddCancelButton,
  ])("ignores setup controls outside a guild", async (handler) => {
    const interaction = {
      guildId: null,
      channelId: "channel-id",
      reply: jest.fn(),
    };
    await handler(interaction as never);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("reopens a setup draft for its owner", async () => {
    pendingSetupDrafts.set("guild-id:channel-id", createSheet());
    pendingRosterUsers.set("guild-id:channel-id", "organizer-id");
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "organizer-id" },
      showModal: jest.fn(),
    };
    await handleSignupEditPartySetupButton(interaction as never);
    expect(interaction.showModal).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ custom_id: "signup-change-all" }),
      }),
    );
  });

  it("reports invalid setup modal values and invalid TBC text", async () => {
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      customId: SETUP_MODAL_ID,
      user: {
        id: "organizer-id",
        displayName: "Organizer",
        displayAvatarURL: jest.fn(),
      },
      fields: { getTextInputValue: jest.fn(() => "") },
      deferReply: jest.fn(),
      editReply: jest.fn(),
      reply: jest.fn(),
    };
    await handleSignupModal(interaction as never);
    expect(interaction.editReply).toHaveBeenCalledWith(expect.any(String));
    interaction.customId = SIGNUP_MODAL_ADD_ID;
    interaction.fields.getTextInputValue.mockReturnValue("maybe");
    await handleSignupModal(interaction as never);
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "TBC must be true, false, yes, no, 1, 0, or tbc.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("creates a pending setup draft from a valid modal submission", async () => {
    const values: Record<string, string> = {
      title: "New Run",
      datetime: "TBD",
      timezone: "GMT",
      parties: "1",
      sizes: "2",
    };
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      customId: SETUP_MODAL_ID,
      user: {
        id: "organizer-id",
        displayName: "Organizer",
        displayAvatarURL: () => "https://example.com/avatar.png",
      },
      fields: { getTextInputValue: (name: string) => values[name] ?? "" },
      deferReply: jest.fn(),
      editReply: jest.fn(),
    };
    await handleSignupModal(interaction as never);
    expect(pendingSetupDrafts.get("guild-id:channel-id")).toMatchObject({
      title: "New Run",
      partySizes: [2],
    });
    expect(pendingRosterUsers.get("guild-id:channel-id")).toBe("organizer-id");
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ components: [expect.anything()] }),
    );
  });

  it("reopens a pending draft without losing its organizer", async () => {
    const sheet = createSheet();
    pendingSetupDrafts.set("guild-id:channel-id", sheet);
    const values: Record<string, string> = {
      title: "Renamed Run",
      datetime: "TBD",
      timezone: "GMT",
      parties: "1",
      sizes: "2",
    };
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      customId: CHANGE_ALL_MODAL_ID,
      user: {
        id: "editor",
        displayName: "Editor",
        displayAvatarURL: () => "https://example.com/editor.png",
      },
      fields: { getTextInputValue: (name: string) => values[name] ?? "" },
      deferReply: jest.fn(),
      editReply: jest.fn(),
    };
    await handleSignupModal(interaction as never);
    expect(pendingSetupDrafts.get("guild-id:channel-id")).toMatchObject({
      title: "Renamed Run",
      organizerId: "organizer-id",
      organizerName: "Organizer",
    });
  });

  it("reports an expired pending setup cancellation to its owner", async () => {
    pendingRosterUsers.set("guild-id:channel-id", "organizer-id");
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "organizer-id" },
      deferUpdate: jest.fn(),
      editReply: jest.fn(),
    };
    await handleSignupCancelSetupButton(interaction as never);
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("no longer pending"),
      }),
    );
  });

  it("rejects invalid pending roster text and ignores unrelated messages", async () => {
    const key = "guild-id:channel-id";
    pendingRosterUsers.set(key, "organizer-id");
    pendingSetupDrafts.set(key, createSheet());
    const message = {
      guildId: "guild-id",
      channelId: "channel-id",
      author: { id: "organizer-id", bot: false },
      content: "not a roster",
      reply: jest.fn(),
    };
    await handleSignupRosterMessage(message as never);
    expect(message.reply).toHaveBeenCalledWith(
      expect.stringContaining("Roster lines must be continuous"),
    );
    message.reply.mockClear();
    message.author.bot = true;
    await handleSignupRosterMessage(message as never);
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("preselects the current instance type in the setup menu", () => {
    const select = buildInstanceTypeSelectRow("Endless Tower").components[0];
    const options = select?.toJSON().options ?? [];

    expect(
      options.find((option) => option.value === "Endless Tower"),
    ).toMatchObject({
      default: true,
    });
    expect(
      options.find((option) => option.value === INSTANCE_TYPE_NONE_VALUE),
    ).toMatchObject({
      default: false,
    });
  });

  it("shows a Back button beneath the instance type menu", async () => {
    const key = "guild-id:channel-id";
    pendingSetupDrafts.set(key, createSheet());
    pendingRosterUsers.set(key, "organizer-id");
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "organizer-id" },
      deferUpdate: jest.fn(),
      editReply: jest.fn(),
    };

    await handleSignupInstanceTypeButton(interaction as never);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        components: [
          expect.anything(),
          expect.objectContaining({
            components: [
              expect.objectContaining({
                data: expect.objectContaining({
                  custom_id: SIGNUP_INSTANCE_TYPE_BACK_BUTTON_ID,
                  label: "Back to Setup",
                }),
              }),
            ],
          }),
        ],
      }),
    );
  });

  it("returns from instance selection to the setup controls", async () => {
    const key = "guild-id:channel-id";
    pendingSetupDrafts.set(key, createSheet());
    pendingRosterUsers.set(key, "organizer-id");
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "organizer-id" },
      deferUpdate: jest.fn(),
      editReply: jest.fn(),
    };

    await handleSignupInstanceTypeBackButton(interaction as never);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.any(String),
        components: [expect.anything()],
      }),
    );
  });

  it("preselects multiple instance types and allows multiple selections", () => {
    const select = buildInstanceTypeSelectRow([
      "Endless Tower",
      "Endless Cellar",
    ]).components[0]!.toJSON();
    expect(select.max_values).toBeGreaterThan(1);
    expect(
      select.options
        .filter((option) => option.default)
        .map((option) => option.value),
    ).toEqual(["Endless Tower", "Endless Cellar"]);
  });

  it("caps legacy saved defaults without mutating the saved selections", () => {
    const saved = ["First", "Second", "Third"];
    const types = saved.map((name) => ({
      name,
      emoji: "",
      keywords: [],
      maxAttempts: 1,
    }));
    const select = buildInstanceTypeSelectRow(
      saved,
      types,
    ).components[0]!.toJSON();
    expect(select.max_values).toBe(2);
    expect(
      select.options
        .filter((option) => option.default)
        .map((option) => option.value),
    ).toEqual(["First", "Second"]);
    expect(saved).toEqual(["First", "Second", "Third"]);
  });

  it.each([
    {
      values: ["Endless Tower", "Endless Cellar"],
      expected: ["Endless Tower", "Endless Cellar"],
    },
    { values: [INSTANCE_TYPE_NONE_VALUE], expected: null },
    {
      values: [INSTANCE_TYPE_NONE_VALUE, "Endless Tower"],
      expected: "Endless Tower",
    },
  ])(
    "stores multiple instance selections or None: $values",
    async ({ values, expected }) => {
      const key = "guild-id:channel-id";
      const sheet = createSheet();
      pendingSetupDrafts.set(key, sheet);
      pendingRosterUsers.set(key, "organizer-id");
      await handleSignupInstanceTypeSelect({
        guildId: "guild-id",
        channelId: "channel-id",
        user: { id: "organizer-id" },
        values,
        deferUpdate: jest.fn(),
        editReply: jest.fn(),
      } as never);
      expect(sheet.instanceType).toEqual(expected);
    },
  );

  it.each([
    {
      organizerName: "Organizer",
      types: Array.from({ length: 24 }, (_, index) => ({
        name: `Instance Type ${String(index).padStart(2, "0")} Name`,
        keywords: [],
        maxAttempts: 1,
        emoji: "x".repeat(65),
      })),
      values: Array.from(
        { length: 24 },
        (_, index) => `Instance Type ${String(index).padStart(2, "0")} Name`,
      ),
    },
    {
      organizerName: "Organizer".repeat(260),
      types: [
        {
          name: "Endless Tower",
          keywords: ["ET"],
          maxAttempts: 3,
          emoji: "🪜",
        },
      ],
      values: ["Endless Tower"],
    },
  ])(
    "rejects instance metadata that exceeds embed limits",
    async ({ organizerName, types, values }) => {
      const guildId = "guild-id";
      const settings = DISCORD_SETTINGS.cooldownInstanceTypesByGuild as Record<
        string,
        readonly InstanceType[]
      >;
      const previousTypes = settings[guildId];
      settings[guildId] = types;
      const key = `${guildId}:channel-id`;
      const sheet = createSheet();
      sheet.organizerName = organizerName;
      pendingSetupDrafts.set(key, sheet);
      pendingRosterUsers.set(key, "organizer-id");
      const interaction = {
        guildId,
        channelId: "channel-id",
        user: { id: "organizer-id" },
        values,
        deferUpdate: jest.fn(),
        editReply: jest.fn(),
      };

      try {
        await handleSignupInstanceTypeSelect(interaction as never);

        expect(sheet.instanceType).toBeNull();
        expect(interaction.editReply).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining("exceed Discord's embed limits"),
          }),
        );
      } finally {
        if (previousTypes) settings[guildId] = previousTypes;
        else delete settings[guildId];
        pendingSetupDrafts.delete(key);
        pendingRosterUsers.delete(key);
      }
    },
  );

  it("parses a valid new setup submission", () => {
    const result = parseSetup(
      createModalInteraction({
        title: "Friday Endless Tower",
        datetime: "10/09 20:00 GMT+8",
        timezone: "GMT+8",
        parties: "2",
        sizes: "6,6",
      }),
    );

    expect(result).toMatchObject({
      sheet: {
        guildId: "guild-id",
        channelId: "channel-id",
        title: "Friday Endless Tower",
        partySizes: [6, 6],
        serverTimezone: "GMT+8",
      },
    });
  });

  it("rejects setup submissions with more than 8 parties", () => {
    const result = parseSetup(
      createModalInteraction({
        title: "Friday Endless Tower",
        datetime: "10/09 20:00 GMT+8",
        timezone: "GMT+8",
        parties: "9",
        sizes: "1,1,1,1,1,1,1,1,1",
      }),
    );

    expect(result).toEqual({ error: "A maximum of 8 parties is allowed." });
  });

  it("allows an existing 10-party count to fit its setup modal prefill", async () => {
    const interaction = { showModal: jest.fn() };

    await showSetup(interaction as never, {
      ...createSheet(),
      partySizes: Array.from({ length: 10 }, () => 1),
    });

    const modal = interaction.showModal.mock.calls[0]![0] as ModalBuilder;
    const partyCountField = modal
      .toJSON()
      .components.find(
        (component) =>
          "label" in component && component.label === "Number of parties",
      );
    expect(partyCountField).toMatchObject({
      component: expect.objectContaining({ value: "10", max_length: 2 }),
    });
  });

  it("shows a blank creation modal when no setup exists", async () => {
    const interaction = { showModal: jest.fn() };
    await showSetup(interaction as never);
    expect(interaction.showModal).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          custom_id: SETUP_MODAL_ID,
          title: "Create signup sheet",
        }),
      }),
    );
  });

  it("requires a valid scheduled time when creating a new sheet", () => {
    const result = parseSetup(
      createModalInteraction({
        title: "Friday Endless Tower",
        datetime: "",
        timezone: "GMT",
        parties: "1",
        sizes: "6",
      }),
    );

    expect(result).toEqual(
      expect.objectContaining({ error: expect.any(String) }),
    );
  });

  it("rejects party sizes when their count does not match the party count", () => {
    const result = parseSetup(
      createModalInteraction({
        title: "Friday Endless Tower",
        datetime: "10/09 20:00 GMT+8",
        timezone: "GMT+8",
        parties: "2",
        sizes: "12",
      }),
    );

    expect(result).toEqual({
      error:
        "Number of parties (2) must match the number of party sizes (1). Enter one size for each party, separated by commas, e.g. 12,6.",
    });
  });

  it("prevents an edit from dropping an occupied party slot", () => {
    const result = parseSetup(
      createModalInteraction({
        title: "Existing run",
        datetime: "TBD",
        timezone: "GMT",
        parties: "1",
        sizes: "1",
      }),
      createSheet(),
    );

    expect(result).toEqual({
      error:
        "Reducing party sizes would drop signups in slot(s): 02: Healer. Remove or move those players before shrinking party sizes.",
    });
  });

  it("updates a pending draft's selected instance type and restores setup controls", async () => {
    const key = "guild-id:channel-id";
    const sheet = createSheet();
    pendingSetupDrafts.set(key, sheet);
    pendingRosterUsers.set(key, "organizer-id");
    const interaction = {
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "organizer-id" },
      values: ["Endless Tower"],
      deferUpdate: jest.fn(),
      editReply: jest.fn(),
    };

    await handleSignupInstanceTypeSelect(interaction as never);

    expect(sheet.instanceType).toBe("Endless Tower");
    expect(interaction.deferUpdate).toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ components: [expect.anything()] }),
    );
  });

  it("rejects roster edits from anyone other than the pending setup owner", async () => {
    const reply = jest.fn();

    await handleSignupRosterButton({
      guildId: "guild-id",
      channelId: "channel-id",
      user: { id: "other-user-id" },
      reply,
    } as never);

    expect(reply).toHaveBeenCalledWith({
      content: "This roster setup expired or belongs to another user.",
      flags: MessageFlags.Ephemeral,
    });
  });
});
