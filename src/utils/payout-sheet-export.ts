import type { sheets_v4 } from "googleapis";
import type {
  PayoutSheetMember,
  PayoutFinalizationShareAmount,
  PayoutFinalizationTotals,
  PayoutSheetSnapshot,
  PayoutSheetFormula,
  PayoutSheetGrid as Grid,
  PayoutSheetRequest as Request,
} from "../types/payout-sheet-export.js";
import {
  EMPTY_SHARE_COLOR,
  PAYOUT_BACKGROUND_FIELDS,
  PAYOUT_EXPORT_METADATA_KEY,
  PAYOUT_VALUE_AND_BACKGROUND_FIELDS,
  PENDING_SHARE_COLOR,
  READY_SHARE_COLOR,
  NO_SHARE_COLOR,
} from "../constants/payout-sheet-export.js";
import { formatZeny } from "./format-zeny.js";
import {
  findUnclaimedColumn,
  payoutCellText,
  payoutColumnLabel,
  sheetGrid,
} from "./payout-sheet.js";
export {
  findUnclaimedColumn,
  payoutCellText,
  payoutColumnLabel,
  sheetGrid,
} from "./payout-sheet.js";
import {
  hasNativePayoutSummaries,
  withNativePayoutSummaries,
} from "./payout-native-summaries.js";

export {
  PAYOUT_EXPORT_METADATA_KEY,
  PENDING_SHARE_COLOR,
  READY_SHARE_COLOR,
  NO_SHARE_COLOR,
} from "../constants/payout-sheet-export.js";

/**
 * Builds the default purple share formula using fixed total/reimbursement rows.
 * @param column Zero-based run column.
 * @param participants Positive number of unique Discord participants, not roster slots.
 * @returns A cell whose default formula should be reviewed for run-specific adjustments.
 */
export const buildPendingShareCell = (
  column: number,
  participants: number,
): sheets_v4.Schema$CellData => {
  if (!Number.isInteger(participants) || participants <= 0) {
    throw new Error("The roster must have at least one unique participant.");
  }
  const label = payoutColumnLabel(column);
  return {
    userEnteredValue: {
      formulaValue: `=(${label}$6-${label}$8)/${participants}`,
    },
    userEnteredFormat: { backgroundColor: PENDING_SHARE_COLOR },
  };
};

export const hasPendingColor = (cell?: sheets_v4.Schema$CellData): boolean => {
  if (!cell) return false;
  const color =
    cell.effectiveFormat?.backgroundColorStyle?.rgbColor ??
    cell.effectiveFormat?.backgroundColor ??
    cell.userEnteredFormat?.backgroundColor;
  return Boolean(
    color &&
    ["red", "green", "blue"].every(
      (component) =>
        Math.abs(
          ((color[component as keyof typeof color] as number) ?? 0) -
            PENDING_SHARE_COLOR[component as keyof typeof PENDING_SHARE_COLOR],
        ) < 0.01,
    ),
  );
};

const hasEmptyShareColor = (cell: sheets_v4.Schema$CellData): boolean => {
  const color =
    cell.effectiveFormat?.backgroundColorStyle?.rgbColor ??
    cell.effectiveFormat?.backgroundColor ??
    cell.userEnteredFormat?.backgroundColor;
  return Boolean(
    color &&
    ["red", "green", "blue"].every(
      (component) =>
        Math.abs(
          ((color[component as keyof typeof color] as number) ?? 0) -
            EMPTY_SHARE_COLOR[component as keyof typeof EMPTY_SHARE_COLOR],
        ) < 0.01,
    ),
  );
};

/**
 * Refuses processed colors, numeric overrides, and unknown financial cell states.
 * @param cell Existing run cell, including effective formatting after conditional rules.
 * @throws When a cell is processed, manually changed, or not a purple default formula.
 */
export const validatePendingShareCell = (
  cell: sheets_v4.Schema$CellData,
  column: number,
  participants: number,
): void => {
  const value = cell.userEnteredValue;
  if (!value || Object.keys(value).length === 0) {
    const color =
      cell.effectiveFormat?.backgroundColorStyle?.rgbColor ??
      cell.effectiveFormat?.backgroundColor ??
      cell.userEnteredFormat?.backgroundColor;
    if (color && !hasPendingColor(cell) && !hasEmptyShareColor(cell)) {
      throw new Error(
        "This run has processed or manually changed shares; update Google Sheets manually.",
      );
    }
    return;
  }
  if (
    !hasPendingColor(cell) ||
    value.formulaValue !==
      buildPendingShareCell(column, participants).userEnteredValue?.formulaValue
  ) {
    throw new Error(
      "This run has processed or manually changed shares; update Google Sheets manually.",
    );
  }
};

const normalizeTag = (tag: string): string =>
  tag.trim().replace(/^@/, "").toLowerCase();

const cellUpdate = (
  sheetId: number,
  rowIndex: number,
  columnIndex: number,
  cell: sheets_v4.Schema$CellData,
  fields = "userEnteredValue",
): Request => ({
  updateCells: {
    start: { sheetId, rowIndex, columnIndex },
    rows: [{ values: [cell] }],
    fields,
  },
});

const textCell = (text: string): sheets_v4.Schema$CellData => ({
  userEnteredValue: { stringValue: text },
});

const identityRows = (
  grid: Grid,
  column: number,
  start: number,
): Map<string, number> => {
  const rows = new Map<string, number>();
  grid.forEach((cells, index) => {
    const tag = normalizeTag(payoutCellText(cells[column]));
    if (index < start || !tag) return;
    if (rows.has(tag))
      throw new Error(`Duplicate Discord tag @${tag} in the spreadsheet.`);
    rows.set(tag, index);
  });
  return rows;
};

const ensureCapacity = (
  sheet: sheets_v4.Schema$Sheet,
  lastRow: number,
): Request[] => {
  const count = sheet.properties?.gridProperties?.rowCount ?? 0;
  return lastRow < count
    ? []
    : [
        {
          appendDimension: {
            sheetId: sheet.properties!.sheetId!,
            dimension: "ROWS",
            length: lastRow + 1 - count,
          },
        },
      ];
};

const copyRow = (
  sheetId: number,
  sourceRow: number,
  destinationRow: number,
  startColumnIndex: number,
  endColumnIndex: number,
  pasteType: string,
): Request => ({
  copyPaste: {
    source: {
      sheetId,
      startRowIndex: sourceRow,
      endRowIndex: sourceRow + 1,
      startColumnIndex,
      endColumnIndex,
    },
    destination: {
      sheetId,
      startRowIndex: destinationRow,
      endRowIndex: destinationRow + 1,
      startColumnIndex,
      endColumnIndex,
    },
    pasteType,
  },
});

const mirroredIdentityColumns = (
  headers: sheets_v4.Schema$CellData[],
  tagColumn: number,
  boundary: number,
): Map<number, "name" | "discord"> => {
  const columns = new Map<number, "name" | "discord">();
  if (tagColumn !== 2) return columns;
  headers.forEach((cell, column) => {
    const header = payoutCellText(cell).trim().toLowerCase();
    if (column > boundary && (header === "name" || header === "discord")) {
      columns.set(column, header);
    }
  });
  return columns;
};

const isNativeSummaryReference = (
  reference: string,
  row: number,
  boundary?: number,
): boolean => {
  const match = /^\$?([A-Z]+)(\d+)$/i.exec(reference);
  if (!match || Number(match[2]) !== row) return false;
  const column = [...match[1]!.toUpperCase()].reduce(
    (value, character) => value * 26 + character.codePointAt(0)! - 64,
    0,
  ) - 1;
  return column >= 4 && (boundary == null || column <= boundary + 1);
};

const isNativeGuildSummaryFormula = (
  formula: string,
  row: number,
  boundary?: number,
): boolean => {
  const [body = "", deduction, ...extra] = formula.toUpperCase().split("-");
  if (extra.length) return false;
  if (deduction !== undefined && !isNativeSummaryReference(deduction, row, boundary))
    return false;
  if (body === "=0") return true;
  if (!body.startsWith("=SUM(") || !body.endsWith(")")) return false;
  return body.slice(5, -1).split(",").every((term) => {
    const references = term.split(":");
    return references.length <= 2 &&
      references.every((reference) => isNativeSummaryReference(reference, row, boundary));
  });
};

const isGuildSummaryBoundary = (
  end: string,
  deduction: string | undefined,
  boundary?: number,
): boolean => {
  if (boundary == null) return true;
  const endColumn = end.replace(/[$\d]/g, "").toUpperCase();
  const endIndex = [...endColumn].reduce(
    (index, character) => index * 26 + character.codePointAt(0)! - 64,
    0,
  ) - 1;
  if (endIndex < 5 || endIndex > boundary + 1) return false;
  return !deduction ||
    deduction.replace(/[$\d]/g, "").toUpperCase() === payoutColumnLabel(boundary);
};

const isGuildSummaryFormula = (
  formula: string,
  row: number,
  boundary?: number,
  native = false,
): boolean => {
  const normalized = formula.replace(/\s+/g, "");
  if (native && !normalized.toLowerCase().startsWith("=sumbycolor("))
    return isNativeGuildSummaryFormula(normalized, row, boundary);
  const sum =
    /^=SUM\((\$?[DEF]\d+):(\$?[A-Z]+\d+)\)(?:-(\$?[A-Z]+\d+))?$/i.exec(
      normalized,
    );
  const colored =
    /^=sumByColor\(ADDRESS\(ROW\(([A-Z$]+\d+)\),COLUMN\(([A-Z$]+\d+)\)\)&":"&ADDRESS\(ROW\(([A-Z$]+\d+)\),COLUMN\(([A-Z$]+\d+)\)\),"#(?:8e7cc3|ffd966|00ff00)"\)(?:-([A-Z$]+\d+))?$/i.exec(
      normalized,
    );
  if (!sum && !colored) return false;
  if (colored && (colored[1] !== colored[2] || colored[3] !== colored[4]))
    return false;
  const start = sum?.[1] ?? colored![1]!;
  const end = sum?.[2] ?? colored![3]!;
  const deduction = sum ? sum[3] : colored![5];
  if (!/^\$?[DEF]\d+$/i.test(start)) return false;
  const references = [start, end, ...(deduction ? [deduction] : [])];
  if (
    !references.every(
      (reference) => Number(/^\$?[A-Z]+(\d+)$/i.exec(reference)?.[1]) === row,
    )
  )
    return false;
  return isGuildSummaryBoundary(end, deduction, boundary);
};

const validateGuildFormulaTemplate = (
  formulas: PayoutSheetFormula[],
  template: number,
  boundary: number,
  mirroredColumns: Map<number, "name" | "discord">,
  native = false,
): void => {
  for (const { column, formula } of formulas) {
    if (column <= boundary || mirroredColumns.has(column)) continue;
    if (!isGuildSummaryFormula(formula, template + 1, boundary, native)) {
      throw new Error(
        `Guild template ${payoutColumnLabel(column)}${template + 1} must use row-relative SUM formulas, supported sumByColor formulas, or mirrored identities; update Google Sheets manually.`,
      );
    }
  }
};

const validateFormulaTemplate = (
  formulas: PayoutSheetFormula[],
  tagColumn: number,
  template: number,
  worksheet?: string,
  requiredGuildRow?: number,
): void => {
  if (tagColumn !== 0) return;
  if (!worksheet || !formulas.length) {
    throw new Error(
      "Combined template formulas must look up this row's Discord tag; update Google Sheets manually.",
    );
  }
  let foundWorksheetLookup = false;
  for (const { formula } of formulas) {
    const lookup = parseCombinedLookup(formula, template + 1);
    const targetsWorksheet =
      lookup?.worksheet.toLowerCase() === worksheet.toLowerCase();
    if (
      !lookup ||
      (targetsWorksheet && lookup.startRow != null && lookup.startRow > 10) ||
      (targetsWorksheet &&
        requiredGuildRow != null &&
        lookup.endRow != null &&
        lookup.endRow < requiredGuildRow)
    ) {
      throw new Error(
        "Combined template formulas must look up this row's Discord tag and cover the participant rows; update Google Sheets manually.",
      );
    }
    if (targetsWorksheet) foundWorksheetLookup = true;
  }
  if (!foundWorksheetLookup) {
    throw new Error(
      "Combined template formulas must include a lookup for this worksheet; update Google Sheets manually.",
    );
  }
};

type CombinedRangeBoundary = {
  column: number;
  absoluteColumn: string;
  absoluteRow: string;
  row?: number;
};

type CombinedLookupRange = {
  startColumn: number;
  endColumn: number;
  worksheet: string;
  startRow?: number;
  endRow?: number;
  start: CombinedRangeBoundary;
  end: CombinedRangeBoundary;
  sheetReference: string;
};

type CombinedVlookup = CombinedLookupRange & {
  kind: "vlookup";
  index: number;
  tagReference: string;
  wrapped: boolean;
};

type CombinedXlookup = {
  kind: "xlookup";
  worksheet: string;
  startRow?: number;
  endRow?: number;
  lookupRange: CombinedLookupRange;
  resultRange: CombinedLookupRange;
  tagReference: string;
  wrapped: boolean;
};

type CombinedLookup = CombinedVlookup | CombinedXlookup;

const columnIndex = (label: string): number =>
  [...label.toUpperCase()].reduce(
    (value, character) => value * 26 + character.codePointAt(0)! - 64,
    0,
  ) - 1;

const parseCombinedRangeBoundary = (
  reference: string,
): CombinedRangeBoundary | undefined => {
  const match = /^(\$?)([A-Z]+)(\$?)(\d+)?$/i.exec(reference.trim());
  if (!match || (match[4] != null && match[3] !== "$")) return undefined;
  return {
    column: columnIndex(match[2]!),
    absoluteColumn: match[1]!,
    absoluteRow: match[3]!,
    ...(match[4] ? { row: Number(match[4]) } : {}),
  };
};

