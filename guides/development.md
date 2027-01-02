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
- `npm run dev:web-api` runs the dashboard API from `src/web-api/index.ts`.
  Keep the gateway bot entrypoint at `src/index.ts`.
- `npm run start:web-api` runs the compiled API from `dist/web-api/index.js`.
- `npm run deploy-commands` registers `/help`, `/mysched`, and `/mycooldowns` globally and guild-specific payout and schedule commands in their configured guilds. After merging the combined payout-guild `/set` command, run this once to replace command registrations and remove any previously published global `/set`.
- `npm test` runs the Jest unit tests.
- `npm run test:coverage` runs Jest with coverage output for payout services and utilities.
- `npm run docs` generates TypeDoc HTML reference pages in `docs/`.
- (On hosting before running script) `/opt/cpanel/ea-nodejs22/bin/node deploy-commands.js`
- (On hosting) `nohup /opt/cpanel/ea-nodejs22/bin/node index.js & disown`
- (On hosting - web-api) `cd web-api` then `nohup /opt/cpanel/ea-nodejs22/bin/node index.js & disown`. Configure the required web API environment variables described below on the host.

Ensure `.env`, `private/discord_settings.json`, `private/guild_schedule_settings.json`, the relevant `private/guild-settings/<guild-id>.json` files, verified `private/payout-identities/<guild-id>.json` mappings, and the Google service-account JSON are present before starting the bot. Missing payout-identity files are created by the bot after the next successful payout export sync or tip intent save. Dashboard history is backfilled only in memory; legacy/manual rows may require an administrator mapping as described in [Payouts and Sheets](payouts.md). The web API resolves these files from the project root, so its `private/` directory must remain at that root rather than under `web-api/`.

The dashboard API requires `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`,
`DISCORD_CLIENT_SECRET`, `DISCORD_OAUTH_REDIRECT_URI`, `BOT_INTERNAL_API_TOKEN`,
and `WEB_SESSION_SECRET`. `BOT_INTERNAL_API_TOKEN` must match the bot process,
and `WEB_SESSION_SECRET` must contain at least 32 characters. Optional runtime
settings are `WEB_API_PORT` (default `3001`), `BOT_INTERNAL_URL` (default
`http://127.0.0.1:3211`), `WEB_APP_ORIGIN`, `HTTPS_KEY_FILE`, and
`HTTPS_CERT_FILE`. `WEB_APP_ORIGIN` should contain the full post-login
dashboard URL, including its deployment path; credentialed CORS uses only the
URL's origin component. See [Setup and Deployment](setup.md) for the shared
`.env` configuration. Like the replay parser service,
the `dev:web-api` runtime defaults to HTTPS on localhost port 3001. It first
reads `private.key` and `certificate.cert`, or `HTTPS_KEY_FILE` and
`HTTPS_CERT_FILE` when configured. If no files or explicit TLS settings exist,
it generates a one-year localhost certificate. Production-style startup uses
HTTP on loopback for the reverse proxy. `WEB_APP_ORIGIN` enables credentialed
browser CORS.
OAuth sessions are stored in encrypted files under `private/web-sessions/`.
This supports restarts of the single web process; multi-instance deployment
still requires a shared transactional session store.

All dashboard reads are normalized from existing bot services. The optional
loopback operation boundary in the bot process is enabled only by
`BOT_INTERNAL_API_TOKEN` (default port 3211). Authenticated web mutations are
executed there through the Discord client and existing bot services; the web
process never writes bot-owned JSON or Google Sheets state directly. Signup,
export, payout-thread, payout-release, and administrator-setting operations
must preserve the matching Discord channel, thread, embed, and DM side effects.
The dashboard aggregate includes personal and guild payout statistics. Its
independently fetchable sections are
`GET /api/guilds/:guildId/dashboard/{summary,payouts,signups,exports,stats,settings}`;
the `settings` section and aggregate return 404 `GUILD_SETTINGS_NOT_FOUND`
when the guild has not been initialized.

Payout and pending-share reads first resolve the authenticated Discord ID
against the bot-owned identity mappings and saved payout history. The web
process only computes a read-only history backfill; export/tip updates in the
bot process are the only identity-file writers. Unmapped or conflicting
identities are unavailable rather than zero; guild stats remain available, and
the web frontend renders the unavailable state separately from a verified
zero. Administrators can place incorrect aliases in `ignoredAliases` so
historical backfills do not restore a repaired conflict. Personal payout
aliases and guild totals are calculated from one read of each relevant Google
Sheets snapshot. Cooldown counts span every configured schedule guild the
member can access, while the explicitly requested guild remains authoritative:
access or read failures there are not hidden by partial data from secondary
guilds.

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
