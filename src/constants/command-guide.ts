import { COMMAND_GUIDE } from "./index.js";

/** Maps slash-command names to the category headings used by `/help`. */
export const CATEGORY_BY_COMMAND_NAME: Readonly<Record<string, string>> = {
  "/payout": "Payout",
  "/releaseshare": "Payout",
  "/tip give": "Tips",
  "/tip show": "Tips",
  "/payoutsummary": "Payout",
  "/stats": "Payout",
  "/changesharevendor": "Payout",
  "/changeshareparticipants": "Payout",
  "/resyncexport": "Payout",
  "/removeexport": "Payout",
  "/set share status": "Payout",
  "/sendsharenotification": "Payout",
  "/set notification setting": "Info",
  "/export": "Payout",
  "/guildsched": "Schedule",
  "/mysched": "Schedule",
  "/mycooldowns": "Schedule",
  "/guildsetting show": "Administration",
  "/guildsetting set payout-channel-id": "Payout",
  "/guildsetting set tracked-category": "Administration",
  "/guildsetting set excluded-channels": "Administration",
  "/guildsetting set schedule-channels": "Administration",
  "/guildsetting set role-restricted-channels": "Administration",
  "/guildsetting clear tracked-category": "Administration",
  "/guildsetting clear excluded-channels": "Administration",
  "/guildsetting clear schedule-channels": "Administration",
  "/guildsetting clear role-restricted-channels": "Administration",
  "/guildsetting set cooldown-instance-types": "Cooldown",
  "/guildsetting set multiplier-instance-types": "Cooldown",
  "/guildsetting clear cooldown-instance-types": "Cooldown",
  "/guildsetting clear multiplier-instance-types": "Cooldown",
  "/guildsetting remove cooldown-instance-type": "Cooldown",
  "/help": "Info",
  "/newrun": "Signup Sheet",
  "/change all": "Signup Sheet",
  "/change roster": "Signup Sheet",
  "/change position": "Signup Sheet",
  "/name": "Signup Sheet",
  "/note": "Signup Sheet",
  "/setpic": "Signup Sheet",
  "/color": "Signup Sheet",
  "/setservertimezone": "Signup Sheet",
  "/setinstancetype": "Signup Sheet",
  "/clear": "Signup Sheet",
  "/swaporganizer": "Signup Sheet",
  "/show": "Signup Sheet",
  "/add": "Signup Roster",
  "/remove": "Signup Roster",
  "/swap": "Signup Roster",
  "/charnote": "Signup Roster",
  "/removecharnote": "Signup Roster",
  "/tbc": "Signup Roster",
  "/removetbc": "Signup Roster",
  "/ping": "Signup Roster",
  "/postpone": "Signup Schedule",
  "/next": "Signup Schedule",
  "/gonow": "Signup Schedule",
  "/sdt": "Signup Schedule",
  "/when": "Signup Schedule",
};

/** Category ordering shared by the Discord help response and public web API. */
export const CATEGORY_ORDER = [
  "Payout",
  "Tips",
  "Schedule",
  "Administration",
  "Cooldown",
  "Signup Roster",
  "Signup Schedule",
  "Signup Sheet",
  "Info",
] as const;

const ADMIN_COMMANDS = new Set([
  "/guildsetting show",
  "/guildsetting set payout-channel-id",
  "/guildsetting set tracked-category",
  "/guildsetting set excluded-channels",
  "/guildsetting set schedule-channels",
  "/guildsetting set role-restricted-channels",
  "/guildsetting clear tracked-category",
  "/guildsetting clear excluded-channels",
  "/guildsetting clear schedule-channels",
  "/guildsetting clear role-restricted-channels",
  "/guildsetting set cooldown-instance-types",
  "/guildsetting set multiplier-instance-types",
  "/guildsetting clear cooldown-instance-types",
  "/guildsetting clear multiplier-instance-types",
  "/guildsetting remove cooldown-instance-type",
  "/releaseshare",
]);

const RUN_ORGANIZER_COMMANDS = new Set([
  "/changesharevendor",
  "/changeshareparticipants",
  "/resyncexport",
  "/removeexport",
  "/set share status",
  "/sendsharenotification",
  "/export",
  "/newrun",
  "/change all",
  "/change roster",
  "/change position",
  "/clear",
  "/name",
  "/note",
  "/setpic",
  "/color",
  "/setservertimezone",
  "/setinstancetype",
  "/postpone",
  "/next",
  "/gonow",
  "/sdt",
  "/swaporganizer",
]);

const getAudience = (name: string): "Admin" | "Run Organizer" | "Member" => {
  if (ADMIN_COMMANDS.has(name)) return "Admin";
  if (RUN_ORGANIZER_COMMANDS.has(name)) return "Run Organizer";
  return "Member";
};

/**
 * Returns the current command guide grouped in the same order as `/help`.
 * @returns Ordered command categories with a web-facing audience for each command.
 */
export const getCommandCategories = () =>
  CATEGORY_ORDER.map((category) => ({
    name: category,
    commands: COMMAND_GUIDE.filter(
      (command) =>
        (CATEGORY_BY_COMMAND_NAME[command.name] ?? "Info") === category,
    ).map((command) => ({ ...command, audience: getAudience(command.name) })),
  })).filter((category) => category.commands.length > 0);