const parseCombinedLookupRange = (
  reference: string,
): CombinedLookupRange | undefined => {
  const match = /^('(?:[^']|'')+'|[A-Z_][\w.]*)!([^:]+):([^:]+)$/i.exec(
    reference.trim(),
  );
  if (!match) return undefined;
  const start = parseCombinedRangeBoundary(match[2]!);
  const end = parseCombinedRangeBoundary(match[3]!);
  if (!start || !end || end.column < start.column) return undefined;
  return {
    startColumn: start.column,
    endColumn: end.column,
    worksheet: unquoteWorksheet(match[1]!),
    startRow: start.row,
    endRow: end.row,
    start,
    end,
    sheetReference: match[1]!,
  };
};

const parseCombinedXlookup = (
  expression: string,
  formulaRow: number,
  wrapped: boolean,
): CombinedXlookup | undefined => {
  const match = /^XLOOKUP\(\s*(\$?A)(\d+)\s*,([^,]+),([^,]+),\s*0\s*\)$/i.exec(
    expression,
  );
  if (!match || Number(match[2]) !== formulaRow) return undefined;
  const lookup = parseCombinedLookupRange(match[3]!);
  const result = parseCombinedLookupRange(match[4]!);
  if (
    !lookup ||
    lookup.worksheet.toLowerCase() !== result?.worksheet.toLowerCase() ||
    lookup.startColumn !== lookup.endColumn ||
    result.startColumn !== result.endColumn ||
    lookup.startRow !== result.startRow ||
    lookup.endRow !== result.endRow
  ) {
    return undefined;
  }
  return {
    kind: "xlookup",
    worksheet: lookup.worksheet,
    startRow: lookup.startRow,
    endRow: lookup.endRow,
    lookupRange: lookup,
    resultRange: result,
    tagReference: `${match[1]}${match[2]}`,
    wrapped,
  };
};

const unwrapCombinedLookup = (
  expression: string,
): { expression: string; wrapped: boolean } | undefined => {
  const prefix = "IFERROR(";
  if (!expression.toUpperCase().startsWith(prefix))
    return { expression, wrapped: false };
  if (!expression.endsWith(")")) return undefined;
  const separator = expression.lastIndexOf(",");
  if (
    separator < prefix.length ||
    expression.slice(separator + 1, -1).trim() !== "0"
  )
    return undefined;
  return {
    expression: expression.slice(prefix.length, separator).trim(),
    wrapped: true,
  };
};

const parseCombinedLookup = (
  formula: string,
  formulaRow: number,
  worksheet?: string,
): CombinedLookup | undefined => {
  if (!formula.startsWith("=")) return undefined;
  const wrapper = unwrapCombinedLookup(formula.slice(1).trim());
  if (!wrapper) return undefined;
  const unwrapped = wrapper.expression;
  const xlookup = parseCombinedXlookup(unwrapped, formulaRow, wrapper.wrapped);
  if (xlookup) {
    return worksheet == null ||
      xlookup.worksheet.toLowerCase() === worksheet.toLowerCase()
      ? xlookup
      : undefined;
  }
  const match =
    /^VLOOKUP\(\s*(\$?A)(\d+)\s*,([\s\S]*),\s*(\d+)\s*,\s*(?:FALSE|0)\s*\)$/i.exec(
      unwrapped,
    );
  if (!match || Number(match[2]) !== formulaRow) return undefined;
  const range = parseCombinedLookupRange(match[3]!);
  const index = Number(match[4]);
  if (
    range?.startColumn !== 2 ||
    (worksheet != null &&
      range.worksheet.toLowerCase() !== worksheet.toLowerCase()) ||
    !Number.isInteger(index) ||
    index < 1 ||
    index > range.endColumn - range.startColumn + 1
  ) {
    return undefined;
  }
  return {
    ...range,
    kind: "vlookup",
    index,
    tagReference: `${match[1]}${match[2]}`,
    wrapped: wrapper.wrapped,
  };
};

const unquoteWorksheet = (reference: string): string =>
  reference.startsWith("'")
    ? reference.slice(1, -1).replaceAll("''", "'")
    : reference;

const closingFormulaQuote = (formula: string, start: number): number => {
  const quote = formula[start]!;
  let end = formula.indexOf(quote, start + 1);
  while (end !== -1 && formula[end + 1] === quote) {
    end = formula.indexOf(quote, end + 2);
  }
  return end;
};

const formulaReferenceToken = (
  formula: string,
  start: number,
): { end: number; worksheet?: string } => {
  const character = formula[start];
  if (character === "'" || character === '"') {
    const end = closingFormulaQuote(formula, start);
    return {
      end,
      worksheet:
        character === "'"
          ? unquoteWorksheet(formula.slice(start, end + 1))
          : undefined,
    };
  }
  const identifier = /[A-Z_][\w.]*/iy;
  identifier.lastIndex = start;
  const match = identifier.exec(formula);
  return {
    end: match ? identifier.lastIndex - 1 : start,
    worksheet: match?.[0],
  };
};

const formulaReferencesWorksheet = (
  formula: string,
  worksheet: string,
): boolean => {
  let index = 0;
  while (index < formula.length) {
    const token = formulaReferenceToken(formula, index);
    if (token.end < index) return false;
    if (
      formula[token.end + 1] === "!" &&
      token.worksheet?.toLowerCase() === worksheet.toLowerCase()
    )
      return true;
    index = token.end + 1;
  }
  return false;
};

const rewriteCombinedLookup = (
  lookup: CombinedVlookup,
  insertions: number[],
  endRow = lookup.endRow,
): string => {
  let startColumn = lookup.startColumn;
  let endColumn = lookup.endColumn;
  let targetColumn = startColumn + lookup.index - 1;
  for (const insertion of insertions) {
    if (startColumn >= insertion) startColumn += 1;
    if (endColumn >= insertion) endColumn += 1;
    if (targetColumn >= insertion) targetColumn += 1;
  }
  const index = targetColumn - startColumn + 1;
  const start = `${lookup.start.absoluteColumn}${payoutColumnLabel(startColumn)}${lookup.start.absoluteRow}${lookup.startRow ?? ""}`;
  const end = `${lookup.end.absoluteColumn}${payoutColumnLabel(endColumn)}${lookup.end.absoluteRow}${endRow ?? ""}`;
  const formula = `VLOOKUP(${lookup.tagReference},${lookup.sheetReference}!${start}:${end},${index},FALSE)`;
  return lookup.wrapped ? `=IFERROR(${formula},0)` : `=${formula}`;
};

const rewriteCombinedXlookup = (
  lookup: CombinedXlookup,
  endRow: number,
): string => {
  const range = (reference: CombinedLookupRange): string => {
    const start = `${reference.start.absoluteColumn}${payoutColumnLabel(reference.startColumn)}${reference.start.absoluteRow}${reference.startRow ?? ""}`;
    const end = `${reference.end.absoluteColumn}${payoutColumnLabel(reference.endColumn)}${reference.end.absoluteRow}${endRow}`;
    return `${reference.sheetReference}!${start}:${end}`;
  };
  const expression = `XLOOKUP(${lookup.tagReference},${range(lookup.lookupRange)},${range(lookup.resultRange)},0)`;
  return lookup.wrapped ? `=IFERROR(${expression},0)` : `=${expression}`;
};

const combinedLookupAdjustments = (
  sheet: sheets_v4.Schema$Sheet,
  grid: Grid,
  worksheet: string,
  requiredGuildRow: number,
  insertions: number[],
  guildGrid: Grid,
  extendedGuildRow?: number,
): Request[] => {
  const requests: Request[] = [];
  grid.forEach((cells, row) => {
    cells.forEach((cell, column) => {
      const formula = cell.userEnteredValue?.formulaValue;
      if (!formula || !formulaReferencesWorksheet(formula, worksheet)) return;
      const lookup = parseCombinedLookup(formula, row + 1, worksheet);
      if (
        !lookup ||
        (lookup.startRow != null && lookup.startRow > 10) ||
        (lookup.endRow != null && lookup.endRow < requiredGuildRow)
      ) {
        throw new Error(
          "A Combined lookup formula is unsupported or does not cover the participant rows; update Google Sheets manually.",
        );
      }
      if (lookup.kind === "xlookup") {
        const header = payoutCellText(
          guildGrid[8]?.[lookup.lookupRange.startColumn],
        )
          .trim()
          .toLowerCase();
        if (header !== "discord") {
          throw new Error(
            `Combined ${payoutColumnLabel(column)}${row + 1} must look up a Discord column in the payout worksheet.`,
          );
        }
        if (
          lookup.endRow != null &&
          extendedGuildRow != null &&
          lookup.endRow < extendedGuildRow
        ) {
          requests.push(
            cellUpdate(sheet.properties!.sheetId!, row, column, {
              userEnteredValue: {
                formulaValue: rewriteCombinedXlookup(lookup, extendedGuildRow),
              },
            }),
          );
        }
        return;
      }
      const endRow =
        lookup.endRow != null && extendedGuildRow != null
          ? Math.max(lookup.endRow, extendedGuildRow)
          : lookup.endRow;
      if (insertions.length || endRow !== lookup.endRow) {
        requests.push(
          cellUpdate(sheet.properties!.sheetId!, row, column, {
            userEnteredValue: {
              formulaValue: rewriteCombinedLookup(lookup, insertions, endRow),
            },
          }),
        );
      }
    });
  });
  return requests;
};

const createAppendRowGuard = (
  template: sheets_v4.Schema$CellData[],
  row: number,
  shareTotalColumn: number,
  mirroredColumns: Map<number, "name" | "discord">,
) => {
  return (cell: sheets_v4.Schema$CellData, column: number): boolean => {
    if (!cell.userEnteredValue || mirroredColumns.has(column)) {
      return false;
    }
    if (column === shareTotalColumn && cell.userEnteredValue.formulaValue) {
      const expected = rebaseSimpleSum(template[column] ?? {}, row)
        .userEnteredValue?.formulaValue;
      if (expected && cell.userEnteredValue.formulaValue === expected) {
        return false;
      }
    }
    return true;
  };
};

const validateExistingCombinedMembers = (
  grid: Grid,
  rows: Map<string, number>,
  members: PayoutSheetMember[],
  worksheet: string,
  requiredGuildRow?: number,
): void => {
  for (const member of members) {
    const row = rows.get(normalizeTag(member.discordTag));
    if (row == null) continue;
    const formulas = (grid[row] ?? []).flatMap((cell, column) => {
      const formula = cell.userEnteredValue?.formulaValue;
      return formula && formulaReferencesWorksheet(formula, worksheet)
        ? [{ column, formula }]
        : [];
    });
    validateFormulaTemplate(formulas, 0, row, worksheet, requiredGuildRow);
  }
};

const addMembers = (
  sheet: sheets_v4.Schema$Sheet,
  grid: Grid,
  tagColumn: number,
  start: number,
  members: PayoutSheetMember[],
  {
    boundary = 0,
    worksheet,
    requiredGuildRow,
  }: { boundary?: number; worksheet?: string; requiredGuildRow?: number } = {},
): { requests: Request[]; rows: Map<string, number> } => {
  const rows = identityRows(grid, tagColumn, start);
  if (tagColumn === 0 && worksheet) {
    validateExistingCombinedMembers(
      grid,
      rows,
      members,
      worksheet,
      requiredGuildRow,
    );
  }
  const missing = members.filter(
    (member) => !rows.has(normalizeTag(member.discordTag)),
  );
  if (!missing.length) return { requests: [], rows };
  const template = Math.max(start - 1, ...rows.values());
  if (template < start)
    throw new Error("No participant formula template row is available.");
  const sheetId = sheet.properties!.sheetId!;
  const width = sheet.properties?.gridProperties?.columnCount ?? 0;
  const formulas = (grid[template] ?? []).flatMap((cell, index) =>
    cell.userEnteredValue?.formulaValue
      ? [{ column: index, formula: cell.userEnteredValue.formulaValue }]
      : [],
  );
  const mirroredColumns = mirroredIdentityColumns(
    grid[start - 1] ?? [],
    tagColumn,
    boundary,
  );
  const shareTotalColumn =
    tagColumn === 2
      ? (grid[start - 1] ?? []).findIndex(
          (cell, column) =>
            column > boundary &&
            payoutCellText(cell).trim().toLowerCase() === "share total",
        )
      : -1;
  if (tagColumn === 2) {
    if (
      shareTotalColumn !== -1 &&
      !formulas.some(({ column }) => column === shareTotalColumn)
    ) {
      throw new Error(
        "The Share Total formula template is missing; update Google Sheets manually.",
      );
    }
    validateGuildFormulaTemplate(
      formulas, template, boundary, mirroredColumns,
      hasNativePayoutSummaries({ sheets: [sheet] }, sheet.properties!.title!),
    );
  }
  validateFormulaTemplate(
    formulas,
    tagColumn,
    template,
    worksheet,
    requiredGuildRow,
  );
  const requests = ensureCapacity(sheet, template + missing.length);
  missing.forEach((member, offset) => {
    const row = template + offset + 1;
    const containsExistingData = createAppendRowGuard(
      grid[template] ?? [],
      row,
      shareTotalColumn,
      mirroredColumns,
    );
    if (grid[row]?.some((cell, column) => containsExistingData(cell, column))) {
      throw new Error(
        "The next participant row contains existing data; update Google Sheets manually.",
      );
    }
    requests.push(copyRow(sheetId, template, row, 0, width, "PASTE_FORMAT"));
    if (tagColumn === 2) {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: row,
            endRowIndex: row + 1,
            startColumnIndex: 5,
            endColumnIndex: boundary,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: EMPTY_SHARE_COLOR,
            },
          },
          fields: PAYOUT_BACKGROUND_FIELDS,
        },
      });
    }
    const copiedFormulas =
      tagColumn === 0
        ? formulas
        : formulas.filter(
            ({ column }) => column > boundary && !mirroredColumns.has(column),
          );
    for (const { column } of copiedFormulas) {
      requests.push(
        copyRow(sheetId, template, row, column, column + 1, "PASTE_FORMULA"),
      );
    }
    if (tagColumn === 2) {
      requests.push(
        cellUpdate(sheetId, row, 0, textCell(member.displayName)),
        cellUpdate(sheetId, row, 1, textCell("Y")),
      );
      for (const [column, identity] of mirroredColumns) {
        requests.push(
          cellUpdate(
            sheetId,
            row,
            column,
            textCell(
              identity === "name"
                ? member.displayName
                : `@${normalizeTag(member.discordTag)}`,
            ),
          ),
        );
      }
    }
    requests.push(
      cellUpdate(
        sheetId,
        row,
        tagColumn,
        textCell(`@${normalizeTag(member.discordTag)}`),
      ),
    );
    rows.set(normalizeTag(member.discordTag), row);
  });
  return { requests, rows };
};

