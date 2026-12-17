/**
 * Bound Apps Script for materializing the payout color totals as native SUMs.
 *
 * Configure PAYOUT_SUMMARY_TAB_ALLOWLIST with exact worksheet names before use.
 * The script intentionally never selects the active worksheet.
 */
var PAYOUT_SUMMARY_TAB_ALLOWLIST = [
  "REPLACE_WITH_EXACT_PAYOUT_TAB_NAME",
];

var PAYOUT_SUMMARY_METADATA_KEY = "botbito-native-summaries-v1";
var PAYOUT_SUMMARY_SOURCE_KEY = "botbito-native-summary-source-v1";
var PAYOUT_SUMMARY_AUDIT_KEY = "botbito-native-summaries-audit-v1";
var PAYOUT_SUMMARY_AUDIT_TTL_MS = 30 * 60 * 1000;
var PAYOUT_SUMMARY_HEADER_ROW = 9;
var PAYOUT_SUMMARY_FIRST_DATA_ROW = 10;
var PAYOUT_SUMMARY_UNCLAIMED_ROW = 5;
var PAYOUT_SUMMARY_START_COLUMNS = [4, 5];
var PAYOUT_SUMMARY_STATUS = [
  { header: "Pending", color: "#8e7cc3", deduction: false },
  { header: "Share Ready", color: "#ffd966", deduction: false },
  { header: "Distributed", color: "#00ff00", deduction: true },
];

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Payout totals")
    .addItem("Audit & download migration backup", "showPayoutSummaryAudit")
    .addItem("Migrate to native totals", "migratePayoutSummaries")
    .addItem("Refresh totals", "refreshPayoutSummaries")
    .addItem("Restore from backup...", "showPayoutSummaryRestore")
    .addSeparator()
    .addItem("Install / repair triggers", "installPayoutSummaryTrigger")
    .addToUi();
}

function showPayoutSummaryAudit() {
  try {
    var report = auditPayoutSummaries_();
    var payload = JSON.stringify(report).replace(/</g, "\\u003c");
    var html = HtmlService.createHtmlOutput(
      payoutSummaryAuditHtml_(payload),
    ).setWidth(760).setHeight(620);
    SpreadsheetApp.getUi().showModalDialog(html, "Payout totals migration audit");
  } catch (error) {
    notifyPayoutSummaryFailure_(error);
    throw error;
  }
}

function auditPayoutSummaries_() {
  var spreadsheet = getPayoutSpreadsheet_();
  var plans = [];
  PAYOUT_SUMMARY_TAB_ALLOWLIST.forEach(function (name) {
    var sheet = getAllowlistedSheet_(spreadsheet, name);
    var layout = readPayoutLayout_(sheet);
    if (layout.metadata || layout.anchorEntries.length) {
      throw new Error(
        'Worksheet "' + name + '" is already marked as migrated; use Refresh totals.',
      );
    }
    var plan = planLegacyMigration_(layout);
    plans.push(plan);
  });
  if (!plans.length) throw new Error("The payout tab allowlist is empty.");
  var snapshot = makeRollbackSnapshot_(spreadsheet, plans);
  var token = digestPayoutSummary_(JSON.stringify(makeAuditFingerprint_(snapshot, plans)));
  return {
    version: 1,
    token: token,
    snapshot: snapshot,
    report: plans.map(function (plan) {
      return {
        worksheet: plan.title,
        participants: plan.participants.length,
        sourceStart: columnName_(plan.sourceStart),
        sourceEnd: columnName_(plan.sourceEnd),
        unclaimed: columnName_(plan.unclaimedColumn),
        endOffset: plan.endOffset,
        formulasToReplace: countFormulaWrites_(plan.formulaWrites),
      };
    }),
  };
}

function makeAuditFingerprint_(snapshot, plans) {
  return {
    snapshot: snapshot,
    plans: plans.map(function (plan) {
      var generated = [];
      Object.keys(plan.formulaWrites).forEach(function (column) {
        Object.keys(plan.formulaWrites[column]).forEach(function (row) {
          generated.push({
            cell: columnName_(Number(column)) + (Number(row) + 1),
            formula: plan.formulaWrites[column][row],
          });
        });
      });
      return {
        title: plan.title,
        sourceEnd: plan.sourceEnd,
        sourceStart: plan.sourceStart,
        endOffset: plan.endOffset,
        participants: plan.participants.map(function (participant) {
          return { row: participant.row + 1, tag: participant.tag };
        }),
        generated: generated,
      };
    }),
  };
}

function recordPayoutSummaryAudit(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9+/=]+$/.test(token)) {
    throw new Error("Invalid migration audit token.");
  }
  PropertiesService.getDocumentProperties().setProperty(
    PAYOUT_SUMMARY_AUDIT_KEY,
    JSON.stringify({ token: token, createdAt: Date.now() }),
  );
  return true;
}

function migratePayoutSummaries() {
  return withPayoutSummaryLock_(function () {
    try {
      var props = PropertiesService.getDocumentProperties();
      var saved = props.getProperty(PAYOUT_SUMMARY_AUDIT_KEY);
      if (!saved) {
        throw new Error(
          "Run Audit & download migration backup, download and save its JSON, then confirm the backup before migrating.",
        );
      }
      var audit = JSON.parse(saved);
      if (Date.now() - audit.createdAt > PAYOUT_SUMMARY_AUDIT_TTL_MS) {
        props.deleteProperty(PAYOUT_SUMMARY_AUDIT_KEY);
        throw new Error("The migration audit expired; run it again and save a fresh backup.");
      }
      var current = auditPayoutSummaries_();
      if (current.token !== audit.token) {
        props.deleteProperty(PAYOUT_SUMMARY_AUDIT_KEY);
        throw new Error(
          "The worksheet changed after the audit. No formulas were written; audit and download a fresh backup.",
        );
      }
      var spreadsheet = getPayoutSpreadsheet_();
      var plans = current.snapshot.sheets.map(function (savedSheet) {
        var sheet = getAllowlistedSheet_(spreadsheet, savedSheet.title);
        return planLegacyMigration_(readPayoutLayout_(sheet));
      });
      var verifiedSnapshot = makeRollbackSnapshot_(spreadsheet, plans);
      var verifiedToken = digestPayoutSummary_(
        JSON.stringify(makeAuditFingerprint_(verifiedSnapshot, plans)),
      );
      if (verifiedToken !== audit.token) {
        props.deleteProperty(PAYOUT_SUMMARY_AUDIT_KEY);
        throw new Error(
          "The worksheet changed during migration preflight. No formulas were written; audit and save a fresh backup.",
        );
      }
      var requests = [];
      plans.forEach(function (plan) {
        requests = requests.concat(formulaUpdateRequests_(plan.sheetId, plan.formulaWrites));
        requests.push({
          createDeveloperMetadata: {
            developerMetadata: {
              metadataKey: PAYOUT_SUMMARY_METADATA_KEY,
              metadataValue: JSON.stringify({
                startColumn: plan.sourceStart,
                endOffset: plan.endOffset,
              }),
              visibility: "DOCUMENT",
              location: { sheetId: plan.sheetId },
            },
          },
        });
        requests.push({
          createDeveloperMetadata: {
            developerMetadata: {
              metadataKey: PAYOUT_SUMMARY_SOURCE_KEY,
              metadataValue: "start",
              visibility: "DOCUMENT",
              location: {
                dimensionRange: {
                  sheetId: plan.sheetId,
                  dimension: "COLUMNS",
                  startIndex: plan.sourceStart,
                  endIndex: plan.sourceStart + 1,
                },
              },
            },
          },
        });
      });
      if (!requests.length) throw new Error("Migration produced no safe changes.");
      Sheets.Spreadsheets.batchUpdate({ requests: requests }, spreadsheet.getId());
      props.deleteProperty(PAYOUT_SUMMARY_AUDIT_KEY);
      spreadsheet.toast(
        "Native payout totals installed on " + plans.length + " worksheet(s).",
        "Payout totals migration",
        8,
      );
      return true;
    } catch (error) {
      notifyPayoutSummaryFailure_(error);
      throw error;
    }
  });
}

