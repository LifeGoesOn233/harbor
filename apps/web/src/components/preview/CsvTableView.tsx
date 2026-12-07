import { useMemo, useState } from "react";

interface CsvTableViewProps {
  content: string;
  delimiter?: "," | "\t";
}

const COLUMN_PAGE = 50;
const CELL_BUDGET = 5000;

function parseDelimitedText(raw: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (raw[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

export function CsvTableView({ content, delimiter = "," }: CsvTableViewProps) {
  return <PagedCsv key={content} content={content} delimiter={delimiter} />;
}

function PagedCsv({ content, delimiter = "," }: CsvTableViewProps) {
  const [rowPage, setRowPage] = useState(0);
  const [colPage, setColPage] = useState(0);
  const rows = useMemo(() => parseDelimitedText(content, delimiter), [content, delimiter]);
  const colCount = useMemo(() => rows.reduce((n, r) => Math.max(n, r.length), 0), [rows]);

  if (rows.length === 0) {
    return (
      <div className="empty-state" data-testid="csv-table-viewer">
        Empty CSV file
      </div>
    );
  }

  const headers = rows[0];
  const colStart = colPage * COLUMN_PAGE;
  const columns = Array.from({ length: Math.min(COLUMN_PAGE, colCount - colStart) }, (_, i) => colStart + i);
  const rowCount = rows.length - 1;
  const rowSize = Math.min(500, Math.floor(CELL_BUDGET / (Math.min(COLUMN_PAGE, colCount) + 1)));
  const rowStart = rowPage * rowSize;
  const visibleRows = rows.slice(rowStart + 1, rowStart + 1 + rowSize);

  return (
    <div className="csv-table-wrap" data-testid="csv-table-viewer">
      <table className="csv-table">
        <thead>
          <tr>
            <th className="csv-row-idx">#</th>
            {columns.map((ci) => (
              <th key={ci}>{headers[ci] ?? `col_${ci + 1}`}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map((r, ri) => (
            <tr key={ri}>
              <td className="csv-row-idx">{rowStart + ri + 1}</td>
              {columns.map((ci) => (
                <td key={ci}>{r[ci] ?? ""}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {(colCount > COLUMN_PAGE || rowCount > rowSize) && (
        <div className="code-more-bar">
          {rowCount > rowSize && <>
            <button type="button" disabled={!rowPage} onClick={() => setRowPage(rowPage - 1)}>Previous rows</button>
            <span>Rows {rowStart + 1}–{rowStart + visibleRows.length} of {rowCount}</span>
            <button type="button" disabled={rowStart + rowSize >= rowCount} onClick={() => setRowPage(rowPage + 1)}>Next rows</button>
          </>}
          {colCount > COLUMN_PAGE && <>
            <button type="button" disabled={!colPage} onClick={() => setColPage(colPage - 1)}>Previous columns</button>
            <span>Columns {colStart + 1}–{colStart + columns.length} of {colCount}</span>
            <button type="button" disabled={colStart + columns.length >= colCount} onClick={() => setColPage(colPage + 1)}>Next columns</button>
          </>}
        </div>
      )}
    </div>
  );
}