const metadataMatchesColumn = (
  metadata: sheets_v4.Schema$DeveloperMetadata,
  sheetId: number | null | undefined,
  column: number,
): boolean => {
  const range = metadata.location?.dimensionRange;
  return (
    range?.dimension === "COLUMNS" &&
    range.sheetId === sheetId &&
    range.startIndex === column &&
    range.endIndex === column + 1
  );
};

const managedColumn = (
  sheet: sheets_v4.Schema$Sheet,
  identifier: string,
): number | undefined => {
  const markers = (sheet.developerMetadata ?? []).filter(
    (entry) =>
      entry.metadataKey === PAYOUT_EXPORT_METADATA_KEY &&
      entry.metadataValue === identifier,
  );
  if (!markers.length) return undefined;
  const column = markers[0]!.location?.dimensionRange?.startIndex;
  if (
    column == null ||
    !metadataMatchesColumn(markers[0]!, sheet.properties?.sheetId, column)
  ) {
    throw new Error("Invalid Export ID column metadata.");
  }
  if (
    markers.some(
      (marker) =>
        !metadataMatchesColumn(marker, sheet.properties?.sheetId, column),
    )
  ) {
    throw new Error(
      "Duplicate Export ID metadata; update Google Sheets manually.",
    );
  }
  return column;
};

const hasTextBasedRange = (formula: string): boolean => {
  const fragments = formula.split('"');
  for (let index = 1; index < fragments.length; index += 2) {
    const boundaries = fragments[index]!.split(":");
    for (let boundary = 1; boundary < boundaries.length; boundary += 1) {
      const reversed = [...boundaries[boundary - 1]!].reverse().join("");
      if (
        /^\d+\$?[A-Z]+/i.test(reversed) &&
        /^\$?[A-Z]+\$?\d+/i.test(boundaries[boundary]!)
      )
        return true;
    }
  }
  return false;
};

const aggregateAdjustments = (
  sheet: sheets_v4.Schema$Sheet,
  grid: Grid,
  boundary: number,
  addedColumns = 1,
): Request[] => {
  const requests: Request[] = [];
  const native = hasNativePayoutSummaries({ sheets: [sheet] }, sheet.properties!.title!);
  const previous = payoutColumnLabel(boundary - 1);
  const inserted = payoutColumnLabel(boundary + addedColumns - 1);
  const endingBefore = new RegExp(
    String.raw`(:[$]?)${previous}([$]?\d+)(?!\d)`,
    "gi",
  );
  const includesBoundary = new RegExp(
    String.raw`:[$]?${payoutColumnLabel(boundary)}[$]?\d+`,
    "i",
  );
  grid.forEach((cells, row) => {
    cells.forEach((cell, column) => {
      const formula = cell.userEnteredValue?.formulaValue;
      if (!formula || column <= boundary || row < 9) return;
      if (native && ["pending", "share ready", "distributed"].includes(
        payoutCellText(grid[8]?.[column]).trim().toLowerCase(),
      )) return;
      if (hasTextBasedRange(formula)) {
        throw new Error(
          "A summary formula uses a text-based range that cannot safely shift; update Google Sheets manually.",
        );
      }
      const looksLikeRunRange = /[$]?F[$]?\d+:/i.test(formula);
      if (!looksLikeRunRange) return;
      const updated = formula.replace(endingBefore, `$1${inserted}$2`);
      if (updated === formula && !includesBoundary.test(formula)) {
        throw new Error(
          "An existing summary formula has an unsupported run range; update Google Sheets manually.",
        );
      }
      if (updated !== formula) {
        if (!/^=SUM\(\$?F\$?\d+:\$?[A-Z]+\$?\d+\)$/i.test(formula)) {
          throw new Error(
            "A summary formula needs manual range expansion before inserting a run.",
          );
        }
        requests.push(
          cellUpdate(sheet.properties!.sheetId!, row, column + addedColumns, {
            userEnteredValue: { formulaValue: updated },
          }),
        );
      }
    });
  });
  return requests;
};

const rebaseSimpleSum = (
  cell: sheets_v4.Schema$CellData,
  row: number,
): sheets_v4.Schema$CellData => {
  const formula = cell?.userEnteredValue?.formulaValue ?? "";
  const sourceRow = Number(/\d+/.exec(formula)?.[0]);
  if (isGuildSummaryFormula(formula, sourceRow)) {
    return {
      userEnteredValue: {
        formulaValue: formula.replace(
          /"[^"]*"|(\$?[A-Z]+)(\d*)/gi,
          (
            reference,
            column: string | undefined,
            referenceRow: string | undefined,
          ) => (column && referenceRow ? `${column}${row + 1}` : reference),
        ),
      },
    };
  }
  const sum = /^=SUM\((\$?F)(\$?)(\d+):(\$?[A-Z]+)(\$?)(\d+)\)$/i.exec(formula);
  if (!sum) return {};
  const firstRow = sum[2] ? sum[3] : String(row + 1);
  const lastRow = sum[5] ? sum[6] : String(row + 1);
  return {
    userEnteredValue: {
      formulaValue: `=SUM(${sum[1]}${sum[2]}${firstRow}:${sum[4]}${sum[5]}${lastRow})`,
    },
  };
};

const addedSummaryRows = (
  grid: Grid,
  rows: Map<string, number>,
  boundary: number,
): Grid => {
  const original = identityRows(grid, 2, 9);
  const existingRows = new Set(original.values());
  const template = Math.max(9, ...original.values());
  const result = grid.map((cells) => [...cells]);
  for (const row of rows.values()) {
    if (existingRows.has(row)) continue;
    result[row] = (grid[template] ?? []).map((cell, column) =>
      column > boundary ? rebaseSimpleSum(cell, row) : {},
    );
  }
  return result;
};

const columnHasMetadata = (
  sheet: sheets_v4.Schema$Sheet,
  column: number,
): boolean =>
  (sheet.developerMetadata ?? []).some((entry) => {
    const range = entry.location?.dimensionRange;
    return (
      range?.dimension === "COLUMNS" &&
      (range.startIndex ?? 0) <= column &&
      (range.endIndex ?? column + 1) > column
    );
  });

const cellHasContent = (cell?: sheets_v4.Schema$CellData): boolean =>
  Boolean(
    cell?.note ||
    [cell?.userEnteredValue, cell?.effectiveValue].some(
      (value) => value && Object.keys(value).length > 0,
    ),
  );

const columnHasContent = (
  sheet: sheets_v4.Schema$Sheet,
  grid: Grid,
  column: number,
): boolean =>
  columnHasMetadata(sheet, column) ||
  grid.some((row) => cellHasContent(row[column]));

const nextRunColumn = (
  sheet: sheets_v4.Schema$Sheet,
  grid: Grid,
  boundary: number,
): number => {
  let lastRunColumn = 4;
  for (let column = 5; column < boundary; column += 1) {
    if (
      payoutCellText(grid[4]?.[column]).trim() ||
      columnHasMetadata(sheet, column)
    ) {
      lastRunColumn = column;
    }
  }
  return lastRunColumn + 1;
};

const exportLayout = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  snapshot: PayoutSheetSnapshot,
) => {
  const sheet = spreadsheet.sheets?.find(
    (entry) => entry.properties?.title === worksheet,
  );
  const combined = spreadsheet.sheets?.find(
    (entry) => entry.properties?.title === "Combined",
  );
  if (
    sheet?.properties?.sheetId == null ||
    combined?.properties?.sheetId == null
  ) {
    throw new Error("The payout worksheet or Combined worksheet is missing.");
  }
  const sheetId = sheet.properties.sheetId;
  const grid = sheetGrid(sheet);
  if (
    !/discord/i.test(payoutCellText(grid[8]?.[2])) ||
    !/name/i.test(payoutCellText(grid[8]?.[0]))
  ) {
    throw new Error(
      "Expected Name and Discord roster headers in row 9 (columns A and C).",
    );
  }
  if (!/discord/i.test(payoutCellText(sheetGrid(combined)[1]?.[0]))) {
    throw new Error("Expected the Combined Discord tag header in A2.");
  }
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  const existing = managedColumn(sheet, snapshot.identifier);
  if (
    existing == null &&
    snapshot.mode !== "create" &&
    !snapshot.createIfMissing
  ) {
    throw new Error(
      "This older export has no linked Google Sheets column; update Google Sheets manually. In the payout thread, use `/resyncexport column:<letter>` to link a matching pending column.",
    );
  }
  const column = existing ?? nextRunColumn(sheet, grid, boundary);
  const insertColumn =
    existing == null &&
    (column >= boundary || columnHasContent(sheet, grid, column));
  if (column < 5 || (column >= boundary && existing != null)) {
    throw new Error(
      "The linked run column is outside the expected shares area.",
    );
  }
  return {
    sheet,
    combined,
    sheetId,
    grid,
    boundary,
    existing,
    column,
    insertColumn,
  };
};

const validatePopulatedShareRows = (
  rows: Map<string, number>,
  populatedRows: Set<number>,
  state: { participantCount: number; members?: PayoutSheetMember[] },
): void => {
  const expectedRows = new Set(
    state.members?.map((member) => rows.get(normalizeTag(member.discordTag))),
  );
  if (
    !state.members ||
    expectedRows.size !== state.participantCount ||
    populatedRows.size !== expectedRows.size ||
    [...populatedRows].some((row) => !expectedRows.has(row))
  ) {
    throw new Error(
      "This run has processed or manually changed shares; update Google Sheets manually.",
    );
  }
};

