export type ColumnAlignment = "left" | "right";
export type TableLimitReason = "rows" | "columns" | "cells";

export const CSV_MAX_ROWS = 5_000;
export const CSV_MAX_COLUMNS = 500;
export const CSV_MAX_CELLS = 100_000;

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  alignments: ColumnAlignment[];
  rowCount: number;
  columnCount: number;
  exceedsLimit: TableLimitReason | null;
}

const NUMERIC_CELL_RE =
  /^[+-]?(?:[$€£¥₩]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*%)?$/;

function emptyResult(): ParsedDelimitedTable {
  return {
    headers: [],
    rows: [],
    alignments: [],
    rowCount: 0,
    columnCount: 0,
    exceedsLimit: null,
  };
}

function limitResult(reason: TableLimitReason, rowCount: number, columnCount: number): ParsedDelimitedTable {
  return {
    headers: [],
    rows: [],
    alignments: [],
    rowCount,
    columnCount,
    exceedsLimit: reason,
  };
}

function detectColumnAlignments(columnCount: number, rows: string[][]): ColumnAlignment[] {
  const sampleLimit = Math.min(rows.length, 200);
  const alignments: ColumnAlignment[] = [];
  for (let col = 0; col < columnCount; col += 1) {
    let sawValue = false;
    let allNumeric = true;
    for (let r = 0; r < sampleLimit; r += 1) {
      const value = (rows[r]?.[col] ?? "").trim();
      if (!value) continue;
      sawValue = true;
      if (!NUMERIC_CELL_RE.test(value)) {
        allNumeric = false;
        break;
      }
    }
    alignments.push(sawValue && allNumeric ? "right" : "left");
  }
  return alignments;
}

export interface ParseTableLimits {
  maxRows?: number;
  maxColumns?: number;
  maxCells?: number;
}

/**
 * Parses RFC 4180 CSV or TSV text into headers, normalized data rows, and column alignments.
 * Enforces row, column, and total-cell caps before padding so adversarial or very large tables
 * fall back safely to raw text without freezing or exhausting memory.
 */
export function parseDelimitedTable(
  input: string,
  delimiter: "," | "\t",
  limits: ParseTableLimits = {},
): ParsedDelimitedTable {
  const maxRows = limits.maxRows ?? CSV_MAX_ROWS;
  const maxColumns = limits.maxColumns ?? CSV_MAX_COLUMNS;
  const maxCells = limits.maxCells ?? CSV_MAX_CELLS;

  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  if (!text.length) return emptyResult();

  const rawRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let maxObservedCols = 0;
  let i = 0;

  const pushRow = (): TableLimitReason | null => {
    row.push(field);
    field = "";
    if (row.length > maxObservedCols) maxObservedCols = row.length;
    if (maxObservedCols > maxColumns) return "columns";
    rawRows.push(row);
    row = [];
    const dataRows = rawRows.length - 1;
    if (dataRows > maxRows) return "rows";
    if (dataRows * maxObservedCols > maxCells) return "cells";
    return null;
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else if (ch === "\r" && text[i + 1] === "\n") {
        field += "\n";
        i += 2;
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      if (row.length + 1 > maxColumns) {
        return limitResult("columns", Math.max(0, rawRows.length - 1), row.length + 1);
      }
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      const limit = pushRow();
      if (limit) return limitResult(limit, Math.max(0, rawRows.length - 1), maxObservedCols);
    } else {
      field += ch;
      i += 1;
    }
  }

  if (field.length > 0 || row.length > 0) {
    const limit = pushRow();
    if (limit) return limitResult(limit, Math.max(0, rawRows.length - 1), maxObservedCols);
  }

  if (rawRows.length === 0) return emptyResult();

  const dataRowCount = rawRows.length - 1;
  if (dataRowCount * maxObservedCols > maxCells) {
    return limitResult("cells", dataRowCount, maxObservedCols);
  }

  const rawHeaders = rawRows[0]!;
  const headers: string[] = [];
  for (let col = 0; col < maxObservedCols; col += 1) {
    const label = rawHeaders[col];
    headers.push(label !== undefined && label.length > 0 ? label : `Column ${col + 1}`);
  }

  const rows: string[][] = [];
  for (let r = 1; r < rawRows.length; r += 1) {
    const source = rawRows[r]!;
    if (source.length === maxObservedCols) {
      rows.push(source);
    } else {
      const padded = source.slice();
      while (padded.length < maxObservedCols) padded.push("");
      rows.push(padded);
    }
  }

  return {
    headers,
    rows,
    alignments: detectColumnAlignments(maxObservedCols, rows),
    rowCount: rows.length,
    columnCount: maxObservedCols,
    exceedsLimit: null,
  };
}
