import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { VocabFileTable } from "./VocabFileTable";
import type { AppActions } from "../../app/actions";
import { newVocabSource } from "../../app/vocabSettings";
import type { Provider, VocabSource, VocabSourceFile } from "../../app/types";
import type { VocabCounts } from "../../lib/vocab";

const readVocabFile = vi.hoisted(() => vi.fn());
const writeVocabFileCsv = vi.hoisted(() => vi.fn());
vi.mock("../../lib/vocab", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readVocabFile,
  writeVocabFileCsv,
}));

afterEach(() => {
  cleanup();
  readVocabFile.mockReset();
  writeVocabFileCsv.mockReset();
});

function makeActions(): AppActions {
  return new Proxy<AppActions>({} as AppActions, { get: () => () => vi.fn() });
}

const file: VocabSourceFile = { id: "f1", filename: "terms.csv", addedDate: "2026-12-01", sizeBytes: 2048 };
const source: VocabSource = {
  ...newVocabSource("s1"),
  name: "Materials",
  files: [file],
  fields: [{ name: "Term", role: "term" }, { name: "Scope Note", role: "off" }],
};

/** What a write command resolves with — the parse rule's tallies, Rust-side. */
function counts(over: Partial<VocabCounts> = {}): VocabCounts {
  return { totalRecords: 4, usableRecords: 4, skippedRecords: 0, duplicateRecords: 0, sizeBytes: 2048, ...over };
}

/** The default read fixture: the tint tests drive off the CELLS (the "gold"
 *  pair derives the problem flag); the counters describe a clean file, so no
 *  banner renders. */
const defaultRead = {
  headers: ["Term", "Scope Note"],
  rows: [
    { cells: ["silver", ""], dup: "" },
    { cells: ["gold", "an alloy"], dup: "" },
    { cells: ["gold", ""], dup: "" },
    { cells: ["copper", ""], dup: "" },
  ],
  totalRecords: 4,
  usableRecords: 4,
  skippedRecords: 0,
  duplicateRecords: 0,
};

function renderTable(
  options: {
    provider?: Provider | null;
    source?: VocabSource;
    pending?: boolean;
    read?: typeof defaultRead;
  } = {},
) {
  // `pending` keeps the file read in flight — the loading state's fixture.
  if (options.pending) {
    readVocabFile.mockReturnValue(new Promise(() => {}));
  } else {
    readVocabFile.mockResolvedValue(options.read ?? defaultRead);
  }
  return render(
    <VocabFileTable
      sourceId="s1"
      source={options.source ?? source}
      file={file}
      expanded
      onToggle={() => {}}
      chatProvider={options.provider ?? null}
      actions={makeActions()}
    />,
  );
}

/** The body is a virtualized block/grid list: the scroll pane is its
 *  container, and each mounted row carries the virtualizer's data-index. */
function rowsPane(): HTMLElement {
  return document.querySelector(".max-h-96") as HTMLElement;
}

function dataRows(): HTMLElement[] {
  return Array.from(rowsPane().querySelectorAll<HTMLElement>("[data-index]"));
}

