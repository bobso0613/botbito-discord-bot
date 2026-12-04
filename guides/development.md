# Development

[README](../README.md) | [Setup and Deployment](setup.md) | [Commands](commands.md) | [Payouts and Sheets](payouts.md) | [Guild Schedules](schedules.md) | [Signup Sheets](signup-sheets.md) | [Development](development.md)

## Project Layout 🧱

```text
src/
├── config/
│   └── discord-settings.ts
├── index.ts
├── deploy-commands.ts
├── commands/
│   ├── guildsched.command.ts
│   ├── help.command.ts
│   ├── index.ts
│   ├── mycooldowns.command.ts
│   ├── mysched.command.ts
│   ├── payout-summary.command.ts
│   ├── payout.command.ts
│   └── signup.command.ts
├── constants/
│   ├── cooldowns.ts
│   └── index.ts
├── services/
│   ├── google-sheets.service.ts
│   ├── guild-schedule-announcement.service.ts
│   ├── guild-schedule.service.ts
│   ├── payout.service.ts
│   └── signup-sheet.service.ts
├── templates/
│   ├── cooldowns.template.ts
│   ├── guild-schedule.template.ts
│   ├── payout.template.ts
│   └── signup-sheet.template.ts
├── types/
│   ├── command.ts
│   ├── cooldowns.ts
│   ├── discord-settings.ts
│   ├── google-sheets.ts
│   ├── guild-schedule.ts
│   ├── interaction-context.ts
│   ├── payout.ts
│   └── signup-sheet.ts
└── utils/
    ├── cooldowns.ts
    ├── format-zeny.ts
    ├── guild-members.ts
    ├── guild-schedule.ts
    ├── interaction-context.ts
    ├── logger.ts
    ├── payout-embed.ts
    ├── payout-sheet.ts
    ├── payout-summary.ts
    ├── server-timestamp.ts
    └── signup-sheet.ts
```

## Scripts 📜

- `npm run dev` runs the bot with `tsx watch`.
- `npm run build` compiles TypeScript to `dist/`.
- `npm start` runs the compiled bot.
- `npm run deploy-commands` registers `/help`, `/mysched`, and `/mycooldowns` globally and guild-specific payout and schedule commands in their configured guilds. After merging the combined payout-guild `/set` command, run this once to replace command registrations and remove any previously published global `/set`.
- `npm test` runs the Jest unit tests.
- `npm run test:coverage` runs Jest with coverage output for payout services and utilities.
- `npm run docs` generates TypeDoc HTML reference pages in `docs/`.
- (On hosting before running script) `/opt/cpanel/ea-nodejs22/bin/node deploy-commands.js`
- (On hosting) `nohup /opt/cpanel/ea-nodejs22/bin/node index.js & disown`

Ensure `.env`, `private/discord_settings.json`, `private/guild_schedule_settings.json`, the relevant `private/guild-settings/<guild-id>.json` files, and the Google service-account JSON are present before starting the bot.

## Git Hooks 🪝

Husky installs a pre-commit check when dependencies are installed. Every commit runs `npm run test:coverage && npm run build && npm run docs` in that order. The commit is blocked if unit tests fail, global coverage falls below 80%, TypeScript does not compile, or documentation generation fails.

## Testing 🧪

Jest unit tests are co-located with the modules they cover. The current suite verifies command permission and reply flows, zeny formatting, payout-sheet parsing and tag matching, guild-member display-name resolution, interaction context extraction, embed footer construction, payout service mapping, character note extraction from schedule entries, schedule embed formatting with character notes, personal schedule DM formatting and grouping, schedule week utility behavior, `/mysched` direct-DM command metadata, and role-based channel access control for public guild schedules. Google Sheets and Discord API boundaries are mocked, so tests do not read credentials or make external API calls.

`npm run test:coverage` enforces at least 80% global branch, function, line, and statement coverage.

## Documentation 📚

Public bot services, interaction helpers, schedule helpers, logging utilities, and embed builders use JSDoc-style comments. The shared logger adds the process ID and server timestamp to informational, warning, and error messages while preserving additional error arguments. Generate the browsable TypeScript reference with:

```bash
npm run docs
```

The generated `docs/` directory is excluded from Git; keep the source comments current when public behavior changes.
