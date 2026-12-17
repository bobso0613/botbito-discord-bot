# Native payout summary setup

This bound Apps Script replaces the three supported `sumByColor` summary formulas
with native `SUM` formulas generated from the current fixed RGB cell fills. Native
formulas recalculate when referenced values change. A fill or structural change
must regenerate their references; this script provides a menu refresh and
installable spreadsheet triggers for that purpose.

The script does not read or write any live spreadsheet until an owner installs and
runs it. Test and migrate on a copy first.

Deploy the updated bot before migrating live tabs. Pause bot writers and manual
edits during the audit/migration, verify totals, then resume the bot. Native mode
is selected automatically from the migration metadata; there is no separate
activation flag. Unmigrated tabs keep the legacy recalculation behavior.

## Configure and install

1. Open the payout spreadsheet and select **Extensions > Apps Script**.
2. Add [payout-native-summaries.gs](../scripts/payout-native-summaries.gs) to that bound project. Replace the
   `REPLACE_WITH_EXACT_PAYOUT_TAB_NAME` entry in
   `PAYOUT_SUMMARY_TAB_ALLOWLIST` with the exact payout worksheet names approved
   for migration. Include only payout worksheets; the allowlist is not inferred
   from the workbook. Do not list `Combined` or other worksheets.
3. In Apps Script, add the **Google Sheets API** advanced service (Services >
   Google Sheets API). If prompted, enable the Google Sheets API in the script's
   associated Google Cloud project. The service is used to read effective cell
   formats and atomically write formulas with sheet developer metadata.
4. Save the project, return to the spreadsheet, and reload it. The **Payout
   totals** menu should appear. Use **Install / repair triggers** once and
   approve the requested spreadsheet and trigger permissions. The installer
   leaves one `refreshPayoutSummariesOnChange` and one
   `refreshPayoutSummariesOnEdit` trigger for this project and spreadsheet.

If the bound project already defines `onOpen`, merge the payout menu setup into
that handler rather than keeping two functions with the same name.

The change trigger handles format and structural events by refreshing every
allowlisted worksheet; Apps Script change events do not reliably identify the
edited range. This includes format or structural changes made on non-allowlisted
tabs; the active tab is not a reliable substitute for the changed sheet.
The cell-edit trigger refreshes only the edited allowlisted worksheet, on edits
intersecting A10 or C10 onward. Cell edits on non-allowlisted tabs do not refresh
any totals, and another allowlisted tab awaiting migration does not block a
cell-edit refresh. Ordinary numeric edits elsewhere do not cause a refresh;
native formula dependencies recalculate those values. Use **Refresh totals**
after a manual recolor, when a trigger did not run, or after a detected
structural change.

## Add a manual Refresh totals button

After installing/configuring the bound script and migrating the worksheet, add
a button above **Pending** to refresh totals without using the bot:

1. Open the spreadsheet in a **desktop browser**.
2. Select **Insert > Drawing > New**.
3. Add a rounded rectangle labelled **Refresh totals**, then select **Save and
   close**.
4. Drag and resize the drawing above **Pending**. It floats over cells; do not
   replace the header or insert columns.
5. Select the drawing, open its three-dot menu, and choose **Assign script**.
6. Enter exactly `refreshPayoutSummaries`, without parentheses or quotes.
7. Click the button and authorize the script if prompted.

The button runs the same action as **Payout totals > Refresh totals**: it
refreshes every allowlisted worksheet, not just the current tab, and fails
without writing anything if any allowlisted worksheet is not migrated yet.
All refresh plans are built before the batch write. It regenerates summary
references from current status colors;
it does not repair participant formulas or rewrite share amounts. Failures show
a spreadsheet notification when possible and are recorded in the Apps Script
execution log.

Users need spreadsheet editing access and may need to authorize the script
individually. Drawing buttons do not execute scripts in the Sheets mobile app.
Do not click the button while the bot is running financial commands or someone
is editing payout data.

## Audit and migrate

1. Confirm the allowlist and test workbook layout. Keep the existing custom
   function available until migration and verification are accepted.
2. Choose **Audit & download migration backup**. This is read-only against the
   sheet. It validates every tagged participant's three legacy formulas, the
   source bounds, fixed status colors, numeric inputs, headers, and Discord
   identities. It displays the selected tabs, number of participants, source
   bounds, and formula count.
3. Download the generated `payout-summary-rollback.json` and save it somewhere
   owner-controlled. Tick the acknowledgement only after the file is saved.
   The acknowledgement is held temporarily in Document Properties; the backup
   itself is not stored in Apps Script properties or Drive.
4. Within 30 minutes, choose **Migrate to native totals**. The script re-audits
   and compares a fingerprint with the saved audit before writing. If the
   worksheet changed, no migration formulas are written; audit and save a new
   backup. Formula updates, the sheet marker and source-column anchor are
   issued in one Sheets API batch.
