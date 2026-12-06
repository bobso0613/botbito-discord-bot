# Botbito Discord Bot 🤖

TypeScript Discord bot built with `discord.js` and `googleapis`. It provides payout information from a Google Sheet and a private command guide.

Payout exports retain the organizer identity for each run, and `/set share status` skips Ready DMs for negative balances. Members can use `/set notification setting` to turn those DMs off per server; see [Commands](guides/commands.md), [Payouts and Sheets](guides/payouts.md), and [Signup Sheets](guides/signup-sheets.md) for details.

After manually repairing an unconfirmed Ready payout, the organizer can use `/sendsharenotification` in its locked thread to publish the missed breakdown and notify eligible participants.

The configured payout contact can use `/releaseshare` to release a member's ready shares. Completed run columns are checked separately, reported by DM, and hidden; see [Payouts and Sheets](guides/payouts.md) for amount rules and recovery.

## Guides

Members can give unclaimed shares with `/tip give` and view their sent and received tip ledger with `/tip show`. The sender needs a payout row; missing recipient rows are added to the guild and Combined sheets before the tip is credited to Unclaimed. See [Payouts and Sheets](guides/payouts.md) for privacy, filters and recovery.

[Setup and Deployment](guides/setup.md)
[Commands](guides/commands.md)
[Payouts and Sheets](guides/payouts.md)
[Guild Schedules](guides/schedules.md)
[Signup Sheets](guides/signup-sheets.md)
[Development](guides/development.md)

## Quick Start

Use Node.js 22 or newer. Follow [Setup and Deployment](guides/setup.md) to configure the bot, credentials, and guild settings before running it.