function refreshPayoutSummaries() {
  return refreshPayoutSummarySheets_(PAYOUT_SUMMARY_TAB_ALLOWLIST);
}

function refreshPayoutSummarySheets_(names) {
  return withPayoutSummaryLock_(function () {
    try {
      var spreadsheet = getPayoutSpreadsheet_();
      var plans = names.map(function (name) {
        var sheet = getAllowlistedSheet_(spreadsheet, name);
        var layout = readPayoutLayout_(sheet);
        if (!layout.metadata) {
          throw new Error(
            'Worksheet "' + name + '" is not migrated. Migrate it before refreshing.',
          );
        }
        return planManagedRefresh_(layout);
      });
      var requests = [];
      plans.forEach(function (plan) {
        requests = requests.concat(formulaUpdateRequests_(plan.sheetId, plan.formulaWrites));
      });
      if (requests.length) {
        Sheets.Spreadsheets.batchUpdate({ requests: requests }, spreadsheet.getId());
      }
      spreadsheet.toast(
        "Payout totals refreshed on " + plans.length + " worksheet(s).",
        "Payout totals",
        5,
      );
      return true;
    } catch (error) {
      notifyPayoutSummaryFailure_(error);
      throw error;
    }
  });
}

function installPayoutSummaryTrigger() {
  var spreadsheet = getPayoutSpreadsheet_();
  [
    { handler: "refreshPayoutSummariesOnChange", event: ScriptApp.EventType.ON_CHANGE, method: "onChange" },
    { handler: "refreshPayoutSummariesOnEdit", event: ScriptApp.EventType.ON_EDIT, method: "onEdit" },
  ].forEach(function (spec) {
    var matching = ScriptApp.getProjectTriggers().filter(function (trigger) {
      return trigger.getHandlerFunction() === spec.handler &&
        trigger.getTriggerSourceId() === spreadsheet.getId();
    });
    var correct = matching.filter(function (trigger) {
      return trigger.getEventType() === spec.event;
    });
    matching.forEach(function (trigger) {
      if (trigger !== correct[0]) ScriptApp.deleteTrigger(trigger);
    });
    if (!correct.length) {
      ScriptApp.newTrigger(spec.handler).forSpreadsheet(spreadsheet)[spec.method]().create();
    }
  });
  spreadsheet.toast(
    "Installable change and identity-edit triggers are installed.",
    "Payout totals",
    5,
  );
  return true;
}

function refreshPayoutSummariesOnEdit(event) {
  if (!event || !event.range || !event.source) {
    var error = new Error("Identity edit trigger requires an edit event with its range and source.");
    notifyPayoutSummaryFailure_(error);
    throw error;
  }
  var range = event.range;
  var sheet = range.getSheet();
  var spreadsheet = getPayoutSpreadsheet_();
  if (
    event.source.getId() !== spreadsheet.getId() ||
    PAYOUT_SUMMARY_TAB_ALLOWLIST.indexOf(sheet.getName()) === -1 ||
    (range.getColumn() > 3 ||
      (range.getColumn() > 1 && range.getLastColumn() < 3)) ||
    range.getLastRow() < PAYOUT_SUMMARY_FIRST_DATA_ROW
  ) return;
  return refreshPayoutSummarySheets_([sheet.getName()]);
}

function refreshPayoutSummariesOnChange(event) {
  var changeType = event && event.changeType ? String(event.changeType) : "";
  if (changeType === "EDIT") return;
  // Change events have no dependable edited range. Re-read all explicitly
  // configured tabs for formatting and structural changes.
  return refreshPayoutSummaries();
}

function showPayoutSummaryRestore() {
  var html = HtmlService.createHtmlOutput(payoutSummaryRestoreHtml_())
    .setWidth(620)
    .setHeight(390);
  SpreadsheetApp.getUi().showModalDialog(html, "Restore payout formulas");
}

function restorePayoutSummaryBackup(snapshot) {
  return withPayoutSummaryLock_(function () {
    try {
      var spreadsheet = getPayoutSpreadsheet_();
      validateRollbackSnapshot_(snapshot, spreadsheet);
      var requests = [];
      snapshot.sheets.forEach(function (savedSheet) {
        var sheet = getAllowlistedSheet_(spreadsheet, savedSheet.title);
        var grouped = {};
        savedSheet.formulas.forEach(function (entry) {
          var parsed = parseA1Cell_(entry.cell);
          if (!entry.formula || entry.formula.charAt(0) !== "=") {
            throw new Error("Backup contains a non-formula summary cell.");
          }
          var key = String(parsed.column);
          grouped[key] = grouped[key] || {};
          grouped[key][parsed.row] = entry.formula;
        });
        requests = requests.concat(formulaUpdateRequests_(sheet.getSheetId(), grouped));
        var current = readPayoutLayout_(sheet);
        current.metadataEntries.concat(current.anchorEntries).forEach(function (entry) {
          if (typeof entry.metadataId !== "number") {
            throw new Error("Cannot safely remove payout metadata without its metadata ID.");
          }
          requests.push({
            deleteDeveloperMetadata: {
              dataFilter: {
                developerMetadataLookup: { metadataId: entry.metadataId },
              },
            },
          });
        });
      });
      if (!requests.length) throw new Error("Backup contains no formulas to restore.");
      Sheets.Spreadsheets.batchUpdate({ requests: requests }, spreadsheet.getId());
      spreadsheet.toast(
        "Saved payout summary formulas restored. Refresh is disabled until re-migration.",
        "Payout totals rollback",
        8,
      );
      return true;
    } catch (error) {
      notifyPayoutSummaryFailure_(error);
      throw error;
    }
  });
}