5. Verify the three totals for every participant against a direct scan of the
   same stable source cells before enabling any bot behavior that relies on the
   marker.

The audit also includes the literal `Revolving Fund` name in column A with a
blank Discord cell in column C. It backs up and migrates that row's three
summary formulas without treating it as a Discord participant. Duplicate fund
rows, a formula as the name, or a nonblank Discord cell are rejected.

### Upgrade a previously skipped Revolving Fund

For worksheets already migrated before fund support, pause bot writers and
manual edits. Save the fund's three original formulas separately; older
migration backups did not include them. Update the bound script and deploy the
updated bot before resuming.

For each skipped fund row, temporarily replace Pending and Share Ready with
`=0`, and Distributed with `=0-<Unclaimed cell>` (for example `=0-AG10`).
Then run **Refresh totals**. It regenerates the three formulas from that row's
status colors. Refresh processes all allowlisted tabs, so prepare every skipped
fund row first. Verify each total against the colored source cells and check
Combined before resuming writers. If refresh fails, restore the saved original
formulas and keep writers paused until the problem is resolved. The temporary
formulas are not valid balances and must not be used for payouts.

An older rollback backup that excluded the fund requires its saved legacy
formulas to be restored manually first. The rollback then validates those
formulas and restores the remaining rows.

The audit checks identities through the worksheet's last used row and headers
through its last used column, even outside the visible participant area. It
reads participant cells in bounded blocks, retains only data needed for
validation, and splits oversized Sheets API responses into smaller reads. A
single cell or worksheet metadata that remains too large still causes an error;
no migration writes are made by the audit.

Supported worksheets have one `Unclaimed` heading in row 5 after column F; a literal `Discord`
heading in C9; unique `Pending`, `Share Ready`, and `Distributed` headings in
row 9 beyond the source block; and literal Discord tags in C10 onward. Source
formulas must use the exact row-relative `sumByColor(ADDRESS(ROW(...),
COLUMN(...))&":"&ADDRESS(ROW(...),COLUMN(...)),"#color")` family, with matching
start/end references across all status cells and participants. Source start is
fixed at E or F (zero-based column 4 or 5); the common source end must be one
column before, at, or one column after `Unclaimed`. Distributed must subtract that row's
Unclaimed column.

The generated format is `=SUM(E11:G11,K11)` with sorted, compressed references.
Empty membership is `=0`; Distributed keeps its subtraction (`=0-DX11` when
empty). Status colors are fixed RGB `#8e7cc3`, `#ffd966`, and `#00ff00`. A blank
status-colored cell is allowed, but numeric text, nonnumeric source values,
effective formula errors, unsupported formulas, conditional-formatting
mismatches, theme colors, ambiguous headers/identities, or unsupported bounds
stop the whole tab before any writes. Resolve the reported issue explicitly;
any conditional formatting over the source block is unsupported. Generated
formulas over 50,000 characters are rejected before writes. The script never
substitutes zero for invalid data.

The managed marker is sheet-level developer metadata with key
`botbito-native-summaries-v1` and value such as
`{"startColumn":4,"endOffset":1}` (`startColumn` is 4 or 5 and the actual end
offset is -1, 0, or 1). The source column has developer metadata key
`botbito-native-summary-source-v1`, value `start`, scoped to the single column
at `startColumn`. Refresh refuses a missing, duplicated, or moved anchor rather
than guessing after a manual structural change. E9 or F9 need not have a
heading. The bot may re-anchor its own coordinated structural updates.

Refresh validates both markers, identities, headers, source values and existing
native formula family, including the Revolving Fund, then changes only summary formulas whose generated
references differ. A tagged row whose three summary cells are all genuinely
blank receives new formulas; a mixed or non-formula row is rejected. Without a
participant-history marker, three manually cleared totals are indistinguishable
from a new row. The script does not change run columns, source values,
formatting, other formulas, or other worksheet data.

## Rollback and operational limits

Keep the downloaded rollback JSON until rollout is accepted. **Restore from
backup...** accepts the downloaded file (or pasted JSON), confirms sheet identity
and allowlist membership, restores only the saved summary formulas, and removes
both metadata markers. Rollback requires the backed-up participant rows and
layout still to match. This disables the migrated state; coordinate
rollback with the bot deployment before restoring formulas.

Refresh and migration use a document lock to serialize Apps Script invocations.
That lock does not lock out Google Sheets API writes from the bot or concurrent
human edits. Google Sheets API writes do not fire Apps Script triggers, and a
trigger is asynchronous; it cannot promise instantaneous color-summary
consistency or eliminate human-edit races. Do not manually edit payout sheets
while financial commands are running. Bot writes must maintain their own
formulas. If a refresh or trigger fails, a visible spreadsheet toast is shown
when possible and the error is rethrown to the Apps Script execution log; no
fallback totals are written.