const validatePendingColumn = (
  grid: Grid,
  column: number,
  rosterStates: Array<{
    participantCount: number;
    members?: PayoutSheetMember[];
  }>,
): void => {
  for (const index of [5, 7]) {
    const header = grid[index]?.[column];
    if (header?.userEnteredValue && !hasPendingColor(header)) {
      throw new Error(
        "This run has processed or manually changed metadata; update Google Sheets manually.",
      );
    }
  }
  const rows = identityRows(grid, 2, 9);
  const populatedRows = new Set(
    grid.flatMap((cells, row) =>
      row >= 9 &&
      cells[column]?.userEnteredValue &&
      Object.keys(cells[column]!.userEnteredValue!).length
        ? [row]
        : [],
    ),
  );
  let lastError: unknown;
  for (const state of rosterStates) {
    try {
      validatePopulatedShareRows(rows, populatedRows, state);
      for (const row of grid.slice(9)) {
        validatePendingShareCell(
          row[column] ?? {},
          column,
          state.participantCount,
        );
      }
      for (const member of state.members ?? []) {
        const row = rows.get(normalizeTag(member.discordTag));
        if (
          row == null ||
          !grid[row]?.[column]?.userEnteredValue?.formulaValue
        ) {
          throw new Error(
            "This run has processed or manually changed shares; update Google Sheets manually.",
          );
        }
      }
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw (
    lastError ??
    new Error(
      "This run has processed or manually changed shares; update Google Sheets manually.",
    )
  );
};

const snapshotMembers = (
  snapshot: PayoutSheetSnapshot,
): PayoutSheetMember[] => {
  const members = snapshot.members ?? [];
  const uniqueIds = new Set(snapshot.userIds);
  if (
    !uniqueIds.size ||
    members.length !== uniqueIds.size ||
    new Set(members.map((member) => normalizeTag(member.discordTag))).size !==
      uniqueIds.size ||
    members.some(
      (member) =>
        !uniqueIds.has(member.userId) || !normalizeTag(member.discordTag),
    )
  ) {
    throw new Error(
      "Could not uniquely resolve every participant's Discord username.",
    );
  }
  return members;
};

const createColumnRequests = (
  sheetId: number,
  column: number,
  rowCount: number,
  snapshot: PayoutSheetSnapshot,
  insertColumn: boolean,
): Request[] => {
  const requests: Request[] = [
    ...(insertColumn
      ? [
          {
            insertDimension: {
              range: {
                sheetId,
                dimension: "COLUMNS",
                startIndex: column,
                endIndex: column + 1,
              },
              inheritFromBefore: true,
            },
          },
        ]
      : []),
    {
      copyPaste: {
        source: {
          sheetId,
          startColumnIndex: column - 1,
          endColumnIndex: column,
          startRowIndex: 4,
          endRowIndex: rowCount,
        },
        destination: {
          sheetId,
          startColumnIndex: column,
          endColumnIndex: column + 1,
          startRowIndex: 4,
          endRowIndex: rowCount,
        },
        pasteType: "PASTE_FORMAT",
      },
    },
    {
      createDeveloperMetadata: {
        developerMetadata: {
          metadataKey: PAYOUT_EXPORT_METADATA_KEY,
          metadataValue: snapshot.identifier,
          visibility: "DOCUMENT",
          location: {
            dimensionRange: {
              sheetId,
              dimension: "COLUMNS",
              startIndex: column,
              endIndex: column + 1,
            },
          },
        },
      },
    },
    cellUpdate(
      sheetId,
      4,
      column,
      {
        ...textCell(snapshot.title),
        note: snapshot.identifier,
      },
      "userEnteredValue,note",
    ),
  ];
  for (const row of [5, 7]) {
    requests.push(
      cellUpdate(
        sheetId,
        row,
        column,
        {
          userEnteredValue: { numberValue: 0 },
          userEnteredFormat: { backgroundColor: PENDING_SHARE_COLOR },
        },
        PAYOUT_VALUE_AND_BACKGROUND_FIELDS,
      ),
    );
  }
  return requests;
};

/** Keeps the new spacer white except for the copied row-9 header band. */
const emptyColumnRequests = (
  sheetId: number,
  column: number,
  rowCount: number,
): Request[] => [
  {
    insertDimension: {
      range: {
        sheetId,
        dimension: "COLUMNS",
        startIndex: column + 1,
        endIndex: column + 2,
      },
      inheritFromBefore: true,
    },
  },
  {
    repeatCell: {
      range: {
        sheetId,
        startColumnIndex: column + 1,
        endColumnIndex: column + 2,
        startRowIndex: 4,
        endRowIndex: rowCount,
      },
      cell: {
        userEnteredFormat: { backgroundColor: EMPTY_SHARE_COLOR },
      },
      fields: PAYOUT_BACKGROUND_FIELDS,
    },
  },
  {
    copyPaste: {
      source: {
        sheetId,
        startColumnIndex: column,
        endColumnIndex: column + 1,
        startRowIndex: 8,
        endRowIndex: 9,
      },
      destination: {
        sheetId,
        startColumnIndex: column + 1,
        endColumnIndex: column + 2,
        startRowIndex: 8,
        endRowIndex: 9,
      },
      pasteType: "PASTE_FORMAT",
    },
  },
];

const validateSnapshotPendingColumn = (
  grid: Grid,
  column: number,
  snapshot: PayoutSheetSnapshot,
  members: PayoutSheetMember[],
): void => {
  const rosterStates = [
    {
      participantCount: new Set(snapshot.userIds).size,
      members,
    },
    ...(snapshot.syncedParticipantCount == null
      ? []
      : [
          {
            participantCount: snapshot.syncedParticipantCount,
            members: snapshot.syncedMembers,
          },
        ]),
    ...(snapshot.previousPendingRoster
      ? [
          {
            participantCount: new Set(snapshot.previousPendingRoster.userIds)
              .size,
            members: snapshot.previousPendingRoster.members,
          },
        ]
      : []),
    ...(snapshot.pendingRosters ?? []).map((roster) => ({
      participantCount: new Set(roster.userIds).size,
      members: roster.members,
    })),
  ];
  validatePendingColumn(grid, column, rosterStates);
};

const retainedTagChanges = (
  snapshot: PayoutSheetSnapshot,
  members: PayoutSheetMember[],
): Map<string, Set<string>> => {
  const desired = new Map(
    members.map((member) => [member.userId, normalizeTag(member.discordTag)]),
  );
  const aliases = new Map<string, Set<string>>();
  const recorded = [
    ...(snapshot.syncedMembers ?? []),
    ...(snapshot.previousPendingRoster?.members ?? []),
    ...(snapshot.pendingRosters ?? []).flatMap(
      (roster) => roster.members ?? [],
    ),
  ];
  for (const member of recorded) {
    const tag = desired.get(member.userId);
    if (!tag) continue;
    const oldTag = normalizeTag(member.discordTag);
    if (oldTag === tag) continue;
    const changes = aliases.get(tag) ?? new Set<string>();
    changes.add(oldTag);
    aliases.set(tag, changes);
  }
  validateTagAliases(aliases, new Set(desired.values()));
  return aliases;
};

const validateTagAliases = (
  aliases: Map<string, Set<string>>,
  currentTags: Set<string>,
): void => {
  const owners = new Map<string, string>();
  for (const [tag, oldTags] of aliases) {
    for (const oldTag of oldTags) {
      if (
        currentTags.has(oldTag) ||
        (owners.has(oldTag) && owners.get(oldTag) !== tag)
      ) {
        throw new Error(
          "Discord tag migration is ambiguous; update Google Sheets manually.",
        );
      }
      owners.set(oldTag, tag);
    }
  }
};

/** Detects retained Discord IDs whose tags need migration across all payout worksheets. */
export const requiresPayoutIdentityMigration = (
  snapshot: PayoutSheetSnapshot,
): boolean => retainedTagChanges(snapshot, snapshot.members ?? []).size > 0;

/**
 * Confirms that an uncertain batch's pending roster is already visible in its managed column.
 * @returns False when the batch is not visibly committed or the grid cannot prove its full roster.
 */
export const isPayoutSnapshotApplied = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  snapshot: PayoutSheetSnapshot,
): boolean => {
  const layout = exportLayout(spreadsheet, worksheet, snapshot);
  if (layout.existing == null) return false;
  if (payoutCellText(layout.grid[6]?.[layout.column]) !== snapshot.vendor) {
    return false;
  }
  const members = snapshotMembers(snapshot);
  try {
    validatePendingColumn(layout.grid, layout.column, [
      { participantCount: new Set(snapshot.userIds).size, members },
    ]);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      [
        "This run has processed or manually changed metadata; update Google Sheets manually.",
        "This run has processed or manually changed shares; update Google Sheets manually.",
      ].includes(error.message)
    ) {
      return false;
    }
    throw error;
  }
};

const parsePayoutColumn = (columnName: string): number => {
  if (!/^[A-Za-z]{1,4}$/.test(columnName)) {
    throw new Error("Enter a valid Google Sheets column letter.");
  }
  return (
    [...columnName.toUpperCase()].reduce(
      (value, letter) => value * 26 + letter.codePointAt(0)! - 64,
      0,
    ) - 1
  );
};

const assertNoOtherExportLink = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  sheet: sheets_v4.Schema$Sheet,
  identifier: string,
  column: number,
): void => {
  for (const candidate of spreadsheet.sheets ?? []) {
    for (const marker of candidate.developerMetadata ?? []) {
      if (
        marker.metadataKey === PAYOUT_EXPORT_METADATA_KEY &&
        marker.metadataValue === identifier &&
        candidate !== sheet
      ) {
        throw new Error("This export is already linked in another worksheet.");
      }
    }
    for (const [index, cell] of (sheetGrid(candidate)[4] ?? []).entries()) {
      if (
        cell?.note === identifier &&
        (candidate !== sheet || index !== column)
      ) {
        throw new Error("This export has a note on a different column.");
      }
    }
  }
};

/** Validates an explicitly selected pending column and plans only its export metadata. */
export const planPayoutColumnLink = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  snapshot: PayoutSheetSnapshot,
  columnName: string,
): Request[] => {
  const column = parsePayoutColumn(columnName);
  const sheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  if (sheet?.properties?.sheetId == null) {
    throw new Error("The payout worksheet is missing.");
  }
  const linked = managedColumn(sheet, snapshot.identifier);
  if (linked != null && linked !== column) {
    throw new Error("This export is already linked to a different column.");
  }
  const grid = sheetGrid(sheet);
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  if (column < 5 || column >= boundary) {
    throw new Error("The selected column is outside the payout run area.");
  }
  if (payoutCellText(grid[4]?.[column]) !== snapshot.title) {
    throw new Error("The selected column title does not match this export.");
  }
  const note = grid[4]?.[column]?.note;
  if (note && note !== snapshot.identifier) {
    throw new Error("The selected column has a different export note.");
  }
  if (linked == null && columnHasMetadata(sheet, column)) {
    throw new Error("The selected column already has column metadata.");
  }
  if (
    (sheet.developerMetadata ?? []).some((marker) => {
      const range = marker.location?.dimensionRange;
      return (
        marker.metadataKey === PAYOUT_EXPORT_METADATA_KEY &&
        marker.metadataValue !== snapshot.identifier &&
        range?.dimension === "COLUMNS" &&
        (range.startIndex ?? 0) <= column &&
        (range.endIndex ?? column + 1) > column
      );
    })
  ) {
    throw new Error("The selected column is linked to another export.");
  }
  assertNoOtherExportLink(spreadsheet, sheet, snapshot.identifier, column);
  const metadata: sheets_v4.Schema$DeveloperMetadata = {
    metadataKey: PAYOUT_EXPORT_METADATA_KEY,
    metadataValue: snapshot.identifier,
    visibility: "DOCUMENT",
    location: {
      dimensionRange: {
        sheetId: sheet.properties.sheetId,
        dimension: "COLUMNS",
        startIndex: column,
        endIndex: column + 1,
      },
    },
  };
  const candidate = structuredClone(spreadsheet);
  const candidateSheet = candidate.sheets!.find(
    (entry) => entry.properties?.title === worksheet,
  )!;
  if (linked == null) {
    candidateSheet.developerMetadata = [
      ...(candidateSheet.developerMetadata ?? []),
      metadata,
    ];
  }
  if (!isPayoutSnapshotApplied(candidate, worksheet, snapshot)) {
    throw new Error(
      "The selected column does not match the saved vendor and pending roster formulas; no link was created.",
    );
  }
  return linked == null
    ? [{ createDeveloperMetadata: { developerMetadata: metadata } }]
    : [];
};

const validateMigrationLookupSources = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  grids: Map<number, Grid>,
  aliases: Map<string, Set<string>>,
): void => {
  const combined = spreadsheet.sheets?.find(
    (sheet) => sheet.properties?.title === "Combined",
  );
  const grid = grids.get(combined!.properties!.sheetId!)!;
  const tags = new Set(
    [...aliases].flatMap(([tag, oldTags]) => [tag, ...oldTags]),
  );
  for (const [row, cells] of grid.entries()) {
    if (row < 2 || !tags.has(normalizeTag(payoutCellText(cells[0])))) continue;
    for (const cell of cells) {
      const formula = cell.userEnteredValue?.formulaValue;
      if (!formula) continue;
      validateMigrationLookup(spreadsheet, grids, formula, row + 1);
    }
  }
};

const validateMigrationLookup = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  grids: Map<number, Grid>,
  formula: string,
  row: number,
): void => {
  const lookup = parseCombinedLookup(formula, row);
  const source = spreadsheet.sheets?.find(
    (sheet) =>
      sheet.properties?.title?.toLowerCase() ===
      lookup?.worksheet.toLowerCase(),
  );
  const sourceGrid = source && grids.get(source.properties!.sheetId!);
  if (
    !lookup ||
    !sourceGrid ||
    !/name/i.test(payoutCellText(sourceGrid[8]?.[0])) ||
    !/discord/i.test(payoutCellText(sourceGrid[8]?.[2])) ||
    (lookup.kind === "xlookup" &&
      payoutCellText(sourceGrid[8]?.[lookup.lookupRange.startColumn])
        .trim()
        .toLowerCase() !== "discord")
  ) {
    throw new Error(
      "Combined lookup sources cannot be safely migrated; update Google Sheets manually.",
    );
  }
};

const migrateMirrorTags = (
  sheetId: number,
  grid: Grid,
  row: number,
  tag: string,
  oldTags: Set<string>,
): Request[] => {
  const columns = mirroredIdentityColumns(
    grid[8] ?? [],
    2,
    findUnclaimedColumn(grid[4] ?? []),
  );
  const requests: Request[] = [];
  for (const [column, identity] of columns) {
    if (identity !== "discord") continue;
    const cell = grid[row]?.[column] ?? {};
    const formula = cell.userEnteredValue?.formulaValue;
    if (formula && new RegExp(String.raw`^=\$?C${row + 1}$`, "i").test(formula))
      continue;
    const existing = normalizeTag(payoutCellText(cell));
    if (formula || (existing && existing !== tag && !oldTags.has(existing))) {
      throw new Error(
        "A mirrored Discord identity cannot be safely migrated; update Google Sheets manually.",
      );
    }
    const updated = textCell(`@${tag}`);
    grid[row]![column] = updated;
    requests.push(cellUpdate(sheetId, row, column, updated));
  }
  return requests;
};

const findMigrationRow = (
  rows: Map<string, number>,
  tag: string,
  oldTags: Set<string>,
  required: boolean,
  alreadyMigratedTags: Set<string>,
): number | undefined => {
  const candidates = [
    ...new Set(
      [tag, ...oldTags].flatMap((alias) => {
        const row = rows.get(alias);
        return row == null ? [] : [row];
      }),
    ),
  ];
  if (candidates.length > 1 || (required && candidates.length !== 1)) {
    throw new Error(
      "Retained Discord identity is missing or split across rows; update Google Sheets manually.",
    );
  }
  if (
    !required &&
    rows.has(tag) &&
    ![...oldTags].some((oldTag) => rows.has(oldTag)) &&
    !alreadyMigratedTags.has(tag)
  ) {
    throw new Error(
      "A destination Discord tag already has another worksheet identity; update Google Sheets manually.",
    );
  }
  return candidates[0];
};

const migrateSheetTags = (
  sheet: sheets_v4.Schema$Sheet,
  grid: Grid,
  aliases: Map<string, Set<string>>,
  required: boolean,
  alreadyMigratedTags: Set<string>,
): Request[] => {
  const combined = sheet.properties?.title === "Combined";
  const tagColumn = combined ? 0 : 2;
  const rows = identityRows(grid, tagColumn, combined ? 2 : 9);
  const sheetId = sheet.properties!.sheetId!;
  const requests: Request[] = [];
  for (const [tag, oldTags] of aliases) {
    const row = findMigrationRow(
      rows,
      tag,
      oldTags,
      required,
      alreadyMigratedTags,
    );
    if (row == null) continue;
    if (!grid[row]?.[tagColumn]?.userEnteredValue?.stringValue) {
      throw new Error(
        "A retained Discord tag is not a literal identity; update Google Sheets manually.",
      );
    }
    const updated = textCell(`@${tag}`);
    grid[row]![tagColumn] = updated;
    requests.push(cellUpdate(sheetId, row, tagColumn, updated));
    if (!combined)
      requests.push(...migrateMirrorTags(sheetId, grid, row, tag, oldTags));
  }
  return requests;
};

const confirmedMigrationTags = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  grids: Map<number, Grid>,
  worksheet: string,
  aliases: Map<string, Set<string>>,
): Set<string> => {
  const requiredRows = [worksheet, "Combined"].map((title) => {
    const sheet = spreadsheet.sheets!.find(
      (candidate) => candidate.properties?.title === title,
    )!;
    return identityRows(
      grids.get(sheet.properties!.sheetId!)!,
      title === "Combined" ? 0 : 2,
      title === "Combined" ? 2 : 9,
    );
  });
  return new Set(
    [...aliases]
      .filter(([tag, oldTags]) =>
        requiredRows.every(
          (rows) =>
            rows.has(tag) && ![...oldTags].some((oldTag) => rows.has(oldTag)),
        ),
      )
      .map(([tag]) => tag),
  );
};