function validateRollbackSnapshot_(snapshot, spreadsheet) {
  if (
    !snapshot ||
    snapshot.version !== 1 ||
    snapshot.spreadsheetId !== spreadsheet.getId() ||
    !Array.isArray(snapshot.sheets)
  ) {
    throw new Error("Unsupported or malformed rollback backup.");
  }
  var allowed = {};
  var seenSheets = {};
  PAYOUT_SUMMARY_TAB_ALLOWLIST.forEach(function (name) {
    allowed[name] = true;
  });
  snapshot.sheets.forEach(function (savedSheet) {
    if (
      !allowed[savedSheet.title] ||
      seenSheets[savedSheet.title] ||
      !Array.isArray(savedSheet.formulas) ||
      !Array.isArray(savedSheet.participants) ||
      PAYOUT_SUMMARY_START_COLUMNS.indexOf(savedSheet.sourceStart) === -1 ||
      [-1, 0, 1].indexOf(savedSheet.endOffset) === -1 ||
      savedSheet.sourceEnd !== savedSheet.unclaimedColumn + savedSheet.endOffset
    ) {
      throw new Error("Backup references a worksheet outside the configured allowlist.");
    }
    seenSheets[savedSheet.title] = true;
    var sheet = getAllowlistedSheet_(spreadsheet, savedSheet.title);
    if (Number(savedSheet.sheetId) !== sheet.getSheetId()) {
      throw new Error("Backup worksheet identity no longer matches.");
    }
    var layout = readPayoutLayout_(sheet);
    var current = validateCommonLayout_(layout);
    if (
      !layout.metadata ||
      layout.metadata.startColumn !== savedSheet.sourceStart ||
      layout.metadata.endOffset !== savedSheet.endOffset
    ) {
      throw new Error("Backup does not match the current managed summary configuration.");
    }
    validateSourceAnchor_(layout, savedSheet.sourceStart);
    var savedHasFund = savedSheet.participants.some(function (participant) {
      return participant.tag === "Revolving Fund";
    });
    var previousFund = !savedHasFund && current.participants.filter(function (participant) {
      return participant.tag === "Revolving Fund";
    })[0];
    if (previousFund) {
      PAYOUT_SUMMARY_STATUS.forEach(function (status) {
        var formula = cellFormula_(layout, previousFund.row, current.summaryColumns[status.header]);
        var legacy;
        try {
          legacy = parseLegacyFormula_(formula, status, previousFund.row);
        } catch (error) {
          throw new Error("Restore the Revolving Fund legacy formulas before restoring a backup that did not include it.");
        }
        if (legacy.startColumn !== savedSheet.sourceStart ||
            legacy.endColumn !== savedSheet.sourceEnd ||
            (status.deduction && legacy.deductionColumn !== savedSheet.unclaimedColumn)) {
          throw new Error("Revolving Fund legacy formulas do not match the backup source bounds.");
        }
      });
    }
    if (
      current.unclaimedColumn !== savedSheet.unclaimedColumn ||
      JSON.stringify(current.participants.map(function (participant) {
        return { row: participant.row + 1, tag: participant.tag };
      }).filter(function (participant) {
        return !previousFund || participant.row !== previousFund.row + 1;
      })) !== JSON.stringify(savedSheet.participants)
    ) {
      throw new Error("Backup worksheet headers or participant identities have changed.");
    }
    if (
      !Array.isArray(savedSheet.participants) ||
      !Array.isArray(savedSheet.formulas) ||
      savedSheet.sourceEnd < savedSheet.sourceStart ||
      current.summaryColumns["Pending"] <= savedSheet.sourceEnd ||
      current.summaryColumns["Share Ready"] <= savedSheet.sourceEnd ||
      current.summaryColumns["Distributed"] <= savedSheet.sourceEnd
    ) {
      throw new Error("Backup worksheet source or summary bounds are invalid.");
    }
    var headers = layout.values[PAYOUT_SUMMARY_HEADER_ROW - 1] || [];
    var seen = {};
    var allowedRows = {};
    savedSheet.participants.forEach(function (participant) {
      allowedRows[participant.row] = true;
    });
    savedSheet.formulas.forEach(function (entry) {
      var parsed = parseA1Cell_(entry.cell);
      var status = PAYOUT_SUMMARY_STATUS.filter(function (candidate) {
        return String(headers[parsed.column] || "").trim() === candidate.header;
      })[0];
      if (
        parsed.row < PAYOUT_SUMMARY_FIRST_DATA_ROW - 1 ||
        !allowedRows[parsed.row + 1] ||
        !status ||
        current.summaryColumns[status.header] !== parsed.column ||
        seen[entry.cell]
      ) {
        throw new Error("Backup contains an invalid or duplicate summary-cell address.");
      }
      var legacy = parseLegacyFormula_(entry.formula, status, parsed.row);
      if (
        legacy.startColumn !== savedSheet.sourceStart ||
        legacy.endColumn !== savedSheet.sourceEnd ||
        legacy.deduction !== status.deduction ||
        (status.deduction && legacy.deductionColumn !== savedSheet.unclaimedColumn)
      ) {
        throw new Error("Backup contains a formula outside the supported legacy family.");
      }
      seen[entry.cell] = true;
    });
    if (savedSheet.formulas.length !== savedSheet.participants.length * PAYOUT_SUMMARY_STATUS.length) {
      throw new Error("Backup does not contain every participant summary formula.");
    }
  });
  if (snapshot.sheets.length !== PAYOUT_SUMMARY_TAB_ALLOWLIST.length) {
    throw new Error("Rollback backup does not cover the full configured payout allowlist.");
  }
}

function readPayoutGridSheets_(spreadsheetId, sheet, startRow, endRow, startColumn, endColumn) {
  var a1Range =
    quoteSheetName_(sheet.getName()) + "!" +
    columnName_(startColumn) + (startRow + 1) + ":" +
    columnName_(endColumn - 1) + endRow;
  var api;
  try {
    api = Sheets.Spreadsheets.get(spreadsheetId, {
      ranges: [a1Range],
      includeGridData: true,
      fields:
        "sheets(properties(sheetId,title),developerMetadata(metadataId,metadataKey,metadataValue,visibility,location),conditionalFormats(ranges),data(startRow,startColumn,columnMetadata(developerMetadata(metadataId,metadataKey,metadataValue,visibility,location)),rowData(values(userEnteredValue,effectiveValue,effectiveFormat(backgroundColor,backgroundColorStyle),userEnteredFormat(backgroundColor,backgroundColorStyle)))))",
    });
  } catch (error) {
    var status = error && typeof error.getResponseCode === "function"
      ? error.getResponseCode()
      : null;
    if (status !== 413 && !/Response Code:\s*413\b/i.test(String(error))) throw error;
    if (endRow - startRow > 1) {
      var middleRow = startRow + Math.floor((endRow - startRow) / 2);
      return readPayoutGridSheets_(spreadsheetId, sheet, startRow, middleRow, startColumn, endColumn)
        .concat(readPayoutGridSheets_(spreadsheetId, sheet, middleRow, endRow, startColumn, endColumn));
    }
    if (endColumn - startColumn > 1) {
      var middleColumn = startColumn + Math.floor((endColumn - startColumn) / 2);
      return readPayoutGridSheets_(spreadsheetId, sheet, startRow, endRow, startColumn, middleColumn)
        .concat(readPayoutGridSheets_(spreadsheetId, sheet, startRow, endRow, middleColumn, endColumn));
    }
    throw error;
  }
  var apiSheet = (api.sheets || []).filter(function (candidate) {
    return candidate.properties && candidate.properties.sheetId === sheet.getSheetId();
  })[0];
  if (!apiSheet) {
    throw new Error('Advanced Sheets API did not return worksheet "' + sheet.getName() + '".');
  }
  return [apiSheet];
}

