// Pure transforms over one staged vocab file's editable contents. The table
// component composes these inside its contents updater and writes the result
// through to disk; keeping them here makes the editing rules (row width,
// duplicate column names) unit-testable without React.

import type { VocabFileContents } from "./vocab";

/** The slice of a staged file the editor mutates and writes back. The
 *  transforms below are generic over it: they touch only `headers`/`rows`
 *  and preserve everything else (the read counters ride along untouched). */
export type VocabFileEdit = Pick<VocabFileContents, "headers" | "rows">;

export function withUpdatedCell<T extends VocabFileEdit>(
  contents: T,
  rowIndex: number,
  colIndex: number,
  value: string,
): T {
  return {
    ...contents,
    rows: contents.rows.map((row, i) =>
      i === rowIndex
        ? { ...row, cells: row.cells.map((cell, j) => (j === colIndex ? value : cell)) }
        : row,
    ),
  };
}

export function withAddedRow<T extends VocabFileEdit>(contents: T): T {
  const width = Math.max(contents.headers.length, 1);
  // A fully-blank row is ephemeral by design: the parse rule drops blank
  // records everywhere (import, read, sync's parse), so an added row that is
  // never typed into vanishes at the next read — typing once persists it.
  return {
    ...contents,
    rows: [...contents.rows, { cells: Array.from({ length: width }, () => ""), dup: "" }],
  };
}

/** The live display flag for each row, derived from the held rows: `"dup"`
 *  when another row carries the same `trim().to_lowercase()` term,
 *  `"no-term"` when the term cell is empty or whitespace, `""` otherwise.
 *  Derived at render so the tint can never go stale the way a stored
 *  read-time snapshot did — deleting the other half of a duplicate pair
 *  untints the survivor immediately. Rust applies the same rule for the
 *  banner counts and sync's refusal (see `read_rows_passes`), so the tint
 *  and the banner cannot disagree for more than one write debounce. */
export function deriveRowFlags(rows: { cells: string[] }[], termIndex: number): string[] {
  if (termIndex < 0) return rows.map(() => "");
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = (row.cells[termIndex] ?? "").trim().toLowerCase();
    if (key !== "") counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return rows.map((row) => {
    const key = (row.cells[termIndex] ?? "").trim().toLowerCase();
    if (key === "") return "no-term";
    return (counts.get(key) ?? 0) > 1 ? "dup" : "";
  });
}

export function withoutRow<T extends VocabFileEdit>(contents: T, rowIndex: number): T {
  return { ...contents, rows: contents.rows.filter((_, i) => i !== rowIndex) };
}

/** Append a named column: one new header, one empty cell per row. The caller
 *  validates the name ([`columnNameError`]); roles key off names elsewhere. */
export function withAddedColumn<T extends VocabFileEdit>(contents: T, name: string): T {
  return {
    ...contents,
    headers: [...contents.headers, name],
    rows: contents.rows.map((r) => ({ ...r, cells: [...r.cells, ""] })),
  };
}

export function withoutColumn<T extends VocabFileEdit>(contents: T, colIndex: number): T {
  return {
    ...contents,
    headers: contents.headers.filter((_, j) => j !== colIndex),
    rows: contents.rows.map((r) => ({ ...r, cells: r.cells.filter((_, j) => j !== colIndex) })),
  };
}

/** Why `rawName` cannot become a column, or null when it can: names are
 *  required (roles key off them) and unique among the file's headers. */
export function columnNameError(headers: string[], rawName: string): string | null {
  const name = rawName.trim();
  if (!name) return "Enter a column name.";
  if (headers.some((h) => h === name)) return `"${name}" already exists.`;
  return null;
}