const migrateRetainedIdentities = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  snapshot: PayoutSheetSnapshot,
  members: PayoutSheetMember[],
): { grids: Map<number, Grid>; requests: Request[] } => {
  const aliases = retainedTagChanges(snapshot, members);
  const grids = new Map<number, Grid>();
  const requests: Request[] = [];
  for (const sheet of spreadsheet.sheets ?? []) {
    const grid = sheetGrid(sheet).map((row) => [...row]);
    const sheetId = sheet.properties?.sheetId;
    if (sheetId == null) continue;
    grids.set(sheetId, grid);
  }
  if (aliases.size) validateMigrationLookupSources(spreadsheet, grids, aliases);
  const alreadyMigratedTags = confirmedMigrationTags(
    spreadsheet,
    grids,
    worksheet,
    aliases,
  );
  for (const sheet of spreadsheet.sheets ?? []) {
    const grid = grids.get(sheet.properties?.sheetId ?? -1);
    if (!grid) continue;
    if (!aliases.size) continue;
    const title = sheet.properties?.title;
    const required = title === worksheet || title === "Combined";
    const guildLayout =
      /discord/i.test(payoutCellText(grid[8]?.[2])) &&
      /name/i.test(payoutCellText(grid[8]?.[0]));
    if (!required && !guildLayout) continue;
    requests.push(
      ...migrateSheetTags(sheet, grid, aliases, required, alreadyMigratedTags),
    );
  }
  return { grids, requests };
};

/**
 * Plans a single atomic Sheets batch without performing network or filesystem operations.
 * New exports reuse empty run columns and replenish one spacer per post; retries and edits do not.
 * Guild headers are in row 9, Combined's Discord header is in A2, and Unclaimed is detected dynamically.
 * @param spreadsheet Current grid, sheet properties, effective colors, and export metadata.
 * @param worksheet Configured guild worksheet in the same spreadsheet as Combined.
 * @param snapshot Persisted export or edit input with resolved unique participant identities.
 * @returns Ordered requests preserving financial inputs, column identities, and summary ranges.
 * @throws When layout, identity, template, or processed-share validation fails before writing.
 */
export const planPayoutSheetExport = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  snapshot: PayoutSheetSnapshot,
): Request[] => {
  const {
    sheet,
    combined,
    sheetId,
    grid: originalGrid,
    boundary,
    existing,
    column,
    insertColumn,
  } = exportLayout(spreadsheet, worksheet, snapshot);
  if (existing != null && snapshot.mode === "create") return [];
  if (snapshot.mode === "vendor" && existing != null) {
    return [cellUpdate(sheetId, 6, column, textCell(snapshot.vendor))];
  }
  const members = snapshotMembers(snapshot);
  const uniqueIds = new Set(snapshot.userIds);
  if (existing != null) {
    validateSnapshotPendingColumn(originalGrid, column, snapshot, members);
  }
  const migration = migrateRetainedIdentities(
    spreadsheet,
    worksheet,
    snapshot,
    members,
  );
  const grid = migration.grids.get(sheetId)!;
  const guildRows = addMembers(sheet, grid, 2, 9, members, { boundary });
  const combinedGrid = migration.grids.get(combined.properties!.sheetId!)!;
  const requiredGuildRow = Math.max(...guildRows.rows.values()) + 1;
  const combinedRows = addMembers(combined, combinedGrid, 0, 2, members, {
    worksheet,
    requiredGuildRow,
  });
  const requests = [
    ...migration.requests,
    ...guildRows.requests,
    ...combinedRows.requests,
  ];
  const rowCount = Math.max(
    grid.length,
    ...Array.from(guildRows.rows.values(), (row) => row + 1),
  );
  if (existing == null) {
    requests.push(
      ...createColumnRequests(
        sheetId,
        column,
        rowCount,
        snapshot,
        insertColumn,
      ),
    );
  }
  requests.push(cellUpdate(sheetId, 6, column, textCell(snapshot.vendor)));
  const participantRows = new Set(
    members.map(
      (member) => guildRows.rows.get(normalizeTag(member.discordTag))!,
    ),
  );
  const lastRow = Math.max(9, ...guildRows.rows.values());
  for (let row = 9; row <= lastRow; row += 1) {
    requests.push(
      cellUpdate(
        sheetId,
        row,
        column,
        participantRows.has(row)
          ? buildPendingShareCell(column, uniqueIds.size)
          : {
              userEnteredFormat: {
                backgroundColor: EMPTY_SHARE_COLOR,
              },
            },
        PAYOUT_VALUE_AND_BACKGROUND_FIELDS,
      ),
    );
  }
  if (existing == null) {
    const insertions = [...(insertColumn ? [column] : []), column + 1];
    const combinedFormulaRequests = combinedLookupAdjustments(
      combined,
      combinedGrid,
      worksheet,
      requiredGuildRow,
      insertions,
      grid,
    );
    requests.push(
      ...emptyColumnRequests(sheetId, column, rowCount),
      ...aggregateAdjustments(
        sheet,
        addedSummaryRows(grid, guildRows.rows, boundary),
        boundary,
        insertColumn ? 2 : 1,
      ),
      ...combinedFormulaRequests,
    );
  } else {
    requests.push(
      ...combinedLookupAdjustments(
        combined,
        combinedGrid,
        worksheet,
        requiredGuildRow,
        [],
        grid,
      ),
    );
  }
  return withNativePayoutSummaries(spreadsheet, requests);
};

/** Exact configured worksheet grid and column resolved from export metadata or its unique note. */
interface FinalizationColumn {
  sheetId: number;
  grid: Grid;
  column: number;
}

/** Resolves and bounds-checks one exact run column without title/date/color guesses. */
const resolveFinalizationColumn = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
): FinalizationColumn => {
  const matchingMetadata = (spreadsheet.sheets ?? []).flatMap((sheet) =>
    (sheet.developerMetadata ?? [])
      .filter(
        (entry) =>
          entry.metadataKey === PAYOUT_EXPORT_METADATA_KEY &&
          entry.metadataValue === identifier,
      )
      .map((entry) => ({ sheet, entry })),
  );
  const firstMarker = matchingMetadata[0];
  const firstColumn = firstMarker?.entry.location?.dimensionRange?.startIndex;
  if (
    firstMarker &&
    matchingMetadata
      .slice(1)
      .some(
        (match) =>
          match.sheet !== firstMarker.sheet ||
          firstColumn == null ||
          !metadataMatchesColumn(
            match.entry,
            firstMarker.sheet.properties?.sheetId,
            firstColumn,
          ),
      )
  ) {
    throw new Error(
      "Duplicate Export ID metadata; update Google Sheets manually.",
    );
  }

  let sheet: sheets_v4.Schema$Sheet;
  let range: sheets_v4.Schema$DimensionRange | undefined;
  if (matchingMetadata.length > 0) {
    sheet = matchingMetadata[0]!.sheet;
    range = matchingMetadata[0]!.entry.location?.dimensionRange;
  } else {
    const noteMatches = (spreadsheet.sheets ?? []).flatMap((candidate) =>
      (sheetGrid(candidate)[4] ?? []).flatMap((cell, column) =>
        cell?.note === identifier ? [{ sheet: candidate, column }] : [],
      ),
    );
    if (noteMatches.length > 1) {
      throw new Error(
        "Duplicate Export ID cell notes exist; update Google Sheets manually.",
      );
    }
    if (noteMatches.length === 0) {
      throw new Error(
        "This export has no linked Google Sheets column; update Google Sheets manually.",
      );
    }
    const noteMatch = noteMatches[0]!;
    if (noteMatch.sheet.properties?.title !== worksheet) {
      throw new Error(
        "The Export ID note is not in the configured payout worksheet; update Google Sheets manually.",
      );
    }
    sheet = noteMatch.sheet;
    range = {
      dimension: "COLUMNS",
      sheetId: sheet.properties?.sheetId,
      startIndex: noteMatch.column,
      endIndex: noteMatch.column + 1,
    };
  }

  const sheetId = sheet.properties?.sheetId;
  const configuredSheets = (spreadsheet.sheets ?? []).filter(
    (candidate) => candidate.properties?.title === worksheet,
  );
  if (
    configuredSheets.length !== 1 ||
    sheet !== configuredSheets[0] ||
    sheetId == null
  ) {
    throw new Error(
      "The Export ID is not in the configured payout worksheet; update Google Sheets manually.",
    );
  }
  if (
    range?.dimension !== "COLUMNS" ||
    range.sheetId !== sheetId ||
    range.startIndex == null ||
    range.endIndex !== range.startIndex + 1
  ) {
    throw new Error("Invalid Export ID column metadata.");
  }

  const grid = sheetGrid(sheet);
  if (
    !/discord/i.test(payoutCellText(grid[8]?.[2])) ||
    !/name/i.test(payoutCellText(grid[8]?.[0]))
  ) {
    throw new Error(
      "Expected Name and Discord roster headers in row 9 (columns A and C).",
    );
  }
  const column = range.startIndex;
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  if (column < 5 || column >= boundary) {
    throw new Error(
      "The linked run column is outside the expected shares area; update Google Sheets manually.",
    );
  }

  return { sheetId, grid, column };
};

/** Resolves the exact managed column's visible row-5 label after identity validation. */
export const getPayoutFinalizationColumnName = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
): string => {
  const { grid, column } = resolveFinalizationColumn(
    spreadsheet,
    worksheet,
    identifier,
  );
  const name = payoutCellText(grid[4]?.[column]).trim();
  if (!name) {
    throw new Error(
      "The identified payout column has no name in row 5; update Google Sheets manually.",
    );
  }
  return name;
};

export const assertPayoutExportPending = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
): void => {
  const { grid, column } = resolveFinalizationColumn(
    spreadsheet,
    worksheet,
    identifier,
  );
  let pending = false;
  for (const row of grid.slice(9)) {
    const cell = row[column];
    if (!cell) continue;
    if (hasPendingColor(cell)) {
      pending = true;
      continue;
    }
    const hasValue = [cell.userEnteredValue, cell.effectiveValue].some(
      (value) =>
        Object.values(value ?? {}).some((item) => item != null && item !== ""),
    );
    const color =
      cell.effectiveFormat?.backgroundColorStyle?.rgbColor ??
      cell.effectiveFormat?.backgroundColor ??
      cell.userEnteredFormat?.backgroundColor;
    if (hasValue || (color && !hasEmptyShareColor(cell))) {
      throw new Error(
        "Only pending exports with purple shares can be removed; this column contains processed or non-purple shares.",
      );
    }
  }
  if (!pending) {
    throw new Error(
      "Only pending exports with purple shares can be removed; no purple participant cells were found.",
    );
  }
};

/** Confirms neither managed identity remains after deleting a run column. */
export const assertPayoutFinalizationColumnRemoved = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
): void => {
  const sheets = spreadsheet.sheets ?? [];
  if (
    sheets.filter((sheet) => sheet.properties?.title === worksheet).length !== 1
  ) {
    throw new Error(
      "The payout worksheet could not be verified after deletion.",
    );
  }
  if (
    sheets.some(
      (sheet) =>
        (sheet.developerMetadata ?? []).some(
          (entry) =>
            entry.metadataKey === PAYOUT_EXPORT_METADATA_KEY &&
            entry.metadataValue === identifier,
        ) ||
        (sheetGrid(sheet)[4] ?? []).some((cell) => cell?.note === identifier),
    )
  ) {
    throw new Error(
      "The run column's Export ID is still present after deletion; remove the exact run column manually.",
    );
  }
};

export const hasPayoutExportMarker = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  identifier: string,
): boolean =>
  (spreadsheet.sheets ?? []).some(
    (sheet) =>
      (sheet.developerMetadata ?? []).some(
        (entry) =>
          entry.metadataKey === PAYOUT_EXPORT_METADATA_KEY &&
          entry.metadataValue === identifier,
      ) ||
      (sheetGrid(sheet)[4] ?? []).some((cell) => cell?.note === identifier),
  );

/** Indicates that a formula-backed payout amount has not produced a numeric result yet. */
export class PayoutFinalizationAmountsNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayoutFinalizationAmountsNotReadyError";
  }
}

/** Reads only a numeric effective value; entered formulas and display text are not evaluated amounts. */
const payoutCellAmount = (
  cell?: sheets_v4.Schema$CellData,
): number | undefined => {
  const value = cell?.effectiveValue?.numberValue;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
};

/**
 * Reads one member's amount from the exact purple column linked to an export.
 * Non-participant or already-finalized columns return null.
 */
export const readPendingPayoutShareAmount = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
  discordTag: string,
): number | null => {
  let resolved: FinalizationColumn;
  try {
    resolved = resolveFinalizationColumn(spreadsheet, worksheet, identifier);
  } catch (error) {
    if (
      error instanceof Error &&
      /no linked Google Sheets column|Export ID note/i.test(error.message)
    ) {
      return null;
    }
    throw error;
  }
  const row = identityRows(resolved.grid, 2, 9).get(normalizeTag(discordTag));
  const cell = row == null ? undefined : resolved.grid[row]?.[resolved.column];
  if (!cell || !hasPendingColor(cell)) return null;
  const amount = payoutCellAmount(cell);
  if (amount == null) {
    throw new PayoutFinalizationAmountsNotReadyError(
      "The linked pending share amount is not an evaluated number.",
    );
  }
  return amount;
};

/** Reads evaluated earned/reimbursement totals from the exact guild run column. */
export const readPayoutFinalizationTotals = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
): PayoutFinalizationTotals => {
  const { grid, column } = resolveFinalizationColumn(
    spreadsheet,
    worksheet,
    identifier,
  );
  const totalEarned = payoutCellAmount(grid[5]?.[column]);
  const reimbursements = payoutCellAmount(grid[7]?.[column]);
  if (totalEarned == null || reimbursements == null) {
    throw new PayoutFinalizationAmountsNotReadyError(
      "The run's Total earned (row 6) and Reimbursements (row 8) must be evaluated numbers.",
    );
  }
  return { totalEarned, reimbursements };
};