function readPayoutLayout_(sheet) {
  var lastRow = sheet.getLastRow();
  var lastColumn = sheet.getLastColumn();
  if (lastRow < PAYOUT_SUMMARY_HEADER_ROW || lastColumn <= PAYOUT_SUMMARY_START_COLUMNS[0]) {
    throw new Error('Worksheet "' + sheet.getName() + '" is too small to be a payout sheet.');
  }
  var values = [];
  var formulas = [];
  values[PAYOUT_SUMMARY_UNCLAIMED_ROW - 1] =
    sheet.getRange(PAYOUT_SUMMARY_UNCLAIMED_ROW, 1, 1, lastColumn).getValues()[0];
  values[PAYOUT_SUMMARY_HEADER_ROW - 1] =
    sheet.getRange(PAYOUT_SUMMARY_HEADER_ROW, 1, 1, lastColumn).getValues()[0];
  if (lastRow >= PAYOUT_SUMMARY_FIRST_DATA_ROW) {
    var tagRange = sheet.getRange(
      PAYOUT_SUMMARY_FIRST_DATA_ROW, 1, lastRow - PAYOUT_SUMMARY_FIRST_DATA_ROW + 1, 3,
    );
    var tags = tagRange.getValues();
    var tagFormulas = tagRange.getFormulas();
    tags.forEach(function (tag, index) {
      var row = index + PAYOUT_SUMMARY_FIRST_DATA_ROW - 1;
      values[row] = [];
      formulas[row] = [];
      values[row][0] = tag[0];
      values[row][2] = tag[2];
      formulas[row][0] = tagFormulas[index][0];
      formulas[row][2] = tagFormulas[index][2];
    });
  }
  var metadataEntries = [];
  var apiGrid = [];
  var conditionalFormats = [];
  var seenMetadata = {};
  var seenConditionalFormats = {};
  var anchorEntries = [];
  var seenAnchorIds = {};
  function collectAnchor(entry) {
    if (entry.metadataKey !== PAYOUT_SUMMARY_SOURCE_KEY) return;
    if (entry.metadataId != null && seenAnchorIds[entry.metadataId]) return;
    if (entry.metadataId != null) seenAnchorIds[entry.metadataId] = true;
    anchorEntries.push(entry);
  }
  function isParticipantRow(row) {
    var tag = (values[row] || [])[2];
    return (tag !== "" && tag !== null && tag !== undefined) ||
      Boolean((formulas[row] || [])[2]) ||
      String((values[row] || [])[0] || "").trim() === "Revolving Fund";
  }
  function keepCell(cell) {
    if (!cell) return false;
    if (cell.userEnteredValue || hasThemeBackground_(cell.effectiveFormat) ||
        hasThemeBackground_(cell.userEnteredFormat)) return true;
    return [cell.effectiveFormat, cell.userEnteredFormat].some(function (format) {
      var rgb = backgroundRgb_(format);
      return rgb && PAYOUT_SUMMARY_STATUS.some(function (status) {
        return rgbHex_(rgb) === status.color;
      });
    });
  }
  function collectSheet(apiSheet) {
    (apiSheet.developerMetadata || []).forEach(function (entry) {
      collectAnchor(entry);
      if (entry.metadataKey === PAYOUT_SUMMARY_METADATA_KEY &&
          entry.location && entry.location.sheetId === sheet.getSheetId() &&
          (entry.metadataId == null || !seenMetadata[entry.metadataId])) {
        if (entry.metadataId != null) seenMetadata[entry.metadataId] = true;
        metadataEntries.push(entry);
      }
    });
    (apiSheet.data || []).forEach(function (grid) {
      (grid.columnMetadata || []).forEach(function (column) {
        (column.developerMetadata || []).forEach(collectAnchor);
      });
      var rowData = [];
      (grid.rowData || []).forEach(function (row, offset) {
        var index = (grid.startRow || 0) + offset;
        if (!isParticipantRow(index) || index < PAYOUT_SUMMARY_FIRST_DATA_ROW - 1) return;
        var cells = [];
        (row.values || []).forEach(function (cell, column) {
          if (keepCell(cell)) cells[column] = cell;
        });
        rowData[offset] = { values: cells };
      });
      apiGrid.push({
        startRow: grid.startRow || 0,
        startColumn: grid.startColumn || 0,
        rowData: rowData,
      });
    });
    (apiSheet.conditionalFormats || []).forEach(function (rule) {
      var key = JSON.stringify(rule);
      if (!seenConditionalFormats[key]) {
        seenConditionalFormats[key] = true;
        conditionalFormats.push(rule);
      }
    });
  }
  var spreadsheetId = getPayoutSpreadsheet_().getId();
  readPayoutGridSheets_(spreadsheetId, sheet, 0, 1, 0, lastColumn).forEach(collectSheet);
  for (var start = PAYOUT_SUMMARY_FIRST_DATA_ROW - 1; start < lastRow; start += 25) {
    var end = Math.min(start + 25, lastRow);
    var hasParticipant = false;
    for (var row = start; row < end; row++) {
      if (isParticipantRow(row)) {
        hasParticipant = true;
        break;
      }
    }
    if (hasParticipant) {
      var participantRange = sheet.getRange(start + 1, 1, end - start, lastColumn);
      var participantValues = participantRange.getValues();
      var participantFormulas = participantRange.getFormulas();
      for (var index = start; index < end; index++) {
        if (isParticipantRow(index)) {
          values[index] = participantValues[index - start];
          formulas[index] = participantFormulas[index - start];
        }
      }
      readPayoutGridSheets_(spreadsheetId, sheet, start, end, 0, lastColumn).forEach(collectSheet);
    }
  }
  if (metadataEntries.length > 1) {
    throw new Error('Worksheet "' + sheet.getName() + '" has duplicate native-summary metadata.');
  }
  var metadata = null;
  if (metadataEntries.length) {
    try {
      metadata = JSON.parse(metadataEntries[0].metadataValue);
    } catch (error) {
      throw new Error('Worksheet "' + sheet.getName() + '" has malformed native-summary metadata.');
    }
  }
  return {
    sheet: sheet,
    sheetId: sheet.getSheetId(),
    title: sheet.getName(),
    lastRow: lastRow,
    lastColumn: lastColumn,
    values: values,
    formulas: formulas,
    apiGrid: apiGrid,
    conditionalFormats: conditionalFormats,
    metadata: metadata,
    metadataEntries: metadataEntries,
    anchorEntries: anchorEntries,
  };
}

