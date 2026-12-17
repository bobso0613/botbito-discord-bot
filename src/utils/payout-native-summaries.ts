import type { sheets_v4 } from "googleapis";
import {
  findUnclaimedColumn,
  payoutCellText,
  payoutColumnLabel,
  sheetGrid,
} from "./payout-sheet.js";
import type { PayoutSheetGrid } from "../types/payout-sheet-export.js";

export const NATIVE_PAYOUT_METADATA_KEY = "botbito-native-summaries-v1";
export const NATIVE_PAYOUT_SOURCE_METADATA_KEY = "botbito-native-summary-source-v1";
export const NATIVE_PAYOUT_READ_INTERVAL_MS = 250;

interface SummaryConfig {
  startColumn: number;
  endOffset: number;
}

const colors = ["#8e7cc3", "#ffd966", "#00ff00"];
const headers = ["pending", "share ready", "distributed"];

const configFor = (sheet: sheets_v4.Schema$Sheet): SummaryConfig | undefined => {
  const entries = (sheet.developerMetadata ?? []).filter(
    (entry) => entry.metadataKey === NATIVE_PAYOUT_METADATA_KEY,
  );
  if (!entries.length) return undefined;
  if (entries.length !== 1 || entries[0]!.location?.sheetId !== sheet.properties?.sheetId)
    throw new Error("Native payout summary metadata must uniquely belong to its worksheet.");
  const config: unknown = JSON.parse(entries[0]!.metadataValue ?? "");
  if (
    !config || typeof config !== "object" ||
    !("startColumn" in config) || !("endOffset" in config) ||
    !Number.isInteger(config.startColumn) || !Number.isInteger(config.endOffset) ||
    typeof config.startColumn !== "number" || config.startColumn < 4 ||
    config.startColumn > 5 || typeof config.endOffset !== "number" ||
    config.endOffset < -1 || config.endOffset > 1
  ) throw new Error("Unsupported native payout summary configuration.");
  const anchors = (sheet.developerMetadata ?? []).filter(
    (entry) => entry.metadataKey === NATIVE_PAYOUT_SOURCE_METADATA_KEY,
  );
  const anchor = anchors[0]?.location?.dimensionRange;
  if (
    anchors.length !== 1 || anchors[0]!.metadataValue !== "start" || !anchor ||
    anchor.sheetId !== sheet.properties?.sheetId ||
    anchor.dimension !== "COLUMNS" ||
    anchor.startIndex !== config.startColumn ||
    anchor.endIndex !== config.startColumn + 1
  ) {
    throw new Error("Native payout source anchor moved or is missing; re-audit the worksheet before proceeding.");
  }
  return { startColumn: config.startColumn, endOffset: config.endOffset };
};

/** Whether this tab has explicitly opted into the migrated native formula contract. */
export const hasNativePayoutSummaries = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet: string,
): boolean => {
  const sheet = spreadsheet.sheets?.find((entry) => entry.properties?.title === worksheet);
  return Boolean(sheet && configFor(sheet));
};

const colorHex = (cell: sheets_v4.Schema$CellData): string | undefined => {
  const style = cell.effectiveFormat?.backgroundColorStyle;
  const rgb = style?.rgbColor ?? cell.effectiveFormat?.backgroundColor ??
    cell.userEnteredFormat?.backgroundColorStyle?.rgbColor ??
    cell.userEnteredFormat?.backgroundColor;
  if (style?.themeColor || cell.userEnteredFormat?.backgroundColorStyle?.themeColor)
    throw new Error("Theme fills are unsupported in native payout source cells.");
  if (!rgb) return undefined;
  return "#" + [rgb.red, rgb.green, rgb.blue]
    .map((value) => Math.round((value ?? 0) * 255).toString(16).padStart(2, "0")).join("");
};

const layout = (grid: PayoutSheetGrid, config: SummaryConfig) => {
  if (payoutCellText(grid[8]?.[2]).trim().toLowerCase() !== "discord")
    throw new Error("Native payout summaries require the Discord header in C9.");
  const boundary = findUnclaimedColumn(grid[4] ?? []);
  const end = boundary + config.endOffset;
  const columns = headers.map((header) => {
    const matches = (grid[8] ?? []).flatMap((cell, index) =>
      payoutCellText(cell).trim().toLowerCase() === header ? [index] : []);
    if (matches.length !== 1 || matches[0]! <= end)
      throw new Error(`Native payout summary header '${header}' is missing or overlaps its source.`);
    return matches[0]!;
  });
  if (end < config.startColumn || config.startColumn > boundary)
    throw new Error("Invalid native payout source bounds.");
  return { boundary, end, columns };
};