const getCombinedShareReadyColumn = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  guildId: string,
): { grid: Grid; column: number } => {
  const combined = (spreadsheet.sheets ?? []).find(
    (sheet) => sheet.properties?.title === "Combined",
  );
  if (!combined) throw new Error("The Combined payout worksheet is missing.");
  const grid = sheetGrid(combined);
  const guildStartColumn = (grid[0] ?? []).findIndex(
    (cell) => payoutCellText(cell).trim() === guildId,
  );
  const column = (grid[1] ?? []).findIndex(
    (cell, index) =>
      index >= guildStartColumn &&
      payoutCellText(cell).trim().toLowerCase() === "share ready",
  );
  if (guildStartColumn < 0 || column < 0) {
    throw new Error(
      "The guild's Combined Share Ready column could not be located.",
    );
  }
  return { grid, column };
};

/** Reads the current evaluated Combined balance before this run is marked Ready. */
export const readPayoutCombinedShareReadyAmounts = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  guildId: string,
  members: readonly PayoutSheetMember[],
): ReadonlyMap<string, number> => {
  if (!members.length) {
    throw new Error("The saved payout participant identities are unavailable.");
  }
  const { grid, column } = getCombinedShareReadyColumn(spreadsheet, guildId);
  const rows = identityRows(grid, 0, 2);
  return new Map(
    members.map((member) => {
      const tag = normalizeTag(member.discordTag);
      const row = rows.get(tag);
      if (row == null) {
        throw new Error(`Could not find the Combined payout row for @${tag}.`);
      }
      const amount = payoutCellAmount(grid[row]?.[column]);
      if (amount == null) {
        throw new PayoutFinalizationAmountsNotReadyError(
          `The Combined Share Ready balance for @${tag} is not an evaluated number yet.`,
        );
      }
      return [member.userId, amount];
    }),
  );
};

/** Checks a cell's effective or entered background against its final status. */
const hasFinalShareColor = (
  cell: sheets_v4.Schema$CellData | undefined,
  expectedColor: typeof READY_SHARE_COLOR,
): boolean => {
  const color =
    cell?.effectiveFormat?.backgroundColorStyle?.rgbColor ??
    cell?.effectiveFormat?.backgroundColor ??
    cell?.userEnteredFormat?.backgroundColorStyle?.rgbColor ??
    cell?.userEnteredFormat?.backgroundColor;
  return Boolean(
    color &&
    ["red", "green", "blue"].every(
      (component) =>
        Math.abs(
          ((color as Record<string, number | undefined>)[component] ?? 0) -
            expectedColor[component as keyof typeof expectedColor],
        ) < 0.01,
    ),
  );
};

/** Metadata key used to reconcile a temporary release column after an uncertain insertion. */
export const PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY =
  "botbito-release-temporary-v1";

/** Metadata key used to confirm a release's temporary-column deletion. */
export const PAYOUT_RELEASE_DELETION_KEY = "botbito-release-deleted-v1";

/**
 * Confirms an exact marked, empty temporary column before attempting its deletion.
 * @param spreadsheet Fresh spreadsheet grid and normalized column metadata.
 * @param worksheet Configured worksheet name.
 * @param marker Unique insertion marker value.
 * @param column Expected zero-based temporary column index.
 * @returns Whether the insertion is confirmed; false means its outcome remains uncertain.
 * @throws When a found marker is ambiguous or the marked column is unsafe to delete.
 */
export const hasPayoutReleaseTemporaryColumn = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  marker: string,
  column: number,
): boolean => {
  const matches = (spreadsheet.sheets ?? []).flatMap((sheet) =>
    (sheet.developerMetadata ?? [])
      .filter(
        (entry) =>
          entry.metadataKey === PAYOUT_RELEASE_TEMPORARY_COLUMN_KEY &&
          entry.metadataValue === marker,
      )
      .map((entry) => ({ sheet, entry })),
  );
  if (!matches.length) return false;
  if (matches.length !== 1)
    throw new Error("Temporary release column marker is ambiguous.");
  const { sheet, entry } = matches[0]!;
  const range = entry.location?.dimensionRange;
  if (
    sheet.properties?.title !== worksheet ||
    range?.sheetId !== sheet.properties?.sheetId ||
    range?.dimension !== "COLUMNS" ||
    range.startIndex !== column ||
    range.endIndex !== column + 1
  ) {
    throw new Error(
      "Temporary release column marker is in an unexpected location.",
    );
  }
  const grid = sheetGrid(sheet);
  const otherMetadata = (sheet.developerMetadata ?? []).some((candidate) => {
    const location = candidate.location?.dimensionRange;
    return (
      candidate !== entry &&
      location?.dimension === "COLUMNS" &&
      location.sheetId === range.sheetId &&
      (location.startIndex ?? 0) <= column &&
      (location.endIndex ?? column + 1) > column
    );
  });
  if (
    findUnclaimedColumn(grid[4] ?? []) !== column + 1 ||
    grid.some((row) => cellHasContent(row[column]))
  ) {
    throw new Error(
      "The marked temporary column is not empty or is no longer before Unclaimed.",
    );
  }
  if (otherMetadata)
    throw new Error("The marked temporary column has unexpected metadata.");
  return true;
};

/**
 * Confirms a marked deletion restored the expected Unclaimed boundary.
 * @param spreadsheet Fresh spreadsheet grid and normalized metadata.
 * @param worksheet Configured worksheet name.
 * @param marker Unique release operation marker value.
 * @param column Expected zero-based Unclaimed column index after deletion.
 * @param sheetId Expected worksheet identifier.
 * @returns Whether the deletion is confirmed; false means its outcome remains uncertain.
 * @throws When the deletion marker or worksheet boundary is inconsistent.
 */
export const hasPayoutReleaseDeletionMarker = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  marker: string,
  column: number,
  sheetId: number,
): boolean => {
  const matches = (spreadsheet.sheets ?? []).flatMap((sheet) =>
    (sheet.developerMetadata ?? [])
      .filter(
        (entry) =>
          entry.metadataKey === PAYOUT_RELEASE_DELETION_KEY &&
          entry.metadataValue === marker,
      )
      .map((entry) => ({ sheet, entry })),
  );
  if (!matches.length) return false;
  if (matches.length !== 1)
    throw new Error("Temporary release deletion marker is ambiguous.");
  const { sheet, entry } = matches[0]!;
  if (
    sheet.properties?.title !== worksheet ||
    sheet.properties?.sheetId !== sheetId ||
    entry.location?.sheetId !== sheetId ||
    entry.location?.dimensionRange ||
    findUnclaimedColumn(sheetGrid(sheet)[4] ?? []) !== column ||
    hasPayoutReleaseTemporaryColumn(spreadsheet, worksheet, marker, column)
  ) {
    throw new Error(
      "Temporary release deletion is not confirmed at the expected worksheet boundary.",
    );
  }
  return true;
};

/**
 * Checks whether a column is marked hidden by the user in any grid block.
 * @param sheet Worksheet containing column metadata.
 * @param column Zero-based column index.
 * @returns Whether the column is hidden by the user.
 */
const isPayoutColumnHidden = (
  sheet: sheets_v4.Schema$Sheet,
  column: number,
): boolean =>
  (sheet.data ?? []).some((block) =>
    Boolean(
      block.columnMetadata?.[column - (block.startColumn ?? 0)]?.hiddenByUser,
    ),
  );

/**
 * Plans header formatting and hiding for titled, visible runs with only green participant cells.
 * @param spreadsheet Current payout worksheet grid and column metadata.
 * @param worksheet Configured guild worksheet name.
 * @returns One plan per completed run, excluding the Unclaimed column.
 */
export const planCompletedPayoutColumns = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
): { title: string; column: string; requests: Request[] }[] => {
  const sheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  const sheetId = sheet?.properties?.sheetId;
  if (!sheet || sheetId == null) throw new Error("Payout worksheet not found.");
  const grid = sheetGrid(sheet);
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  const plans: { title: string; column: string; requests: Request[] }[] = [];
  for (let column = 5; column < boundary; column += 1) {
    const title = payoutCellText(grid[4]?.[column]).trim();
    if (!title || isPayoutColumnHidden(sheet, column)) continue;
    const participants = grid
      .slice(9)
      .map((row) => row[column])
      .filter((cell) => {
        const color =
          cell?.effectiveFormat?.backgroundColorStyle?.rgbColor ??
          cell?.effectiveFormat?.backgroundColor ??
          cell?.userEnteredFormat?.backgroundColorStyle?.rgbColor ??
          cell?.userEnteredFormat?.backgroundColor;
        return (
          cellHasContent(cell) ||
          (color && !hasFinalShareColor(cell, EMPTY_SHARE_COLOR))
        );
      });
    if (
      !participants.length ||
      participants.some((cell) => !hasFinalShareColor(cell, NO_SHARE_COLOR))
    )
      continue;
    const requests = [5, 7].map((row) =>
      cellUpdate(
        sheetId,
        row,
        column,
        {
          userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
        },
        PAYOUT_BACKGROUND_FIELDS,
      ),
    );
    requests.push({
      updateDimensionProperties: {
        range: {
          sheetId,
          dimension: "COLUMNS",
          startIndex: column,
          endIndex: column + 1,
        },
        properties: { hiddenByUser: true },
        fields: "hiddenByUser",
      },
    });
    plans.push({ title, column: payoutColumnLabel(column), requests });
  }
  return plans;
};

/**
 * Confirms completed run headers are effectively green and optionally that the column is hidden.
 * @param spreadsheet Fresh worksheet grid and column metadata.
 * @param worksheet Configured guild worksheet name.
 * @param column Zero-based run column index.
 * @param requireHidden Whether to require the column to be hidden.
 * @throws When the worksheet, header colors, or required hidden state cannot be confirmed.
 */
export const assertCompletedPayoutHeaders = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  column: number,
  requireHidden = false,
): void => {
  const sheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  if (!sheet) throw new Error("Payout worksheet not found.");
  const grid = sheetGrid(sheet);
  if (
    ![5, 7].every((row) =>
      hasFinalShareColor(grid[row]?.[column], NO_SHARE_COLOR),
    )
  ) {
    throw new Error("Completed run headers are not confirmed green.");
  }
  if (requireHidden && !isPayoutColumnHidden(sheet, column)) {
    throw new Error("The completed run column is not confirmed hidden.");
  }
};

/**
 * Collects yellow run columns and their exact evaluated total for one participant.
 * @param cells Participant row cells in absolute column order.
 * @param boundary Zero-based Unclaimed column index, excluded from the scan.
 * @param row Zero-based participant row index used in validation errors.
 * @returns Ready run column indices and their summed evaluated values.
 * @throws When a yellow cell has unsafe formatting or a nonnumeric evaluated value.
 */
const releaseReadyRuns = (
  cells: sheets_v4.Schema$CellData[],
  boundary: number,
  row: number,
) => {
  const columns: number[] = [];
  let total = 0;
  for (let column = 5; column < boundary; column += 1) {
    const cell = cells[column];
    if (!hasFinalShareColor(cell, READY_SHARE_COLOR)) continue;
    const enteredColor =
      cell?.userEnteredFormat?.backgroundColorStyle?.rgbColor ??
      cell?.userEnteredFormat?.backgroundColor;
    if (
      !hasFinalShareColor(
        { userEnteredFormat: { backgroundColor: enteredColor } },
        READY_SHARE_COLOR,
      )
    ) {
      throw new Error(
        "Ready share color is controlled by formatting and cannot be changed safely.",
      );
    }
    const value = payoutCellAmount(cell);
    if (value == null) {
      throw new Error(
        `Ready share ${payoutColumnLabel(column)}${row + 1} has no evaluated numeric amount; clear its yellow formatting if empty or fix its value.`,
      );
    }
    total += value;
    columns.push(column);
  }
  return { columns, total };
};

/**
 * Reads the worksheet's complete claimable amount from yellow runs and Unclaimed.
 * @param spreadsheet Current guild worksheet grid with evaluated share values.
 * @param worksheet Configured guild worksheet name.
 * @param discordTag Member tag used to locate the payout row.
 * @returns Evaluated claimable total, including ready runs not consolidated by a tip.
 * @throws When the member, boundary, values or Unclaimed formatting cannot be verified.
 */
export const readPayoutWorksheetClaimable = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  discordTag: string,
): number => {
  const sheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  if (!sheet) throw new Error("Payout worksheet not found.");
  const grid = sheetGrid(sheet);
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  const row = identityRows(grid, 2, 9).get(normalizeTag(discordTag));
  if (row == null) throw new Error("The selected user has no payout row.");
  const cells = grid[row] ?? [];
  const cell = cells[boundary];
  const hasValue = Object.values(cell?.userEnteredValue ?? {}).some(
    (value) => value != null && value !== "",
  );
  const unclaimed = hasValue ? payoutCellAmount(cell) : 0;
  if (
    unclaimed == null ||
    (unclaimed !== 0 && !hasFinalShareColor(cell, READY_SHARE_COLOR))
  )
    throw new Error("Unclaimed is not a verified claimable number.");
  const total = releaseReadyRuns(cells, boundary, row).total + unclaimed;
  if (!Number.isFinite(total) || Math.abs(total) > Number.MAX_SAFE_INTEGER)
    throw new Error("The claimable balance is not a safe number.");
  return total;
};

/**
 * Reads evaluated Combined balances for a release's guild and member.
 * @param spreadsheet Current payout worksheet and Combined grids.
 * @param guildId Guild whose Combined column group contains the balances.
 * @param discordTag Member's Discord tag, with or without a leading @.
 * @returns Evaluated Share Ready and Distributed balances.
 * @throws When the member, guild columns, or evaluated balances cannot be verified.
 */
export const readPayoutReleaseCombinedBalances = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  guildId: string,
  discordTag: string,
): { ready: number; distributed: number } => {
  const { grid, column } = getCombinedShareReadyColumn(spreadsheet, guildId);
  const start = (grid[0] ?? []).findIndex(
    (cell) => payoutCellText(cell).trim() === guildId,
  );
  const nextGuild = (grid[0] ?? []).findIndex(
    (cell, index) => index > start && payoutCellText(cell).trim() !== "",
  );
  const end = nextGuild < 0 ? (grid[1] ?? []).length : nextGuild;
  const distributedColumn = (grid[1] ?? []).findIndex(
    (cell, index) =>
      index >= start &&
      index < end &&
      payoutCellText(cell).trim().toLowerCase() === "distributed",
  );
  const row = identityRows(grid, 0, 2).get(normalizeTag(discordTag));
  if (row == null || column >= end || distributedColumn < 0)
    throw new Error(
      "The selected user's Combined payout row or guild columns could not be located.",
    );
  const ready = payoutCellAmount(grid[row]?.[column]);
  const distributed = payoutCellAmount(grid[row]?.[distributedColumn]);
  if (ready == null || distributed == null)
    throw new Error("The Combined payout balances are not evaluated numbers.");
  return { ready, distributed };
};

