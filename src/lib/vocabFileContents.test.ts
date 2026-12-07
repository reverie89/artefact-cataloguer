import { describe, expect, it } from "vitest";

import {
  columnNameError,
  deriveRowFlags,
  withAddedColumn,
  withAddedRow,
  withoutColumn,
  withoutRow,
  withUpdatedCell,
  type VocabFileEdit,
} from "./vocabFileContents";

const contents = {
  headers: ["Term", "Scope Note"],
  rows: [
    { cells: ["silver", ""], dup: "" },
    { cells: ["bronze", "an alloy"], dup: "loser" },
  ],
};

describe("withUpdatedCell", () => {
  it("changes exactly the addressed cell", () => {
    const next = withUpdatedCell(contents, 1, 1, "polished");
    expect(next.rows[1].cells).toEqual(["bronze", "polished"]);
    expect(next.rows[0]).toBe(contents.rows[0]);
    expect(next.headers).toBe(contents.headers);
  });
});

describe("withAddedRow", () => {
  it("appends an empty row as wide as the header row", () => {
    const next = withAddedRow(contents);
    expect(next.rows).toHaveLength(3);
    expect(next.rows[2]).toEqual({ cells: ["", ""], dup: "" });
    expect(next.headers).toBe(contents.headers);
  });

  it("is still one cell wide for a headerless file", () => {
    const empty: VocabFileEdit = { headers: [], rows: [] };
    const next = withAddedRow(empty);
    expect(next.rows[0].cells).toEqual([""]);
  });
});

describe("withoutRow", () => {
  it("drops only the addressed row, keeping dup flags", () => {
    const next = withoutRow(contents, 0);
    expect(next.rows).toEqual([{ cells: ["bronze", "an alloy"], dup: "loser" }]);
    expect(next.headers).toBe(contents.headers);
  });
});

describe("deriveRowFlags", () => {
  const rows = [
    { cells: ["tin", ""] },
    { cells: ["Gold", "soft"] },
    { cells: ["  gold ", ""] },
    { cells: ["", "heavy"] },
    { cells: ["silver", ""] },
  ];

  it("flags repeated terms (case- and whitespace-insensitive) and empty terms", () => {
    expect(deriveRowFlags(rows, 0)).toEqual(["", "dup", "dup", "no-term", ""]);
  });

  it("stops flagging a survivor once its pair is gone", () => {
    const survivor = [{ cells: ["gold", "soft"] }];
    expect(deriveRowFlags(survivor, 0)).toEqual([""]);
  });

  it("flags nothing without a resolvable term column", () => {
    expect(deriveRowFlags(rows, -1)).toEqual(["", "", "", "", ""]);
  });
});

describe("withAddedColumn", () => {
  it("appends the header and one empty cell per row", () => {
    const next = withAddedColumn(contents, "Definition");
    expect(next.headers).toEqual(["Term", "Scope Note", "Definition"]);
    expect(next.rows.map((r) => r.cells)).toEqual([
      ["silver", "", ""],
      ["bronze", "an alloy", ""],
    ]);
    expect(next.rows[1].dup).toBe("loser");
  });
});

describe("withoutColumn", () => {
  it("drops the header and each row's cell at that position", () => {
    const next = withoutColumn(contents, 1);
    expect(next.headers).toEqual(["Term"]);
    expect(next.rows.map((r) => r.cells)).toEqual([["silver"], ["bronze"]]);
  });

  it("can drop the first column", () => {
    const next = withoutColumn(contents, 0);
    expect(next.headers).toEqual(["Scope Note"]);
    expect(next.rows.map((r) => r.cells)).toEqual([[""], ["an alloy"]]);
  });
});

describe("columnNameError", () => {
  it("rejects a blank name", () => {
    expect(columnNameError(["Term", "Scope Note"], "   ")).toBe("Enter a column name.");
  });

  it("rejects a name the file already carries", () => {
    expect(columnNameError(["Term", "Scope Note"], "Scope Note")).toBe('"Scope Note" already exists.');
  });

  it("accepts a fresh name", () => {
    expect(columnNameError(["Term", "Scope Note"], "Definition")).toBeNull();
  });
});