/** Canonical native SUM with contiguous references compressed; no matches are a genuine zero. */
export const nativePayoutFormula = (
  columns: readonly number[],
  row: number,
  deduction?: number,
): string => {
  const ranges: string[] = [];
  for (let index = 0; index < columns.length; index += 1) {
    const start = columns[index]!;
    let end = start;
    while (columns[index + 1] === end + 1) end = columns[++index]!;
    ranges.push(
      `${payoutColumnLabel(start)}${row + 1}` +
      (end === start ? "" : `:${payoutColumnLabel(end)}${row + 1}`),
    );
  }
  const formula = (ranges.length ? `=SUM(${ranges.join(",")})` : "=0") +
    (deduction == null ? "" : `-${payoutColumnLabel(deduction)}${row + 1}`);
  if (formula.length > 50_000) throw new Error("Native payout formula exceeds the Sheets cell limit.");
  return formula;
};

const isConditionallyFormatted = (
  sheet: sheets_v4.Schema$Sheet,
  row: number,
  column: number,
  rowCount: number,
  end: number,
): boolean =>
  (sheet.conditionalFormats ?? []).some((rule) =>
    (rule.ranges ?? []).some((range) =>
      range.sheetId === sheet.properties?.sheetId &&
      row >= (range.startRowIndex ?? 0) && row < (range.endRowIndex ?? rowCount) &&
      column >= (range.startColumnIndex ?? 0) && column < (range.endColumnIndex ?? end + 1),
    ),
  );

const validateSourceCell = (
  sheet: sheets_v4.Schema$Sheet,
  cell: sheets_v4.Schema$CellData,
  row: number,
  column: number,
  rowCount: number,
  end: number,
): number => {
  const hex = colorHex(cell);
  const status = colors.indexOf(hex ?? "");
  const address = `${payoutColumnLabel(column)}${row + 1}`;
  if (isConditionallyFormatted(sheet, row, column, rowCount, end))
    throw new Error(`Conditional formatting is unsupported at ${address}.`);
  const entered = colorHex({ userEnteredFormat: cell.userEnteredFormat });
  if (hex !== entered && (status >= 0 || colors.includes(entered ?? "")))
    throw new Error(`Conditional fills are unsupported at ${address}.`);
  if (status < 0) return status;
  const value = cell.effectiveValue ?? cell.userEnteredValue;
  if (value && Object.keys(value).length && value.stringValue !== "" &&
      (value.numberValue == null || !Number.isFinite(value.numberValue))) {
    throw new Error(`Native payout source ${address} is not an evaluated number.`);
  }
  return status;
};

const rowMemberships = (
  sheet: sheets_v4.Schema$Sheet,
  cells: sheets_v4.Schema$CellData[],
  row: number,
  rowCount: number,
  start: number,
  end: number,
  verify: boolean,
): number[][] => {
  const memberships: number[][] = [[], [], []];
  for (let column = start; column <= end; column += 1) {
    const cell = cells[column] ?? {};
    const status = verify
      ? validateSourceCell(sheet, cell, row, column, rowCount, end)
      : colors.indexOf(colorHex(cell) ?? "");
    if (status >= 0) memberships[status]!.push(column);
  }
  return memberships;
};

const summaryRequests = (
  sheet: sheets_v4.Schema$Sheet,
  grid: PayoutSheetGrid,
  config: SummaryConfig,
  verify: boolean,
): sheets_v4.Schema$Request[] => {
  const { boundary, end, columns } = layout(grid, config);
  const requests: sheets_v4.Schema$Request[] = [];
  const identities = new Set<string>();
  let fundFound = false;
  grid.forEach((cells, row) => {
    if (row < 9) return;
    const fund = payoutCellText(cells[0]).trim() === "Revolving Fund";
    if (fund) {
      if (fundFound || cells[0]?.userEnteredValue?.stringValue?.trim() !== "Revolving Fund" ||
          (cells[2]?.userEnteredValue && Object.keys(cells[2].userEnteredValue).length)) {
        throw new Error("Revolving Fund must have a unique literal name and a blank Discord cell.");
      }
      fundFound = true;
    } else {
      if (!payoutCellText(cells[2]).trim()) return;
      const tag = cells[2]?.userEnteredValue?.stringValue?.trim().replace(/^@/, "").toLowerCase();
      if (!tag || identities.has(tag))
        throw new Error(`Native payout identity at C${row + 1} must be a unique literal Discord tag.`);
      identities.add(tag);
    }
    const memberships = rowMemberships(
      sheet, cells, row, grid.length, config.startColumn, end, verify,
    );
    columns.forEach((column, status) => {
      const formula = nativePayoutFormula(memberships[status]!, row, status === 2 ? boundary : undefined);
      if (verify) {
        if (cells[column]?.userEnteredValue?.formulaValue !== formula)
          throw new Error(`Native payout totals are stale at ${payoutColumnLabel(column)}${row + 1}; use Refresh totals before retrying.`);
      } else {
        requests.push({
          updateCells: {
            start: { sheetId: sheet.properties!.sheetId!, rowIndex: row, columnIndex: column },
            rows: [{ values: [{ userEnteredValue: { formulaValue: formula } }] }],
            fields: "userEnteredValue",
          },
        });
      }
    });
  });
  return requests;
};