function planLegacyMigration_(layout) {
  var base = validateCommonLayout_(layout);
  base.title = layout.title;
  base.sheetId = layout.sheetId;
  if (layout.metadata || layout.anchorEntries.length) {
    throw new Error('Worksheet "' + layout.title + '" is already migrated.');
  }
  var common = null;
  base.participants.forEach(function (participant) {
    PAYOUT_SUMMARY_STATUS.forEach(function (status) {
      var formula = cellFormula_(layout, participant.row, base.summaryColumns[status.header]);
      var parsed = parseLegacyFormula_(formula, status, participant.row);
      if (PAYOUT_SUMMARY_START_COLUMNS.indexOf(parsed.startColumn) === -1) {
        throw new Error(
          location_(layout, participant.row, base.summaryColumns[status.header]) +
            " must use the fixed E or F source start; found " +
            columnName_(parsed.startColumn) +
            ".",
        );
      }
      if (parsed.deduction !== status.deduction) {
        throw new Error(
          location_(layout, participant.row, base.summaryColumns[status.header]) +
            " has an unsupported legacy Unclaimed deduction.",
        );
      }
      if (status.deduction && parsed.deductionColumn !== base.unclaimedColumn) {
        throw new Error(
          location_(layout, participant.row, base.summaryColumns[status.header]) +
            " must subtract the unique Unclaimed column " +
            columnName_(base.unclaimedColumn) +
            ".",
        );
      }
      if (parsed.endColumn >= layout.lastColumn) {
        throw new Error(
          location_(layout, participant.row, base.summaryColumns[status.header]) +
            " references source columns outside the worksheet data returned by Sheets.",
        );
      }
      var endOffset = parsed.endColumn - base.unclaimedColumn;
      if (endOffset < -1 || endOffset > 1) {
        throw new Error(
          location_(layout, participant.row, base.summaryColumns[status.header]) +
            " has a source end outside the supported Unclaimed offsets -1, 0, or 1.",
        );
      }
      var shape = {
        startColumn: parsed.startColumn,
        endColumn: parsed.endColumn,
        endOffset: endOffset,
      };
      if (common && (common.startColumn !== shape.startColumn ||
        common.endColumn !== shape.endColumn ||
        common.endOffset !== shape.endOffset)) {
        throw new Error(
          'Worksheet "' + layout.title + '" mixes legacy source bounds across summaries.',
        );
      }
      common = shape;
      validateStatusSourceCells_(layout, participant.row, parsed.startColumn, parsed.endColumn);
    });
  });
  if (!common) throw new Error('Worksheet "' + layout.title + '" has no tagged participants.');
  if (base.unclaimedColumn < common.startColumn) {
    throw new Error(
      'Worksheet "' + layout.title + '" has an Unclaimed header before its configured source start.',
    );
  }
  if (common.endColumn >= Math.min.apply(null, Object.keys(base.summaryColumns).map(function (key) {
    return base.summaryColumns[key];
  }))) {
    throw new Error("Payout summary columns must be beyond, and excluded from, the source block.");
  }
  base.sourceEnd = common.endColumn;
  base.sourceStart = common.startColumn;
  base.endOffset = common.endOffset;
  base.formulaWrites = buildFormulaWrites_(layout, base, common.startColumn, common.endColumn);
  base.layout = layout;
  return base;
}

function planManagedRefresh_(layout) {
  var base = validateCommonLayout_(layout);
  base.title = layout.title;
  base.sheetId = layout.sheetId;
  var metadata = layout.metadata;
  if (
    !metadata ||
    PAYOUT_SUMMARY_START_COLUMNS.indexOf(metadata.startColumn) === -1 ||
    [-1, 0, 1].indexOf(metadata.endOffset) === -1 ||
    Object.keys(metadata).length !== 2 ||
    layout.metadataEntries[0].visibility !== "DOCUMENT"
  ) {
    throw new Error('Worksheet "' + layout.title + '" has invalid native-summary metadata.');
  }
  var sourceEnd = base.unclaimedColumn + metadata.endOffset;
  var sourceStart = metadata.startColumn;
  validateSourceAnchor_(layout, sourceStart);
  if (
    base.unclaimedColumn < sourceStart ||
    sourceEnd < sourceStart ||
    sourceEnd >= layout.lastColumn ||
    sourceEnd >= Math.min.apply(null, Object.keys(base.summaryColumns).map(function (key) {
      return base.summaryColumns[key];
    }))
  ) {
    throw new Error(
      'Worksheet "' + layout.title + '" source boundary changed or overlaps its summaries; refresh refused.',
    );
  }
  base.participants.forEach(function (participant) {
    var columns = PAYOUT_SUMMARY_STATUS.map(function (status) {
      return base.summaryColumns[status.header];
    });
    var allBlank = columns.every(function (column) {
      var entered = apiCellAt_(layout, participant.row, column).userEnteredValue;
      return !formulaAt_(layout, participant.row, column) &&
        (valueAt_(layout, participant.row, column) === "" ||
          valueAt_(layout, participant.row, column) === null) &&
        (!entered || Object.keys(entered).length === 0);
    });
    PAYOUT_SUMMARY_STATUS.forEach(function (status) {
      var column = base.summaryColumns[status.header];
      var formula = formulaAt_(layout, participant.row, column);
      if (allBlank) return;
      if (!isManagedFormulaFamily_(
        formula,
        status,
        participant.row,
        sourceStart,
        sourceEnd,
        base.unclaimedColumn,
      )) {
        throw new Error(
          location_(layout, participant.row, column) +
            " is not a supported native summary formula; no totals were changed.",
        );
      }
    });
    validateStatusSourceCells_(layout, participant.row, sourceStart, sourceEnd);
  });
  base.sourceEnd = sourceEnd;
  base.sourceStart = sourceStart;
  base.endOffset = metadata.endOffset;
  base.formulaWrites = buildFormulaWrites_(
    layout,
    base,
    sourceStart,
    sourceEnd,
  );
  return base;
}

function validateSourceAnchor_(layout, sourceStart) {
  var anchor = layout.anchorEntries[0];
  var anchorRange = anchor && anchor.location && anchor.location.dimensionRange;
  if (
    layout.anchorEntries.length !== 1 ||
    anchor.metadataValue !== "start" ||
    anchor.visibility !== "DOCUMENT" ||
    !anchorRange ||
    anchorRange.sheetId !== layout.sheetId ||
    anchorRange.dimension !== "COLUMNS" ||
    anchorRange.startIndex !== sourceStart ||
    anchorRange.endIndex !== sourceStart + 1
  ) {
    throw new Error(
      'Worksheet "' + layout.title + '" has a missing, duplicated, or moved source anchor; owner re-audit required.',
    );
  }
}