/**
 * Builds an Unclaimed value and background for the expected remainder.
 * @param cell Existing Unclaimed cell, if present.
 * @param unclaimed Evaluated balance before release.
 * @param remaining Expected balance after release.
 * @param consolidatedFormula Optional formula referencing newly consolidated run cells.
 * @returns A white cleared cell or a yellow value/formula cell.
 */
const buildUnclaimedReleaseCell = (
  cell: sheets_v4.Schema$CellData | undefined,
  unclaimed: number,
  remaining: number,
  consolidatedFormula?: string,
): sheets_v4.Schema$CellData => {
  if (remaining === 0) {
    return { userEnteredFormat: { backgroundColor: EMPTY_SHARE_COLOR } };
  }
  const previousFormula = cell?.userEnteredValue?.formulaValue;
  let userEnteredValue: sheets_v4.Schema$ExtendedValue = {
    numberValue: remaining,
  };
  if (consolidatedFormula) {
    userEnteredValue = { formulaValue: consolidatedFormula };
  } else if (previousFormula) {
    const released = unclaimed - remaining;
    const operand = released < 0 ? "(" + released + ")" : String(released);
    userEnteredValue = {
      formulaValue: `=(${previousFormula.slice(1)})-${operand}`,
    };
  }
  return {
    userEnteredValue,
    userEnteredFormat: { backgroundColor: READY_SHARE_COLOR },
  };
};

/**
 * Plans an Unclaimed update only when its value or zero-balance formatting must change.
 * @param sheetId Worksheet identifier.
 * @param row Zero-based participant row index.
 * @param column Zero-based Unclaimed column index.
 * @param cell Existing Unclaimed cell, if present.
 * @param balances Previous and expected balances, content state, and optional consolidation formula.
 * @returns A cell update request, or undefined when no update is needed.
 * @throws When effective formatting cannot be changed safely.
 */
const planUnclaimedRelease = (
  sheetId: number,
  row: number,
  column: number,
  cell: sheets_v4.Schema$CellData | undefined,
  balances: {
    unclaimed: number;
    remaining: number;
    hasUnclaimed: boolean;
    consolidatedFormula?: string;
  },
): Request | undefined => {
  const { unclaimed, remaining, hasUnclaimed, consolidatedFormula } = balances;
  if (
    remaining === unclaimed &&
    !consolidatedFormula &&
    !(
      remaining === 0 &&
      (hasUnclaimed ||
        hasFinalShareColor(cell, READY_SHARE_COLOR) ||
        hasFinalShareColor(cell, NO_SHARE_COLOR))
    )
  )
    return undefined;
  const actualColor =
    cell?.effectiveFormat?.backgroundColorStyle?.rgbColor ??
    cell?.effectiveFormat?.backgroundColor;
  const enteredColor =
    cell?.userEnteredFormat?.backgroundColorStyle?.rgbColor ??
    cell?.userEnteredFormat?.backgroundColor;
  if (
    actualColor &&
    !(enteredColor == null && hasFinalShareColor(cell, EMPTY_SHARE_COLOR)) &&
    !hasFinalShareColor(
      { userEnteredFormat: { backgroundColor: enteredColor } },
      actualColor as typeof READY_SHARE_COLOR,
    )
  ) {
    throw new Error(
      "Unclaimed color is controlled by formatting and cannot be changed safely.",
    );
  }
  return cellUpdate(
    sheetId,
    row,
    column,
    buildUnclaimedReleaseCell(cell, unclaimed, remaining, consolidatedFormula),
    PAYOUT_VALUE_AND_BACKGROUND_FIELDS,
  );
};

/**
 * Selects ready runs and the Unclaimed remainder for a requested release.
 * @param cells Participant row cells in absolute column order.
 * @param boundary Zero-based Unclaimed column index.
 * @param row Zero-based participant row index used in validation errors.
 * @param unclaimed Evaluated Unclaimed balance before release.
 * @param amount Whole zeny to release, or all ready and Unclaimed shares.
 * @param includeReadyWhenNeeded Whether an insufficient Unclaimed balance can be combined with ready runs.
 * @returns Run columns to recolor, their total, and the expected Unclaimed remainder.
 * @throws When the amount, balance, or selected run cells are invalid.
 */
const selectReleaseAmounts = (
  cells: sheets_v4.Schema$CellData[],
  boundary: number,
  row: number,
  unclaimed: number,
  amount: number | "all",
  includeReadyWhenNeeded: boolean,
): { readyColumns: number[]; readyTotal: number; remaining: number } => {
  if (amount === "all") {
    const runs = releaseReadyRuns(cells, boundary, row);
    return { readyColumns: runs.columns, readyTotal: runs.total, remaining: 0 };
  }
  if (!Number.isSafeInteger(amount) || amount === 0) {
    throw new Error("Amount must be a nonzero whole zeny amount.");
  }
  if (unclaimed !== 0) {
    if (
      Math.sign(amount) === Math.sign(unclaimed) &&
      Math.abs(amount) <= Math.abs(unclaimed)
    ) {
      return { readyColumns: [], readyTotal: 0, remaining: unclaimed - amount };
    }
    if (!includeReadyWhenNeeded) {
      throw new Error(
        `Unclaimed is insufficient to cover the requested amount. Current Unclaimed balance: ${formatZeny(unclaimed)}.`,
      );
    }
  }
  const runs = releaseReadyRuns(cells, boundary, row);
  const available = runs.total + unclaimed;
  if (
    Math.sign(amount) !== Math.sign(available) ||
    Math.abs(amount) > Math.abs(available)
  ) {
    throw new Error(
      "Ready run shares are insufficient to cover the requested amount.",
    );
  }
  return {
    readyColumns: runs.columns,
    readyTotal: runs.total,
    remaining: available - amount,
  };
};

const buildConsolidatedReleaseFormula = (
  cell: sheets_v4.Schema$CellData | undefined,
  unclaimed: number,
  readyColumns: number[],
  row: number,
  amount: number | "all",
  remaining: number,
): string | undefined => {
  if (amount === "all" || readyColumns.length === 0 || remaining === 0)
    return undefined;
  const previousFormula = cell?.userEnteredValue?.formulaValue;
  const references = [
    ...(unclaimed === 0
      ? []
      : [previousFormula ? `(${previousFormula.slice(1)})` : String(unclaimed)]),
    ...readyColumns.map(
      (column) => payoutColumnLabel(column) + String(row + 1),
    ),
  ].join("+");
  const operand = amount < 0 ? "(" + amount + ")" : String(amount);
  return `=(${references})-${operand}`;
};

/**
 * Validates and plans a member's ready-share release without writing to Sheets.
 * @param spreadsheet Current payout worksheet grid.
 * @param worksheet Configured guild worksheet name.
 * @param discordTag Member's Discord tag, with or without a leading @.
 * @param amount Whole zeny to release, or all ready run and Unclaimed shares.
 * @param includeReadyWhenNeeded Whether insufficient Unclaimed can be combined with ready runs.
 * @returns Cell updates, separate recalculation column requests, and exact release balances.
 * @throws When identities, colors, evaluated balances, or the requested amount are unsafe.
 */
const planPayoutShareReleaseInternal = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  discordTag: string,
  amount: number | "all",
  includeReadyWhenNeeded: boolean,
): {
  updates: Request[];
  insert: Request;
  remove: Request;
  released: number;
  remainingUnclaimed: number;
} => {
  const sheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  const sheetId = sheet?.properties?.sheetId;
  if (!sheet || sheetId == null) throw new Error("Payout worksheet not found.");
  const grid = sheetGrid(sheet);
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  const row = identityRows(grid, 2, 9).get(normalizeTag(discordTag));
  if (row == null) throw new Error("The selected user has no payout row.");
  const cells = grid[row] ?? [];
  const unclaimedCell = cells[boundary];
  const unclaimedValue = unclaimedCell?.userEnteredValue;
  const hasUnclaimed = Boolean(
    unclaimedValue &&
    Object.values(unclaimedValue).some(
      (value) => value != null && value !== "",
    ),
  );
  const unclaimed = hasUnclaimed ? payoutCellAmount(unclaimedCell) : 0;
  if (unclaimed == null)
    throw new Error("Unclaimed is not an evaluated number.");
  if (
    unclaimed !== 0 &&
    !hasFinalShareColor(unclaimedCell, READY_SHARE_COLOR)
  ) {
    throw new Error(
      "A nonzero Unclaimed balance must be yellow; update it manually.",
    );
  }
  const { readyColumns, readyTotal, remaining } = selectReleaseAmounts(
    cells,
    boundary,
    row,
    unclaimed,
    amount,
    includeReadyWhenNeeded,
  );
  const updates = readyColumns.map((column) =>
    cellUpdate(
      sheetId,
      row,
      column,
      {
        userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
      },
      PAYOUT_BACKGROUND_FIELDS,
    ),
  );
  const consolidatedFormula = buildConsolidatedReleaseFormula(
    unclaimedCell, unclaimed, readyColumns, row, amount, remaining,
  );
  const unclaimedUpdate = planUnclaimedRelease(
    sheetId,
    row,
    boundary,
    unclaimedCell,
    { unclaimed, remaining, hasUnclaimed, consolidatedFormula },
  );
  if (unclaimedUpdate) updates.push(unclaimedUpdate);
  const range = {
    sheetId,
    dimension: "COLUMNS" as const,
    startIndex: boundary,
    endIndex: boundary + 1,
  };
  return {
    updates,
    insert: { insertDimension: { range, inheritFromBefore: true } },
    remove: { deleteDimension: { range } },
    released: amount === "all" ? readyTotal + unclaimed : amount,
    remainingUnclaimed: remaining,
  };
};

/**
 * Plans a release using nonzero Unclaimed first, or ready runs when Unclaimed is zero.
 * @param spreadsheet Current payout worksheet grid.
 * @param worksheet Configured guild worksheet name.
 * @param discordTag Member's Discord tag.
 * @param amount Whole zeny to release, or all ready and Unclaimed shares.
 * @returns Cell updates, recalculation requests, and release balances.
 * @throws When the release cannot be safely planned.
 */
export const planPayoutShareRelease = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  discordTag: string,
  amount: number | "all",
): ReturnType<typeof planPayoutShareReleaseInternal> =>
  planPayoutShareReleaseInternal(
    spreadsheet, worksheet, discordTag, amount, false,
  );

const planTipRecipientRows = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  sheet: sheets_v4.Schema$Sheet,
  grid: Grid,
  worksheet: string,
  boundary: number,
  toTag: string,
  recipient?: PayoutSheetMember,
): { row: number; requests: Request[] } => {
  let row = identityRows(grid, 2, 9).get(normalizeTag(toTag));
  const requests: Request[] = [];
  if (recipient) {
    if (normalizeTag(recipient.discordTag) !== normalizeTag(toTag))
      throw new Error("Recipient identity does not match the payout tag.");
    const combined = spreadsheet.sheets?.find(
      (candidate) => candidate.properties?.title === "Combined",
    );
    if (combined?.properties?.sheetId == null)
      throw new Error("Combined worksheet not found.");
    const guildRows = addMembers(sheet, grid, 2, 9, [recipient], { boundary });
    row = guildRows.rows.get(normalizeTag(toTag));
    const combinedGrid = sheetGrid(combined);
    const existingGuildRow =
      Math.max(9, ...identityRows(grid, 2, 9).values()) + 1;
    const requiredGuildRow = Math.max(...guildRows.rows.values()) + 1;
    const lookupUpdates =
      requiredGuildRow > existingGuildRow
        ? combinedLookupAdjustments(
            combined,
            combinedGrid,
            worksheet,
            existingGuildRow,
            [],
            grid,
            requiredGuildRow,
          )
        : [];
    for (const request of lookupUpdates) {
      const update = request.updateCells!;
      combinedGrid[update.start!.rowIndex!]![update.start!.columnIndex!] =
        update.rows![0]!.values![0]!;
    }
    const combinedRows = addMembers(combined, combinedGrid, 0, 2, [recipient], {
      worksheet,
      requiredGuildRow,
    });
    requests.push(
      ...guildRows.requests,
      ...lookupUpdates,
      ...combinedRows.requests,
    );
  }
  if (row == null) throw new Error("The recipient has no payout row.");
  return { row, requests };
};

/**
 * Plans sender deduction and recipient consolidation without changing the spreadsheet.
 * @param spreadsheet Current guild worksheet grid with evaluated share amounts and colors.
 * @param worksheet Configured guild worksheet name containing payout identities.
 * @param fromTag Sender's Discord tag, matched case-insensitively with or without a leading @.
 * @param toTag Recipient's Discord tag, matched using the same identity rules.
 * @param amount Positive whole zeny to transfer from the sender's available shares.
 * @param recipient Optional resolved identity; when supplied, missing guild and Combined rows are planned before the credit.
 * @returns Row updates, sender release plan, recipient updates and expected Unclaimed balance.
 * @throws For self-tips, invalid amounts, a missing sender row, missing recipient identity, insufficient sender shares,
 * unsafe formatting, unevaluated amounts or an unsafe recipient balance.
 * Pending runs remain untouched; only ready recipient runs are consolidated into Unclaimed.
 */