/** Refuses stale memberships and invalid financial inputs before a migrated mutation. */
export const assertNativePayoutSummaries = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  worksheet?: string,
): void => {
  for (const sheet of spreadsheet.sheets ?? []) {
    if (worksheet && sheet.properties?.title !== worksheet) continue;
    const config = configFor(sheet);
    if (config) summaryRequests(sheet, sheetGrid(sheet), config, true);
  }
};

const applyCell = (
  previous: sheets_v4.Schema$CellData,
  cell: sheets_v4.Schema$CellData,
  fields: string,
): sheets_v4.Schema$CellData => {
  const result = structuredClone(previous);
  for (const field of fields.split(",")) {
    if (field === "userEnteredValue") {
      result.userEnteredValue = structuredClone(cell.userEnteredValue ?? {});
      delete result.effectiveValue;
    } else if (field === "note") {
      result.note = cell.note;
    } else if (field === "userEnteredFormat") {
      result.userEnteredFormat = structuredClone(cell.userEnteredFormat ?? {});
      result.effectiveFormat = structuredClone(result.userEnteredFormat);
    } else if (field === "userEnteredFormat.backgroundColor" ||
               field === "userEnteredFormat.backgroundColorStyle") {
      result.userEnteredFormat ??= {};
      if (field === "userEnteredFormat.backgroundColor") {
        result.userEnteredFormat.backgroundColor = structuredClone(cell.userEnteredFormat?.backgroundColor);
      } else {
        result.userEnteredFormat.backgroundColorStyle = structuredClone(cell.userEnteredFormat?.backgroundColorStyle);
      }
      result.effectiveFormat = structuredClone(result.userEnteredFormat);
    } else {
      throw new Error(`Unsupported native payout cell field: ${field}`);
    }
  }
  return result;
};

const setGridCell = (
  grid: PayoutSheetGrid,
  row: number,
  column: number,
  cell: sheets_v4.Schema$CellData,
  fields: string,
): void => {
  grid[row] ??= [];
  grid[row]![column] = applyCell(grid[row]![column] ?? {}, cell, fields);
};

const projectDimension = (
  grid: PayoutSheetGrid,
  range: sheets_v4.Schema$DimensionRange,
  insert: boolean,
  config: SummaryConfig,
): void => {
  const start = range.startIndex!;
  const count = range.endIndex! - start;
  if (range.dimension !== "COLUMNS" || start < config.startColumn)
    throw new Error("Unsupported structural edit in native payout batch.");
  for (const cells of grid) {
    if (!cells) continue;
    if (insert) {
      while (cells.length < start) cells.push({});
      cells.splice(start, 0, ...Array.from({ length: count }, () => ({})));
    } else cells.splice(start, count);
  }
};

const projectCellUpdates = (
  grid: PayoutSheetGrid,
  update: sheets_v4.Schema$UpdateCellsRequest,
): void => {
  (update.rows ?? []).forEach((row, i) => (row.values ?? []).forEach((cell, j) =>
    setGridCell(
      grid,
      (update.start!.rowIndex ?? 0) + i,
      (update.start!.columnIndex ?? 0) + j,
      cell,
      update.fields ?? "",
    ),
  ));
};

const projectRepeatedCells = (
  grid: PayoutSheetGrid,
  repeat: sheets_v4.Schema$RepeatCellRequest,
): void => {
  const range = repeat.range!;
  for (let row = range.startRowIndex ?? 0; row < (range.endRowIndex ?? grid.length); row += 1) {
    for (let column = range.startColumnIndex ?? 0; column < (range.endColumnIndex ?? 0); column += 1) {
      setGridCell(grid, row, column, repeat.cell ?? {}, repeat.fields ?? "");
    }
  }
};