function validateCommonLayout_(layout) {
  var unclaimedHeaders = [];
  for (var c = 0; c < layout.lastColumn; c++) {
    if (String(valueAt_(layout, PAYOUT_SUMMARY_UNCLAIMED_ROW - 1, c)).trim() === "Unclaimed") {
      unclaimedHeaders.push(c);
    }
  }
  if (unclaimedHeaders.length !== 1 || unclaimedHeaders[0] <= 5) {
    throw new Error(
      'Worksheet "' + layout.title + '" must have exactly one Unclaimed header in row 5 after F.',
    );
  }
  var unclaimedColumn = unclaimedHeaders[0];
  var headers = {};
  PAYOUT_SUMMARY_STATUS.forEach(function (status) {
    headers[status.header] = [];
  });
  for (var column = unclaimedColumn + 1; column < layout.lastColumn; column++) {
    var heading = String(valueAt_(layout, PAYOUT_SUMMARY_HEADER_ROW - 1, column)).trim();
    if (Object.prototype.hasOwnProperty.call(headers, heading)) headers[heading].push(column);
  }
  var summaryColumns = {};
  PAYOUT_SUMMARY_STATUS.forEach(function (status) {
    if (headers[status.header].length !== 1) {
      throw new Error(
        'Worksheet "' + layout.title + '" must have exactly one "' + status.header +
          '" header in row 9 beyond the Unclaimed boundary.',
      );
    }
    summaryColumns[status.header] = headers[status.header][0];
  });
  if (
    String(valueAt_(layout, PAYOUT_SUMMARY_HEADER_ROW - 1, 2)).trim().toLowerCase() !== "discord"
  ) {
    throw new Error('Worksheet "' + layout.title + '" must have the literal Discord header in C9.');
  }
  var participants = [];
  var seen = {};
  var fundFound = false;
  for (var row = PAYOUT_SUMMARY_FIRST_DATA_ROW - 1; row < layout.lastRow; row++) {
    var name = valueAt_(layout, row, 0);
    var tag = valueAt_(layout, row, 2);
    var tagFormula = formulaAt_(layout, row, 2);
    if (String(name || "").trim() === "Revolving Fund") {
      if (fundFound || formulaAt_(layout, row, 0) || tagFormula ||
          (tag !== "" && tag !== null)) {
        throw new Error('Worksheet "' + layout.title + '" must have one literal Revolving Fund name and a blank Discord cell.');
      }
      fundFound = true;
      participants.push({ row: row, tag: "Revolving Fund" });
      continue;
    }
    if (tag === "" || tag === null) {
      if (tagFormula) {
        throw new Error(location_(layout, row, 2) + " must contain a literal Discord tag, not a formula.");
      }
      continue;
    }
    if (typeof tag !== "string" || tagFormula || !tag.trim()) {
      throw new Error(location_(layout, row, 2) + " must contain a literal Discord tag.");
    }
    var identity = tag.trim().replace(/^@/, "").toLowerCase();
    if (seen[identity]) {
      throw new Error('Worksheet "' + layout.title + '" has duplicate Discord identity "' + tag + '".');
    }
    seen[identity] = true;
    participants.push({ row: row, tag: tag.trim() });
  }
  if (!participants.length) {
    throw new Error('Worksheet "' + layout.title + '" has no literal Discord tags in column C.');
  }
  return {
    unclaimedColumn: unclaimedColumn,
    summaryColumns: summaryColumns,
    participants: participants,
  };
}

function parseLegacyFormula_(formula, status, zeroBasedRow) {
  var normalized = String(formula || "").replace(/\s+/g, "");
  var match =
    /^=sumByColor\(ADDRESS\(ROW\((\$?[A-Z]+\d+)\),COLUMN\((\$?[A-Z]+\d+)\)\)&":"&ADDRESS\(ROW\((\$?[A-Z]+\d+)\),COLUMN\((\$?[A-Z]+\d+)\)\),"#(8e7cc3|ffd966|00ff00)"\)(?:-(\$?[A-Z]+\d+))?$/i.exec(
      normalized,
    );
  if (!match) throw new Error("Unsupported legacy formula: " + formula);
  if (
    normalizeCellRef_(match[1]) !== normalizeCellRef_(match[2]) ||
    normalizeCellRef_(match[3]) !== normalizeCellRef_(match[4])
  ) {
    throw new Error("Legacy sumByColor formula must use matching row-relative address references.");
  }
  var start = parseCellRef_(match[1]);
  var end = parseCellRef_(match[3]);
  if (
    start.row !== zeroBasedRow + 1 ||
    end.row !== zeroBasedRow + 1 ||
    start.column > end.column ||
    match[5].toLowerCase() !== status.color.slice(1)
  ) {
    throw new Error("Legacy sumByColor formula has the wrong row, bounds, or status color.");
  }
  var deduction = match[6] ? parseCellRef_(match[6]) : null;
  if (
    (status.deduction && (!deduction || deduction.row !== zeroBasedRow + 1)) ||
    (!status.deduction && deduction)
  ) {
    throw new Error("Legacy formula has an unsupported or missing Unclaimed subtraction.");
  }
  var rowNumber = zeroBasedRow + 1;
  var canonical =
    '=sumByColor(ADDRESS(ROW($' +
    columnName_(start.column - 1) +
    rowNumber +
    '),COLUMN($' +
    columnName_(start.column - 1) +
    rowNumber +
    '))&":"&ADDRESS(ROW($' +
    columnName_(end.column - 1) +
    rowNumber +
    '),COLUMN($' +
    columnName_(end.column - 1) +
    rowNumber +
    ')),"' +
    status.color +
    '")';
  if (deduction) canonical += "-" + columnName_(deduction.column - 1) + rowNumber;
  if (normalized.toLowerCase() !== canonical.toLowerCase()) {
    throw new Error("Legacy sumByColor formula does not use canonical row-relative references.");
  }
  return {
    startColumn: start.column - 1,
    endColumn: end.column - 1,
    deduction: Boolean(deduction),
    deductionColumn: deduction ? deduction.column - 1 : null,
  };
}

function isManagedFormulaFamily_(
  formula,
  status,
  zeroBasedRow,
  sourceStart,
  sourceEnd,
  unclaimedColumn,
) {
  var text = String(formula || "").replace(/\s+/g, "");
  var row = zeroBasedRow + 1;
  if (text.toUpperCase() === "=0") return !status.deduction;
  if (
    text.toUpperCase() ===
    "=0-" + columnName_(unclaimedColumn) + row
  ) return status.deduction;
  var match = /^=SUM\(([^()]*)\)(?:-([A-Z]+\d+))?$/i.exec(text);
  if (!match) return false;
  if (
    (status.deduction &&
      String(match[2] || "").toUpperCase() !== columnName_(unclaimedColumn) + row) ||
    (!status.deduction && match[2])
  ) {
    return false;
  }
  var previousEnd = sourceStart - 1;
  var refs = match[1].split(",");
  var canonicalTokens = [];
  var seenReference = false;
  if (!refs.length || refs.some(function (ref) {
    var parsed = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(ref);
    if (!parsed || Number(parsed[2]) !== row || (parsed[4] && Number(parsed[4]) !== row)) {
      return true;
    }
    var startColumn = columnIndex_(parsed[1]);
    var endColumn = parsed[3] ? columnIndex_(parsed[3]) : startColumn;
    if (
      startColumn < sourceStart ||
      endColumn < startColumn ||
      endColumn > sourceEnd ||
      startColumn <= previousEnd ||
      (seenReference && startColumn === previousEnd + 1)
    ) {
      return true;
    }
    previousEnd = endColumn;
    seenReference = true;
    canonicalTokens.push(
      startColumn === endColumn
        ? columnName_(startColumn) + row
        : columnName_(startColumn) + row + ":" + columnName_(endColumn) + row,
    );
    return false;
  })) {
    return false;
  }
  var canonical = "=SUM(" + canonicalTokens.join(",") + ")";
  if (status.deduction) canonical += "-" + columnName_(unclaimedColumn) + row;
  return text.toUpperCase() === canonical;
}