describe("VocabFileTable", () => {
  it("stripes every second row and keeps its header sticky to the scroll pane", async () => {
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    const pane = rowsPane();
    expect(pane).toHaveClass("max-h-96", "overflow-y-auto");
    expect(pane.firstElementChild).toHaveClass("sticky", "top-0");
    // The second and fourth rows carry the stripe; the second is the duplicate
    // loser, whose own tint replaces it (see the next test).
    expect(dataRows().map((r) => r.classList.contains("bg-muted/50"))).toEqual([false, false, false, true]);
  });

  it("lets a duplicate tint win over the stripe", async () => {
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    // The dup pair derives its flag from the cells (rows 2 and 3 share a
    // term); the second row is an ordinally shaded one, and the tint wins.
    const [, dup, , plain] = dataRows();
    expect(dup).toHaveClass("bg-warning/10");
    expect(dup).not.toHaveClass("bg-muted/50");
    expect(dup).toHaveAttribute("title", expect.stringContaining("Cannot sync"));
    expect(plain).not.toHaveClass("bg-warning/10");
  });

  it("untints a duplicate row the moment its pair is deleted", async () => {
    const user = userEvent.setup();
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    // Delete the FIRST gold; the survivor must drop its tint immediately —
    // not on the next re-read (the stale-snapshot bug).
    await user.click(within(dataRows()[1]).getByTitle("Delete row"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(dataRows().length).toBe(3));
    // Input values don't appear in textContent — match the survivor by value.
    const survivor = dataRows().find((r) =>
      Array.from(r.querySelectorAll("input")).some((i) => i.value === "gold"),
    );
    expect(survivor).toBeDefined();
    expect(survivor).not.toHaveClass("bg-warning/10");
    expect(survivor).not.toHaveAttribute("title");
  });

  it("tints a no-term row and clears its flag live when the term fills", async () => {
    writeVocabFileCsv.mockResolvedValue(counts({ totalRecords: 2, usableRecords: 2 }));
    const user = userEvent.setup();
    renderTable({
      read: {
        headers: ["Term", "Scope Note"],
        rows: [
          { cells: ["tin", ""], dup: "" },
          { cells: ["", "a soft metal"], dup: "" },
        ],
        totalRecords: 2,
        usableRecords: 1,
        skippedRecords: 1,
        duplicateRecords: 0,
      },
    });
    await waitFor(() => expect(dataRows().length).toBe(2));

    const [, noTerm] = dataRows();
    expect(noTerm).toHaveClass("bg-warning/10");
    expect(noTerm).toHaveAttribute("title", expect.stringContaining("a term value is missing"));

    // Filling the term clears the flag synchronously (the flag describes the cell)…
    await user.type(noTerm.querySelectorAll("input")[0], "lead");
    await waitFor(() => expect(noTerm).not.toHaveAttribute("title"));

    // …and once the debounced write lands, the response's fresh tallies make
    // the banner clause vanish — no re-expand needed.
    await waitFor(
      () => expect(screen.queryByText(/rows have no term value/)).not.toBeInTheDocument(),
      { timeout: 2000 },
    );
  });

  it("shows the refusal banner clause per count while problem rows exist", async () => {
    renderTable({
      read: {
        headers: ["Term", "Scope Note"],
        rows: [
          { cells: ["tin", ""], dup: "" },
          { cells: ["", "a soft metal"], dup: "" },
          { cells: ["lead", ""], dup: "" },
          { cells: ["lead", ""], dup: "" },
        ],
        totalRecords: 4,
        usableRecords: 3,
        skippedRecords: 1,
        duplicateRecords: 1,
      },
    });
    await waitFor(() => expect(dataRows().length).toBe(4));

    expect(screen.getByText(/Cannot sync because 1 duplicate terms found/)).toBeInTheDocument();
    expect(screen.getByText(/Cannot sync because 1 rows have no term value/)).toBeInTheDocument();
  });

  it("shows no banner on a clean file", async () => {
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));
    expect(screen.queryByText(/sync refuses/)).not.toBeInTheDocument();
  });

  it("carries the column role pickers in its header", async () => {
    renderTable();
    await waitFor(() => expect(screen.getAllByRole("combobox").length).toBe(2));
    expect(screen.getByTitle(/Scope Note — column names identify roles/)).toBeInTheDocument();
  });

  // The file read owns the table slot: while it loads, the guidance and the
  // enrich button render immediately and the spinner sits in the table's
  // position — after them, not above the guidance.
  it("keeps the guidance usable and loads the table in its own slot", async () => {
    renderTable({ pending: true });

    // The Field wrapper's label is visual (no htmlFor), so query by text and
    // role: the guidance textarea is the page's only textbox while loading.
    const guidanceLabel = screen.getByText("Enrichment guidance");
    const guidance = screen.getByRole("textbox");
    const loading = screen.getByText("Loading rows…");
    expect(guidance).toBeInTheDocument();
    // DOM order: the loading placeholder follows the guidance.
    expect(guidanceLabel.compareDocumentPosition(loading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The hook's dialog must be rendered by the table itself, or the promise
  // behind every guarded delete never settles and the row never leaves.
  it("completes a row delete through its confirm dialog", async () => {
    const user = userEvent.setup();
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    await user.click(within(dataRows()[0]).getByTitle("Delete row"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete row?");
    expect(dialog).toHaveTextContent("silver");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(dataRows().length).toBe(3));
    expect(dataRows().some((r) => r.textContent?.includes("silver"))).toBe(false);
  });

  // The write-through carries the file's headers, so a structural column edit
  // must write the NEW header row — not the render-time snapshot's.
  it("writes the staged file's new header when a column is added from the header draft", async () => {
    writeVocabFileCsv.mockResolvedValue(counts());
    const user = userEvent.setup();
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    await user.click(screen.getByTitle("Add column"));
    await user.type(screen.getByLabelText("New column name"), "Definition{Enter}");

    // The write is debounced — let it land.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(writeVocabFileCsv).toHaveBeenCalled();
    const payload = writeVocabFileCsv.mock.calls[0][2] as string[][];
    expect(payload[0]).toEqual(["Term", "Scope Note", "Definition"]);
    expect(payload.slice(1).every((row) => row.length === 3 && row[2] === "")).toBe(true);
  });

  it("discards an unnamed column draft on Escape", async () => {
    const user = userEvent.setup();
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    await user.click(screen.getByTitle("Add column"));
    await user.type(screen.getByLabelText("New column name"), "Draft{Escape}");
    expect(screen.queryByLabelText("New column name")).not.toBeInTheDocument();
    expect(screen.getAllByRole("combobox")).toHaveLength(2);
  });

  it("keeps the draft open with the reason when the name duplicates a header", async () => {
    const user = userEvent.setup();
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    await user.click(screen.getByTitle("Add column"));
    await user.type(screen.getByLabelText("New column name"), "Term{Enter}");
    expect(screen.getByLabelText("New column name")).toBeInTheDocument();
    expect(screen.getByText('"Term" already exists.')).toBeInTheDocument();
  });

  it("removes a column from its header after confirming", async () => {
    writeVocabFileCsv.mockResolvedValue(counts());
    const user = userEvent.setup();
    renderTable();
    await waitFor(() => expect(screen.getAllByRole("combobox").length).toBe(2));

    await user.click(screen.getByTitle("Remove column")); // the only enabled ✕: "Scope Note"
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Remove column?");
    expect(dialog).toHaveTextContent("Scope Note");
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.getAllByRole("combobox").length).toBe(1));
    expect(screen.getByTitle(/Term — column names identify roles/)).toBeInTheDocument();
  });

  it("disables the Term column's remove control with its reason", async () => {
    renderTable();
    await waitFor(() => expect(screen.getAllByRole("combobox").length).toBe(2));

    // The reason lives on the wrapper — a disabled button can't carry a title.
    const wrapper = screen.getByTitle(/assign Term to another column first/);
    expect(wrapper.querySelector("button")).toBeDisabled();
    // Exactly one enabled remove control remains: the other column's.
    expect(screen.getAllByTitle("Remove column")).toHaveLength(1);
  });

  it("offers Add row below the scroll pane and appends an editable empty row", async () => {
    const user = userEvent.setup();
    renderTable();
    await waitFor(() => expect(dataRows().length).toBe(4));

    // The control states its action in visible text, so it carries no title.
    const addRow = screen.getByRole("button", { name: "Add row" });
    expect(rowsPane().contains(addRow)).toBe(false);

    await user.click(addRow);
    await waitFor(() => expect(dataRows().length).toBe(5));
    const added = dataRows()[4];
    const inputs = Array.from(added.querySelectorAll("input"));
    expect(inputs).toHaveLength(2);
    expect(inputs.every((i) => i.value === "" && !i.readOnly)).toBe(true);
  });

  const chatProvider: Provider = { id: "p1", name: "Vision", baseUrl: "https://x", apiKey: "k", model: "m" };

  // The button cannot carry its own hover text while disabled (pointer
  // events are off) — the wrapper states the first blocker instead.
  it("gates Run enrichment behind the wrapper with the blocker as hover text", async () => {
    renderTable({ provider: chatProvider });
    await waitFor(() => expect(dataRows().length).toBe(4));

    const button = screen.getByRole("button", { name: /Run enrichment/ });
    expect(button).toBeDisabled();
    expect(button.closest("span")).toHaveAttribute("title", "Assign at least one column the Enrich role first");
  });

  // Scenario A: no column carries the Term role at all.
  it("blocks enrichment and shows the notice while no Term role is assigned", async () => {
    const noTerm: VocabSource = { ...source, fields: [{ name: "Term", role: "off" }, { name: "Scope Note", role: "enrich" }] };
    renderTable({ provider: chatProvider, source: noTerm });
    await waitFor(() => expect(dataRows().length).toBe(4));

    expect(screen.getByRole("button", { name: /Run enrichment/ }).closest("span")).toHaveAttribute(
      "title",
      "Assign the Term role to a column first",
    );
    expect(screen.getByText(/No column carries the Term role yet/)).toBeInTheDocument();
  });

  // Scenario B: the Term role exists but names a column this file lacks.
  it("blocks enrichment and names the absent Term column", async () => {
    const otherTerm: VocabSource = { ...source, fields: [{ name: "Name", role: "term" }, { name: "Scope Note", role: "enrich" }] };
    renderTable({ provider: chatProvider, source: otherTerm });
    await waitFor(() => expect(dataRows().length).toBe(4));

    expect(screen.getByRole("button", { name: /Run enrichment/ }).closest("span")).toHaveAttribute(
      "title",
      expect.stringContaining('"Name" is not among this file\'s columns'),
    );
    expect(screen.getByText(/"Name" — this source's Term column — is not among this file's columns/)).toBeInTheDocument();
  });
});
