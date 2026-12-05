import { TimestampStyles, time } from "discord.js";

/**
 * Reads a tip's Discord timestamp or a legacy UTC ISO date as Unix milliseconds.
 * @param date Persisted tip date, accepting both current and legacy ledger formats.
 * @returns Unix milliseconds, or NaN for an invalid date.
 */
export const getTipDateMilliseconds = (date: string): number => {
  const timestamp = /^<t:(\d+):R>$/.exec(date);
  return timestamp ? Number(timestamp[1]) * 1000 : Date.parse(date);
};

/**
 * Formats an absolute tip date using Discord's live relative timestamp syntax.
 * @param date Unix milliseconds or a supported persisted ledger date.
 * @returns Discord relative timestamp, interpreted in the viewer's client.
 */
export const formatTipTimestamp = (date: string | number): string => {
  const milliseconds =
    typeof date === "number" ? date : getTipDateMilliseconds(date);
  return time(Math.floor(milliseconds / 1000), TimestampStyles.RelativeTime);
};