function validateStatusSourceCells_(layout, row, startColumn, endColumn) {
  for (var column = startColumn; column <= endColumn; column++) {
    var cell = apiCellAt_(layout, row, column);
    if (hasConditionalFormattingAt_(layout, row, column)) {
      throw new Error(
        location_(layout, row, column) +
          " is covered by conditional formatting; status fills must be fixed RGB colors.",
      );
    }
    if (
      hasThemeBackground_(cell && cell.effectiveFormat) ||
      hasThemeBackground_(cell && cell.userEnteredFormat)
    ) {
      throw new Error(
        location_(layout, row, column) +
          " uses a theme background; status fills must be fixed RGB colors.",
      );
    }
    var effective = backgroundRgb_(cell && cell.effectiveFormat);
    var entered = backgroundRgb_(cell && cell.userEnteredFormat);
    var effectiveHex = effective ? rgbHex_(effective) : "";
    var enteredHex = entered ? rgbHex_(entered) : "";
    var isStatus = PAYOUT_SUMMARY_STATUS.some(function (status) {
      return status.color === effectiveHex || status.color === enteredHex;
    });
    if (!isStatus) continue;
    if (
      hasThemeBackground_(cell && cell.effectiveFormat) ||
      hasThemeBackground_(cell && cell.userEnteredFormat) ||
      effectiveHex !== enteredHex ||
      PAYOUT_SUMMARY_STATUS.every(function (status) {
        return status.color !== effectiveHex;
      })
    ) {
      throw new Error(
        location_(layout, row, column) +
          " uses conditional/theme/overridden status formatting; use a fixed RGB fill before continuing.",
      );
    }

    function hasConditionalFormattingAt_(layout, row, column) {
      return layout.conditionalFormats.some(function (rule) {
        return (rule.ranges || []).some(function (range) {
          return (
            range.sheetId === layout.sheetId &&
            row >= (range.startRowIndex || 0) &&
            row < (range.endRowIndex == null ? layout.lastRow : range.endRowIndex) &&
            column >= (range.startColumnIndex || 0) &&
            column < (range.endColumnIndex == null ? layout.lastColumn : range.endColumnIndex)
          );
        });
      });
    }
    var effectiveValue = cell && cell.effectiveValue;
    if (effectiveValue && effectiveValue.errorValue) {
      throw new Error(
        location_(layout, row, column) + " has an effective formula error in a status-colored cell.",
      );
    }
    if (formulaAt_(layout, row, column) && !effectiveValue) {
      throw new Error(
        location_(layout, row, column) +
          " has a source formula whose effective value is not available yet.",
      );
    }
    var value = valueAt_(layout, row, column);
    if (value === "" || value === null) continue;
    if (typeof value !== "number" || !isFinite(value)) {
      throw new Error(
        location_(layout, row, column) +
          " is status-colored but not numeric; numeric text and other nonnumeric values are unsupported.",
      );
    }
  }
}

function buildFormulaWrites_(layout, base, startColumn, endColumn) {
  var writes = {};
  base.participants.forEach(function (participant) {
    PAYOUT_SUMMARY_STATUS.forEach(function (status) {
      var summaryColumn = base.summaryColumns[status.header];
      var oldFormula = formulaAt_(layout, participant.row, summaryColumn);
      var refs = [];
      for (var column = startColumn; column <= endColumn; column++) {
        var cell = apiCellAt_(layout, participant.row, column);
        var color = backgroundRgb_(cell && cell.effectiveFormat);
        if (color && rgbHex_(color) === status.color) refs.push(column);
      }
      var formula = makeNativeFormula_(refs, participant.row + 1, status, base.unclaimedColumn);
      writes[summaryColumn] = writes[summaryColumn] || {};
      if (oldFormula !== formula) writes[summaryColumn][participant.row] = formula;
    });
  });
  return writes;
}

function makeNativeFormula_(columns, rowNumber, status, unclaimedColumn) {
  var formula;
  if (!columns.length) {
    formula = "=0";
  } else {
    var tokens = [];
    var start = columns[0];
    var previous = columns[0];
    for (var i = 1; i <= columns.length; i++) {
      if (i < columns.length && columns[i] === previous + 1) {
        previous = columns[i];
        continue;
      }
      tokens.push(
        start === previous
          ? columnName_(start) + rowNumber
          : columnName_(start) + rowNumber + ":" + columnName_(previous) + rowNumber,
      );
      if (i < columns.length) {
        start = columns[i];
        previous = columns[i];
      }
    }
    formula = "=SUM(" + tokens.join(",") + ")";
  }
  if (status.deduction) formula += "-" + columnName_(unclaimedColumn) + rowNumber;
  if (formula.length > 50000) {
    throw new Error(
      "Generated summary formula exceeds the supported size limit; no formulas were written.",
    );
  }
  return formula;
}

function formulaUpdateRequests_(sheetId, writesByColumn) {
  var requests = [];
  Object.keys(writesByColumn).forEach(function (columnText) {
    var column = Number(columnText);
    var rows = writesByColumn[columnText];
    var indexes = Object.keys(rows).map(Number).sort(function (a, b) { return a - b; });
    if (!indexes.length) return;
    var start = indexes[0];
    var end = start;
    var formulas = [rows[start]];
    function flush() {
      requests.push({
        updateCells: {
          range: {
            sheetId: sheetId,
            startRowIndex: start,
            endRowIndex: end + 1,
            startColumnIndex: column,
            endColumnIndex: column + 1,
          },
          rows: formulas.map(function (formula) {
            return { values: [{ userEnteredValue: { formulaValue: formula } }] };
          }),
          fields: "userEnteredValue",
        },
      });
    }
    for (var i = 1; i < indexes.length; i++) {
      if (indexes[i] === end + 1) {
        end = indexes[i];
        formulas.push(rows[indexes[i]]);
      } else {
        flush();
        start = indexes[i];
        end = start;
        formulas = [rows[start]];
      }
    }
    flush();
  });
  return requests;
}

function makeRollbackSnapshot_(spreadsheet, plans) {
  return {
    version: 1,
    spreadsheetId: spreadsheet.getId(),
    sheets: plans.map(function (plan) {
      var formulas = [];
      plan.participants.forEach(function (participant) {
        PAYOUT_SUMMARY_STATUS.forEach(function (status) {
          var column = plan.summaryColumns[status.header];
          formulas.push({
            cell: columnName_(column) + (participant.row + 1),
            formula: cellFormula_(plan.layout, participant.row, column),
          });
        });
      });
      return {
        title: plan.title,
        sheetId: plan.sheetId,
        unclaimedColumn: plan.unclaimedColumn,
        sourceStart: plan.sourceStart,
        sourceEnd: plan.sourceEnd,
        endOffset: plan.endOffset,
        participants: plan.participants.map(function (participant) {
          return { row: participant.row + 1, tag: participant.tag };
        }),
        formulas: formulas,
      };
    }),
  };
}

function getPayoutSpreadsheet_() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) throw new Error("This script must be bound to the payout spreadsheet.");
  if (!Array.isArray(PAYOUT_SUMMARY_TAB_ALLOWLIST) ||
    !PAYOUT_SUMMARY_TAB_ALLOWLIST.length ||
    PAYOUT_SUMMARY_TAB_ALLOWLIST.some(function (name) {
      return !name || name === "REPLACE_WITH_EXACT_PAYOUT_TAB_NAME";
    })) {
    throw new Error("Configure an explicit payout worksheet-name allowlist before running this script.");
  }
  var unique = {};
  PAYOUT_SUMMARY_TAB_ALLOWLIST.forEach(function (name) {
    if (unique[name]) throw new Error('Duplicate worksheet in payout allowlist: "' + name + '".');
    unique[name] = true;
  });
  return spreadsheet;
}

function getAllowlistedSheet_(spreadsheet, name) {
  if (PAYOUT_SUMMARY_TAB_ALLOWLIST.indexOf(name) === -1) {
    throw new Error('Worksheet "' + name + '" is not in the configured payout allowlist.');
  }
  var sheet = spreadsheet.getSheetByName(name);
  if (!sheet) throw new Error('Configured payout worksheet "' + name + '" does not exist.');
  return sheet;
}

