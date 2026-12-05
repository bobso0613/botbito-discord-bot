import type { Command } from "../types/command.js";
import { exportCommand } from "./export.command.js";
import { guildSettingCommand } from "./guildsetting.command.js";
import { guildSchedCommand } from "./guildsched.command.js";
import { helpCommand } from "./help.command.js";
import { myCooldowsCommand } from "./mycooldowns.command.js";
import { mySchedCommand } from "./mysched.command.js";
import { payoutCommand } from "./payout.command.js";
import { releaseShareCommand } from "./release-share.command.js";
import { tipCommand } from "./tip.command.js";
import { payoutSummaryCommand } from "./payout-summary.command.js";
import { statsCommand } from "./stats.command.js";
import { setShareStatusCommand } from "./share-status.command.js";
import { sendShareNotificationCommand } from "./send-share-notification.command.js";
import { removeExportCommand } from "./remove-export.command.js";
import {
  changeShareParticipantsCommand,
  changeShareVendorCommand,
  resyncExportCommand,
} from "./payout-thread.command.js";
import { signupCommands } from "./signup.command.js";

export const commands: Command[] = [
  exportCommand,
  guildSettingCommand,
  payoutCommand,
  releaseShareCommand,
  tipCommand,
  payoutSummaryCommand,
  statsCommand,
  changeShareVendorCommand,
  changeShareParticipantsCommand,
  resyncExportCommand,
  removeExportCommand,
  setShareStatusCommand,
  sendShareNotificationCommand,
  guildSchedCommand,
  mySchedCommand,
  myCooldowsCommand,
  helpCommand,
  ...signupCommands,
];