const projectCopiedCells = (
  sheetId: number,
  grid: PayoutSheetGrid,
  copy: sheets_v4.Schema$CopyPasteRequest,
): void => {
  const source = copy.source!;
  const destination = copy.destination!;
  if (source.sheetId !== sheetId ||
      !["PASTE_FORMAT", "PASTE_FORMULA"].includes(copy.pasteType ?? ""))
    throw new Error("Unsupported copy in native payout batch.");
  const snapshot = structuredClone(grid);
  const height = source.endRowIndex! - (source.startRowIndex ?? 0);
  const width = source.endColumnIndex! - (source.startColumnIndex ?? 0);
  const fields = copy.pasteType === "PASTE_FORMAT" ? "userEnteredFormat" : "userEnteredValue";
  for (let row = destination.startRowIndex ?? 0; row < destination.endRowIndex!; row += 1) {
    for (let column = destination.startColumnIndex ?? 0; column < destination.endColumnIndex!; column += 1) {
      const sourceRow = (source.startRowIndex ?? 0) + (row - (destination.startRowIndex ?? 0)) % height;
      const sourceColumn = (source.startColumnIndex ?? 0) + (column - (destination.startColumnIndex ?? 0)) % width;
      setGridCell(grid, row, column, snapshot[sourceRow]?.[sourceColumn] ?? {}, fields);
    }
  }
};

// Project only source membership/layout changes. Sheets evaluates the actual formulas.
const projectRequests = (
  sheet: sheets_v4.Schema$Sheet,
  grid: PayoutSheetGrid,
  requests: readonly sheets_v4.Schema$Request[],
  config: SummaryConfig,
): void => {
  const sheetId = sheet.properties!.sheetId!;
  for (const request of requests) {
    const dimension = request.insertDimension ?? request.deleteDimension;
    if (dimension?.range?.sheetId === sheetId) {
      projectDimension(grid, dimension.range, Boolean(request.insertDimension), config);
    } else if (request.updateCells?.start?.sheetId === sheetId) {
      projectCellUpdates(grid, request.updateCells);
    } else if (request.repeatCell?.range?.sheetId === sheetId) {
      projectRepeatedCells(grid, request.repeatCell);
    } else if (request.copyPaste?.destination?.sheetId === sheetId) {
      projectCopiedCells(sheetId, grid, request.copyPaste);
    } else if (request.updateCells?.range?.sheetId === sheetId) {
      throw new Error("Range-clearing updates are unsupported in native payout batches.");
    }
  }
};

/** Appends summaries for the intended post-mutation grid to the same atomic batch. */
export const withNativePayoutSummaries = (
  spreadsheet: sheets_v4.Schema$Spreadsheet,
  requests: sheets_v4.Schema$Request[],
): sheets_v4.Schema$Request[] => {
  const summaries: sheets_v4.Schema$Request[] = [];
  const anchorRemovals: sheets_v4.Schema$Request[] = [];
  const anchorCreations: sheets_v4.Schema$Request[] = [];
  const affectedSheets = new Set(requests.map((request) =>
    request.updateCells?.start?.sheetId ??
    request.updateCells?.range?.sheetId ??
    request.repeatCell?.range?.sheetId ??
    request.copyPaste?.destination?.sheetId ??
    request.insertDimension?.range?.sheetId ??
    request.deleteDimension?.range?.sheetId,
  ));
  for (const sheet of spreadsheet.sheets ?? []) {
    if (!affectedSheets.has(sheet.properties?.sheetId)) continue;
    const config = configFor(sheet);
    if (!config) continue;
    const grid = structuredClone(sheetGrid(sheet));
    summaryRequests(sheet, grid, config, true);
    projectRequests(sheet, grid, requests, config);
    summaries.push(...summaryRequests(sheet, grid, config, false));
    const sheetId = sheet.properties!.sheetId!;
    if (requests.some((request) => {
      const range = (request.insertDimension ?? request.deleteDimension)?.range;
      return range?.sheetId === sheetId && range.startIndex === config.startColumn;
    })) {
      anchorRemovals.push({
        deleteDeveloperMetadata: {
          dataFilter: {
            developerMetadataLookup: {
              metadataKey: NATIVE_PAYOUT_SOURCE_METADATA_KEY,
              metadataLocation: { sheetId },
              locationType: "COLUMN",
            },
          },
        },
      });
      anchorCreations.push({
        createDeveloperMetadata: {
          developerMetadata: {
            metadataKey: NATIVE_PAYOUT_SOURCE_METADATA_KEY,
            metadataValue: "start",
            visibility: "DOCUMENT",
            location: {
              dimensionRange: {
                sheetId, dimension: "COLUMNS",
                startIndex: config.startColumn, endIndex: config.startColumn + 1,
              },
            },
          },
        },
      });
    }
  }
  return [...anchorRemovals, ...requests, ...summaries, ...anchorCreations];
};