function withPayoutSummaryLock_(callback) {
  var lock = LockService.getDocumentLock();
  if (!lock || !lock.tryLock(30000)) {
    var error = new Error("Could not acquire the payout-summary document lock.");
    notifyPayoutSummaryFailure_(error);
    throw error;
  }
  try {
    return callback();
  } finally {
    lock.releaseLock();
  }
}

function notifyPayoutSummaryFailure_(error) {
  var message = error && error.message ? error.message : String(error);
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(message, "Payout totals ERROR", 12);
  } catch (ignored) {
    // Trigger failures are also rethrown for Apps Script's execution/error log.
  }
  console.error("Payout summary tooling failed: " + message);
}

function apiCellAt_(layout, row, column) {
  for (var i = 0; i < layout.apiGrid.length; i++) {
    var grid = layout.apiGrid[i];
    var startRow = grid.startRow || 0;
    var startColumn = grid.startColumn || 0;
    var localRow = row - startRow;
    var localColumn = column - startColumn;
    if (localRow < 0 || localColumn < 0) continue;
    var rowData = (grid.rowData || [])[localRow];
    var cell = rowData && (rowData.values || [])[localColumn];
    if (cell) return cell;
  }
  return {};
}

function backgroundRgb_(format) {
  if (!format) return null;
  var style = format.backgroundColorStyle;
  if (style && style.rgbColor) return style.rgbColor;
  return format.backgroundColor || null;
}

function hasThemeBackground_(format) {
  return Boolean(
    format &&
      format.backgroundColorStyle &&
      format.backgroundColorStyle.themeColor,
  );
}

function rgbHex_(rgb) {
  function component(value) {
    return Math.max(0, Math.min(255, Math.round((Number(value) || 0) * 255)));
  }
  return (
    "#" +
    [rgb.red, rgb.green, rgb.blue]
      .map(function (value) { return component(value).toString(16).padStart(2, "0"); })
      .join("")
  );
}

function valueAt_(layout, row, column) {
  return (layout.values[row] || [])[column];
}

function formulaAt_(layout, row, column) {
  return (layout.formulas[row] || [])[column] || "";
}

function cellFormula_(layout, row, column) {
  var formula = formulaAt_(layout, row, column);
  if (!formula) {
    throw new Error(location_(layout, row, column) + " is missing its summary formula.");
  }
  return formula;
}

function location_(layout, row, column) {
  return '"' + layout.title + '"!' + columnName_(column) + (row + 1);
}

function normalizeCellRef_(reference) {
  return String(reference).replace(/\$/g, "").toUpperCase();
}

function parseCellRef_(reference) {
  var match = /^\$?([A-Z]+)\$?(\d+)$/i.exec(reference);
  if (!match) throw new Error("Invalid cell reference in supported formula: " + reference);
  return { column: columnIndex_(match[1]) + 1, row: Number(match[2]) };
}

function columnIndex_(letters) {
  return String(letters).toUpperCase().split("").reduce(function (index, letter) {
    return index * 26 + letter.charCodeAt(0) - 64;
  }, 0) - 1;
}

function columnName_(zeroBasedColumn) {
  var number = zeroBasedColumn + 1;
  var result = "";
  while (number > 0) {
    var remainder = (number - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    number = Math.floor((number - 1) / 26);
  }
  return result;
}

function parseA1Cell_(address) {
  var match = /^([A-Z]+)(\d+)$/i.exec(String(address || ""));
  if (!match) throw new Error("Invalid summary cell address in rollback backup.");
  return { column: columnIndex_(match[1]), row: Number(match[2]) - 1 };
}

function countFormulaWrites_(writesByColumn) {
  return Object.keys(writesByColumn).reduce(function (total, column) {
    return total + Object.keys(writesByColumn[column]).length;
  }, 0);
}

function quoteSheetName_(name) {
  return "'" + String(name).replace(/'/g, "''") + "'";
}

function digestPayoutSummary_(text) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    text,
    Utilities.Charset.UTF_8,
  );
  return Utilities.base64Encode(digest);
}

function payoutSummaryAuditHtml_(payload) {
  return '<!doctype html><meta charset="utf-8"><style>' +
    'body{font:14px Arial,sans-serif;padding:16px}pre,textarea{width:100%;box-sizing:border-box}' +
    'pre{white-space:pre-wrap;background:#f4f4f4;padding:12px}textarea{height:170px}' +
    'button{margin:8px 8px 8px 0;padding:8px} .warn{color:#8a1c1c;font-weight:bold}' +
    '</style><h2>Read-only migration audit</h2>' +
    '<p class="warn">No sheet formulas were changed. Save the rollback JSON before confirming the audit.</p>' +
    '<pre id="report"></pre><button id="download">Download rollback JSON</button>' +
    '<p><label><input id="saved" type="checkbox"> I saved the rollback JSON somewhere safe.</label></p>' +
    '<button id="confirm">Confirm backup and enable migration</button>' +
    '<div id="state"></div><script>const data=' + payload + ';' +
    'document.getElementById("report").textContent=JSON.stringify(data.report,null,2);' +
    'document.getElementById("download").onclick=()=>{const blob=new Blob([JSON.stringify(data.snapshot,null,2)],{type:"application/json"});' +
    'const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download="payout-summary-rollback.json";a.click();URL.revokeObjectURL(a.href);};' +
    'document.getElementById("confirm").onclick=()=>{if(!document.getElementById("saved").checked){alert("Download and save the rollback JSON first.");return;}' +
    'google.script.run.withSuccessHandler(()=>document.getElementById("state").textContent="Backup acknowledged; run Migrate to native totals within 30 minutes.")' +
    '.withFailureHandler(e=>document.getElementById("state").textContent=e.message).recordPayoutSummaryAudit(data.token);};' +
    '</script>';
}

function payoutSummaryRestoreHtml_() {
  return '<!doctype html><meta charset="utf-8"><style>body{font:14px Arial,sans-serif;padding:16px}' +
    'textarea{width:100%;height:220px}button{margin:8px 8px 8px 0;padding:8px}</style>' +
    '<p>Select the rollback JSON downloaded during audit. This restores only saved summary formulas and removes the managed marker.</p>' +
    '<input id="file" type="file" accept=".json,application/json"><p>Or paste the backup JSON:</p>' +
    '<textarea id="data"></textarea><p><label><input id="confirm" type="checkbox"> I understand this overwrites current summary formulas on allowlisted tabs.</label></p>' +
    '<button id="restore">Restore formulas</button><div id="state"></div><script>' +
    'document.getElementById("file").onchange=e=>{const f=e.target.files[0];if(f){const r=new FileReader();r.onload=x=>document.getElementById("data").value=x.target.result;r.readAsText(f);}};' +
    'document.getElementById("restore").onclick=()=>{if(!document.getElementById("confirm").checked){alert("Confirm rollback first.");return;}' +
    'try{const data=JSON.parse(document.getElementById("data").value);google.script.run.withSuccessHandler(()=>document.getElementById("state").textContent="Rollback complete.")' +
    '.withFailureHandler(e=>document.getElementById("state").textContent=e.message).restorePayoutSummaryBackup(data);}catch(e){document.getElementById("state").textContent=e.message;}};' +
    '</script>';
}