export const planPayoutTip = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  fromTag: string,
  toTag: string,
  amount: number,
  recipient?: PayoutSheetMember,
): {
  sender: ReturnType<typeof planPayoutShareRelease>;
  rowUpdates: Request[];
  recipientUpdates: Request[];
  recipientUnclaimed: number;
} => {
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new Error("Tip amount must be a positive whole zeny amount.");
  if (normalizeTag(fromTag) === normalizeTag(toTag))
    throw new Error("You cannot tip yourself.");
  const senderSheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  if (
    senderSheet &&
    !identityRows(sheetGrid(senderSheet), 2, 9).has(normalizeTag(fromTag))
  )
    throw new Error("I cannot find your details in the payout sheet.");
  const claimable = readPayoutWorksheetClaimable(
    spreadsheet,
    worksheet,
    fromTag,
  );
  if (amount > claimable)
    throw new Error(
      `Insufficient claimable shares: your requested tip exceeds your balance of ${formatZeny(claimable)}.`,
    );
  const sender = planPayoutShareReleaseInternal(
    spreadsheet,
    worksheet,
    fromTag,
    amount,
    true,
  );
  const sheet = spreadsheet.sheets!.find(
    (candidate) => candidate.properties?.title === worksheet,
  )!;
  const grid = sheetGrid(sheet);
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  const { row, requests: rowUpdates } = planTipRecipientRows(
    spreadsheet,
    sheet,
    grid,
    worksheet,
    boundary,
    toTag,
    recipient,
  );
  const cells = grid[row] ?? [];
  const cell = cells[boundary];
  const hasUnclaimed = Object.values(cell?.userEnteredValue ?? {}).some(
    (value) => value != null && value !== "",
  );
  const unclaimed = hasUnclaimed ? payoutCellAmount(cell) : 0;
  if (unclaimed == null)
    throw new Error("Recipient Unclaimed is not an evaluated number.");
  if (unclaimed !== 0 && !hasFinalShareColor(cell, READY_SHARE_COLOR))
    throw new Error("Recipient Unclaimed must be yellow.");
  const runs = releaseReadyRuns(cells, boundary, row);
  const remaining = unclaimed + runs.total + amount;
  if (
    !Number.isFinite(remaining) ||
    Math.abs(remaining) > Number.MAX_SAFE_INTEGER
  )
    throw new Error("Recipient balance is too large.");
  const recipientUpdates = runs.columns.map((column) =>
    cellUpdate(
      sheet.properties!.sheetId!,
      row,
      column,
      {
        userEnteredFormat: { backgroundColor: NO_SHARE_COLOR },
      },
      PAYOUT_BACKGROUND_FIELDS,
    ),
  );
  const previousFormula = cell?.userEnteredValue?.formulaValue;
  const terms = [
    previousFormula ? `(${previousFormula.slice(1)})` : String(unclaimed),
    ...runs.columns.map(
      (column) => payoutColumnLabel(column) + String(row + 1),
    ),
    String(amount),
  ];
  const update = planUnclaimedRelease(
    sheet.properties!.sheetId!,
    row,
    boundary,
    cell,
    {
      unclaimed,
      remaining,
      hasUnclaimed,
      consolidatedFormula: `=${terms.join("+")}`,
    },
  );
  if (update) recipientUpdates.push(update);
  return {
    sender,
    rowUpdates,
    recipientUpdates,
    recipientUnclaimed: remaining,
  };
};

/**
 * Confirms both recipient identities and the Combined lookup after creating payout rows.
 * @param spreadsheet Fresh spreadsheet snapshot after the tip batch.
 * @param worksheet Configured guild payout worksheet.
 * @param recipient Identity whose new rows must be verified.
 * @throws When a worksheet, recipient row, or valid Combined lookup is missing.
 */
export const assertPayoutTipRecipientRows = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  recipient: PayoutSheetMember,
): void => {
  const sheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  const combined = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === "Combined",
  );
  if (!sheet || !combined)
    throw new Error("Payout worksheets not found after tip.");
  const guildRow = identityRows(sheetGrid(sheet), 2, 9).get(
    normalizeTag(recipient.discordTag),
  );
  const combinedGrid = sheetGrid(combined);
  const combinedRows = identityRows(combinedGrid, 0, 2);
  if (guildRow == null || !combinedRows.has(normalizeTag(recipient.discordTag)))
    throw new Error("The recipient's payout rows could not be confirmed.");
  validateExistingCombinedMembers(
    combinedGrid,
    combinedRows,
    [recipient],
    worksheet,
    guildRow + 1,
  );
};

/**
 * Verifies the saved Unclaimed value or formula and its expected evaluated remainder.
 * @param actual Freshly read Unclaimed cell.
 * @param expected Planned cell update.
 * @param remainingUnclaimed Expected evaluated remainder.
 * @throws When the value or formula mismatches, or a formula has not recalculated.
 */
const assertReleasedUnclaimed = (
  actual: sheets_v4.Schema$CellData | undefined,
  expected: sheets_v4.Schema$CellData,
  remainingUnclaimed: number,
): void => {
  const expectedFormula = expected.userEnteredValue?.formulaValue;
  if (expectedFormula) {
    if (actual?.userEnteredValue?.formulaValue !== expectedFormula) {
      throw new Error("The Unclaimed formula could not be confirmed.");
    }
    const actualValue = payoutCellAmount(actual);
    if (
      actualValue == null ||
      Math.abs(actualValue - remainingUnclaimed) > 0.000001
    ) {
      throw new PayoutFinalizationAmountsNotReadyError(
        "The Unclaimed formula has not recalculated to the expected balance.",
      );
    }
    return;
  }
  const expectedValue = expected.userEnteredValue?.numberValue;
  if (
    expectedValue == null
      ? Boolean(
          actual?.userEnteredValue &&
          Object.keys(actual.userEnteredValue).length,
        )
      : payoutCellAmount(actual) !== expectedValue
  ) {
    throw new Error("The Unclaimed balance could not be confirmed.");
  }
};

/**
 * Confirms released cells match the planned colors and Unclaimed value or formula.
 * @param spreadsheet Fresh spreadsheet read after the release writes.
 * @param worksheet Configured guild worksheet name.
 * @param updates Cell updates generated by the release planner.
 * @param remainingUnclaimed Expected evaluated Unclaimed balance after the release.
 * @throws PayoutFinalizationAmountsNotReadyError when an updated formula has not recalculated;
 * throws an error for missing worksheets or other mismatched cell values and colors.
 */
export const assertPayoutReleaseChanges = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  updates: Request[],
  remainingUnclaimed: number,
): void => {
  const sheet = spreadsheet.sheets?.find(
    (candidate) => candidate.properties?.title === worksheet,
  );
  if (!sheet) throw new Error("Payout worksheet not found after release.");
  const grid = sheetGrid(sheet);
  for (const request of updates) {
    const update = request.updateCells!;
    const actual = grid[update.start!.rowIndex!]?.[update.start!.columnIndex!];
    const expected = update.rows![0]!.values![0]!;
    const color = expected.userEnteredFormat!.backgroundColor!;
    if (!hasFinalShareColor(actual, color as typeof READY_SHARE_COLOR)) {
      throw new Error("A released cell has not acquired its expected color.");
    }
    if (update.fields?.includes("userEnteredValue")) {
      assertReleasedUnclaimed(actual, expected, remainingUnclaimed);
    }
  }
};

const assertNoShareParticipantCellsEmpty = (
  grid: Grid,
  column: number,
): void => {
  for (let row = 9; row < grid.length; row += 1) {
    const cell = grid[row]?.[column];
    const values = [cell?.userEnteredValue, cell?.effectiveValue];
    if (
      values.some((value) =>
        Object.values(value ?? {}).some(
          (entry) => entry != null && entry !== "",
        ),
      )
    ) {
      throw new Error(
        `Clear participant cell ${payoutColumnLabel(column)}${row + 1} manually before selecting Done (no share); all participant amounts and formulas from row 10 onwards must be removed, including zero-valued formulas.`,
      );
    }
  }
};

/** Confirms old purple cells are gone and participants have their final status color. */
export const assertPayoutFinalizationShareColors = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
  members: readonly PayoutSheetMember[],
  status: "ready" | "done-no-share" = "ready",
): void => {
  const { grid, column } = resolveFinalizationColumn(
    spreadsheet,
    worksheet,
    identifier,
  );
  if (status === "done-no-share") {
    assertNoShareParticipantCellsEmpty(grid, column);
  }
  if (grid.some((row, index) => index >= 5 && hasPendingColor(row[column]))) {
    throw new Error(
      "Some cells in the run column are still purple; update Google Sheets manually.",
    );
  }
  if (!members.length) {
    throw new Error("The saved payout participant identities are unavailable.");
  }
  const participantRows = identityRows(grid, 2, 9);
  for (const member of members) {
    const row = participantRows.get(normalizeTag(member.discordTag));
    const colorName = status === "ready" ? "yellow" : "green";
    const expectedColor =
      status === "ready" ? READY_SHARE_COLOR : NO_SHARE_COLOR;
    if (
      row == null ||
      !hasFinalShareColor(grid[row]?.[column], expectedColor)
    ) {
      throw new Error(
        `The run share for @${normalizeTag(member.discordTag)} is not confirmed ${colorName}; update Google Sheets manually.`,
      );
    }
  }
};

/** Reads recalculated per-run and guild Share Ready amounts for saved participants.
 * @param spreadsheet Fresh spreadsheet read after the finalization write batch.
 * @param worksheet Configured guild worksheet containing the run column.
 * @param identifier Saved Export ID from the starter post and history.
 * @param guildId Guild identifier used to select its Combined Share Ready column.
 * @param members Exported participants with their saved Discord identities.
 * @param previousTotals Evaluated Combined balances before this run was marked Ready.
 * @returns Exact run amount and current total unclaimed amount for each participant.
 * @throws When identities or evaluated amounts are missing or ambiguous.
 */
export const readPayoutFinalizationShareAmounts = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
  guildId: string,
  members: readonly PayoutSheetMember[],
  previousTotals?: ReadonlyMap<string, number>,
): PayoutFinalizationShareAmount[] => {
  assertPayoutFinalizationShareColors(
    spreadsheet,
    worksheet,
    identifier,
    members,
  );
  const { grid, column } = resolveFinalizationColumn(
    spreadsheet,
    worksheet,
    identifier,
  );
  if (!members.length) {
    throw new Error("The saved payout participant identities are unavailable.");
  }
  const { grid: combinedGrid, column: totalUnclaimedColumn } =
    getCombinedShareReadyColumn(spreadsheet, guildId);
  const participantRows = identityRows(grid, 2, 9);
  const combinedRows = identityRows(combinedGrid, 0, 2);
  return members.map((member) => {
    const tag = normalizeTag(member.discordTag);
    const runRow = participantRows.get(tag);
    const combinedRow = combinedRows.get(tag);
    if (runRow == null || combinedRow == null) {
      throw new Error(
        `Could not find payout rows for @${tag} after recalculation.`,
      );
    }
    const thisRun = payoutCellAmount(grid[runRow]?.[column]);
    const totalUnclaimed = payoutCellAmount(
      combinedGrid[combinedRow]?.[totalUnclaimedColumn],
    );
    if (thisRun == null || totalUnclaimed == null) {
      throw new PayoutFinalizationAmountsNotReadyError(
        `Could not read evaluated numeric payout amounts for @${tag}.`,
      );
    }
    const previousTotal = previousTotals?.get(member.userId);
    if (previousTotal != null && totalUnclaimed < previousTotal + thisRun - 1) {
      throw new PayoutFinalizationAmountsNotReadyError(
        `The Combined Share Ready balance for @${tag} has not yet included this run.`,
      );
    }
    return { userId: member.userId, thisRun, totalUnclaimed };
  });
};

/** Plans exact-column status updates and forces formula recalculation with a temporary column.
 * @param spreadsheet Current spreadsheet grids and developer metadata.
 * @param worksheet Configured guild worksheet that must own the Export ID.
 * @param identifier Saved Export ID from the payout starter post and history.
 * @param status Terminal share status to apply.
 * @returns Atomic native updates, legacy recalculation requests, or the exact run deletion.
 * @throws When the Export ID or worksheet layout is ambiguous or unsafe.
 */
export const planPayoutSheetFinalization = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
  identifier: string,
  status: "ready" | "done-no-share" | "cancelled",
): Request[] => {
  const { sheetId, grid, column } = resolveFinalizationColumn(
    spreadsheet,
    worksheet,
    identifier,
  );
  if (status === "cancelled") {
    return withNativePayoutSummaries(spreadsheet, [
      {
        deleteDimension: {
          range: {
            sheetId,
            dimension: "COLUMNS",
            startIndex: column,
            endIndex: column + 1,
          },
        },
      },
    ]);
  }
  if (status === "done-no-share") {
    assertNoShareParticipantCellsEmpty(grid, column);
  }

  const requests: Request[] = [];
  for (let row = 5; row < grid.length; row += 1) {
    const cell = grid[row]?.[column];
    if (!cell || !hasPendingColor(cell)) continue;
    const effectiveColor =
      cell.effectiveFormat?.backgroundColorStyle?.rgbColor ??
      cell.effectiveFormat?.backgroundColor;
    const enteredColor =
      cell.userEnteredFormat?.backgroundColorStyle?.rgbColor ??
      cell.userEnteredFormat?.backgroundColor;
    if (
      effectiveColor &&
      !["red", "green", "blue"].every(
        (component) =>
          Math.abs(
            ((effectiveColor as Record<string, number | undefined>)[
              component
            ] ?? 0) -
              ((
                enteredColor as Record<string, number | undefined> | undefined
              )?.[component] ?? 0),
          ) < 0.01,
      )
    ) {
      throw new Error(
        "Effective share formatting cannot be safely changed; update Google Sheets manually.",
      );
    }
    requests.push(
      cellUpdate(
        sheetId,
        row,
        column,
        {
          userEnteredFormat: {
            backgroundColor:
              status === "ready" ? READY_SHARE_COLOR : NO_SHARE_COLOR,
          },
        },
        PAYOUT_BACKGROUND_FIELDS,
      ),
    );
  }

  if (hasNativePayoutSummaries(spreadsheet, worksheet)) {
    return withNativePayoutSummaries(spreadsheet, requests);
  }
  const recalcColumn = column + 1;
  const temporaryColumnRange = {
    sheetId,
    dimension: "COLUMNS" as const,
    startIndex: recalcColumn,
    endIndex: recalcColumn + 1,
  };
  requests.push(
    {
      insertDimension: {
        range: temporaryColumnRange,
        inheritFromBefore: true,
      },
    },
    { deleteDimension: { range: temporaryColumnRange } },
  );
  return requests;
};
