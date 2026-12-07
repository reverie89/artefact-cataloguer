import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { PipelineFlow, isEffectivelyOpen } from "./PipelineFlow";
import type { LogEvent } from "../../lib/logs";
import type { FlowNode } from "../../lib/pipelineFlow";
import { _DEF } from "../../app/defaults";
import type { ArtefactRow, CatalogueField, Settings } from "../../app/types";

function settings(fields: CatalogueField[]): Settings {
  const def = _DEF();
  // Synced vocab sources so the retrieval stage is in-plan (retrieval gates
  // on the source's embedded index being ready).
  const vocabSources = def.vocabSources.map((v) => ({ ...v, embedding: { ...v.embedding, status: "synced" as const } }));
  return {
    ...def,
    fields,
    vocabSources,
    embeddingProviders: [{ id: "emb", name: "emb", baseUrl: "https://e.test", apiKey: "k", model: "e-1" }],
    activeEmbeddingProvider: "emb",
  };
}

const FIELDS: CatalogueField[] = [
  { id: "f1", name: "Material", type: "vocab", prompt: "", vocabSources: ["material"], maxComponents: 1, netCount: null, shortlistCount: null },
  { id: "f2", name: "Provenance", type: "open", prompt: "", vocabSources: [], maxComponents: 1, netCount: null, shortlistCount: null },
];

function row(uid: string, over: Partial<ArtefactRow> = {}): ArtefactRow {
  return { uid, fileId: "file1", sourceName: "artefacts.xlsx", record: { Name: `#00${uid}` }, ...over };
}

let nextId = 1;
function ev(over: Partial<LogEvent>): LogEvent {
  return { id: nextId++, ts: "10:00:00.000", label: "", status: "ok", ...over };
}

const BUSY_ANALYSIS: Partial<LogEvent> = {
  status: "busy",
  jobId: "ac-1",
  rowId: "row-r1",
  label: "Artefact Analysis",
  verbose: { method: "POST", url: "https://p.test/v1/chat/completions", headers: [["Authorization", "Bearer ••••wxyz"]], body: { model: "gpt-4o", messages: [{ role: "user", content: "describe" }] } },
};

const DONE_ANALYSIS: Partial<LogEvent> = {
  status: "ok",
  jobId: "ac-1",
  rowId: "row-r1",
  elapsedMs: 2300,
  verbose: { status: 200, description: "<image_description>bronze</image_description>", model: "routed-4o" },
};

afterEach(() => cleanup());

describe("PipelineFlow", () => {
  it("shows its empty state with no rows and no events", () => {
    render(<PipelineFlow rows={[]} catalogueProgress={{}} events={[]} settings={settings(FIELDS)} queueRunning={false} />);
    expect(screen.getByText(/No pipeline activity yet/i)).toBeInTheDocument();
  });

  it("renders a completed record with the receipt on the last node", async () => {
    const user = userEvent.setup();
    const events = [
      ev(BUSY_ANALYSIS),
      ev(DONE_ANALYSIS),
      ev({ label: "Populated into cataloguing fields", rowId: "row-r1", detail: "2 fields", verbose: { record: { Material: "bronze (92%)", Provenance: "Unknown" } } }),
    ];
    render(<PipelineFlow rows={[row("r1", { status: "done" })]} catalogueProgress={{}} events={events} settings={settings(FIELDS)} queueRunning={false} />);

    expect(screen.getByText("Parse spreadsheet")).toBeInTheDocument();
    expect(screen.getByText("Call 1 (AI) · Analyse artefact")).toBeInTheDocument();
    expect(screen.getByText(/2 fields extracted · 1 forwarded · 1 held verbatim/)).toBeInTheDocument();
    // The stamp lives on the Parse node for every record, always.
    expect(screen.getByText(/1\/1 · #00r1 · artefacts\.xlsx/)).toBeInTheDocument();
    // No shimmer while nothing is in flight.
    expect(document.querySelector(".animate-shimmer")).toBeNull();

    await user.click(screen.getByText("Record complete → next record"));
    expect(screen.getByText("Populated fields")).toBeInTheDocument();
    expect(screen.getByText("bronze (92%)")).toBeInTheDocument();
    expect(screen.getByText("all records processed")).toBeInTheDocument();
  });

  it("shimmers the in-flight node with a live stopwatch and the stamp", () => {
    const progress = { r1: { step: 1, total: 4, stage: "analysis", stages: ["analysis", "validation"] } };
    render(
      <PipelineFlow
        rows={[row("r1", { status: "processing" })]}
        catalogueProgress={progress}
        events={[ev(BUSY_ANALYSIS)]}
        settings={settings(FIELDS)}
        queueRunning
      />
    );
    expect(document.querySelector(".animate-shimmer")).not.toBeNull();
    // The node is auto-opened, so the card's stopwatch is the only timer —
    // the header would duplicate it (collapsed, the header carries it instead).
    expect(screen.getAllByText(/⟳/)).toHaveLength(1);
    // The stamp stays on Parse even while a later node runs.
    expect(screen.getByText(/1\/1 · #00r1 · artefacts\.xlsx/)).toBeInTheDocument();
    // The parse node stays idle while the analysis call is in flight —
    // nothing parses until the reply lands.
    expect(screen.queryByText("parsing…")).not.toBeInTheDocument();
  });

  it("opens a call card with the compact header and response model", async () => {
    const user = userEvent.setup();
    render(
      <PipelineFlow
        rows={[row("r1", { status: "done" })]}
        catalogueProgress={{}}
        events={[ev(BUSY_ANALYSIS), ev(DONE_ANALYSIS)]}
        settings={settings(FIELDS)}
        queueRunning={false}
      />
    );
    await user.click(screen.getByText("Call 1 (AI) · Analyse artefact"));
    expect(screen.getByText("POST")).toBeInTheDocument();
    expect(screen.getByText("https://p.test/v1/chat/completions")).toBeInTheDocument();
    expect(screen.getByText("Response · via routed-4o")).toBeInTheDocument();
    expect(screen.getByText(/<image_description>bronze/)).toBeInTheDocument();
  });

  it("expands the Import and Match vocabulary nodes", async () => {
    const user = userEvent.setup();
    const events = [
      ev({ label: "Imported 12 records", detail: "artefacts.xlsx · 3 discarded fields" }),
      ev(BUSY_ANALYSIS),
      ev(DONE_ANALYSIS),
      ev({ label: "Populated into cataloguing fields", rowId: "row-r1", detail: "1 field", verbose: { record: { Material: "bronze (92%)" } } }),
    ];
    render(<PipelineFlow rows={[row("r1", { status: "done" })]} catalogueProgress={{}} events={events} settings={settings(FIELDS)} queueRunning={false} />);

    await user.click(screen.getByText("Parse spreadsheet"));
    expect(screen.getByText("artefacts.xlsx")).toBeInTheDocument();
    expect(screen.getByText("12 records · 3 discarded")).toBeInTheDocument();

    await user.click(screen.getByText("Call 3–4 (Embedding) · Match vocabulary"));
    expect(screen.getByText(/embed_texts — one batched call/)).toBeInTheDocument();
    expect(screen.getByText(/embed_image — always/)).toBeInTheDocument();
    expect(screen.getByText("1 field matched · best 92%")).toBeInTheDocument();
    expect(screen.getByText("bronze (92%)")).toBeInTheDocument();
  });

  it("renders the two embedding calls inside the Match vocabulary node", async () => {
    const user = userEvent.setup();
    const events = [
      ev({ status: "busy", jobId: "ac-3", rowId: "row-r1", label: "Embed Texts", verbose: { method: "POST", url: "https://e.test", body: { model: "e-1", input: ["bronze body", "lost-wax seam"] } } }),
      ev({ status: "ok", jobId: "ac-3", rowId: "row-r1", elapsedMs: 310, verbose: { description: "2 vectors" } }),
      ev({ status: "busy", jobId: "ac-4", rowId: "row-r1", label: "Embed Image", verbose: { method: "POST", url: "https://e.test", body: { model: "e-1", input: [{ content: [{ type: "image_url", image_url: { url: "<redacted base64 image, 9 bytes>" } }] }] } } }),
      ev({ status: "ok", jobId: "ac-4", rowId: "row-r1", elapsedMs: 120, verbose: { description: "1 image vector" } }),
      ev({ label: "Populated into cataloguing fields", rowId: "row-r1", detail: "1 field", verbose: { record: { Material: "bronze (92%)" } } }),
    ];
    render(
      <PipelineFlow
        rows={[row("r1", { status: "done", imagePath: "/tmp/artefact.png" })]}
        catalogueProgress={{}}
        events={events}
        settings={settings(FIELDS)}
        queueRunning={false}
      />
    );
    await user.click(screen.getByText("Call 3–4 (Embedding) · Match vocabulary"));
    // Each embed card carries its call number + role; an image present → no Call 4 gap.
    expect(screen.getByText("Call 3 · component texts (batched)")).toBeInTheDocument();
    expect(screen.getByText("Call 4 · artefact image")).toBeInTheDocument();
    expect(screen.queryByText("Call 4 · skipped · no image")).not.toBeInTheDocument();
    expect(screen.getByText("2 vectors")).toBeInTheDocument();
    expect(screen.getByText("1 image vector")).toBeInTheDocument();
  });

  it("navigates records: pager, failed list, jump input and the * flag", async () => {
    const user = userEvent.setup();
    const rows = [row("r1", { status: "done" }), row("r2", { status: "error" })];
    render(<PipelineFlow rows={rows} catalogueProgress={{}} events={[]} settings={settings(FIELDS)} queueRunning={false} />);

    // With nothing run yet the chart rests on the newest record (failed → *).
    expect(screen.getByText("2* / 2")).toBeInTheDocument();
    const failed = screen.getByRole("button", { name: "#2" });
    expect(failed).toHaveAttribute("title", "Show record #2");

    // Jump input clamps and navigates.
    const jump = screen.getByPlaceholderText("#");
    await user.type(jump, "1");
    await user.keyboard("{Enter}");
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    // The pager itself returns to the newest record; there is no live button.
    await user.click(screen.getByTitle("Next record"));
    expect(screen.getByText("2* / 2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "live" })).not.toBeInTheDocument();
  });

  it("labels nodes with a visible subtitle and a truncated-title tooltip", () => {
    render(<PipelineFlow rows={[row("r1", { status: "done" })]} catalogueProgress={{}} events={[]} settings={settings(FIELDS)} queueRunning={false} />);
    // The plain-language explanation is visible text, not a tooltip.
    expect(screen.getByText("Validates the .xlsx and loads its rows into the app as records.")).toBeInTheDocument();
    expect(screen.getByText("The record's fields are populated; the queue moves on to the next record.")).toBeInTheDocument();
    // The title carries its full text as a tooltip for when the running
    // node's duration/stamp squeeze it into ellipsis.
    expect(screen.getByTitle("Parse spreadsheet")).toBeInTheDocument();
    expect(screen.getByTitle("Record complete → next record")).toBeInTheDocument();
  });

  it("auto-expands the in-progress node and auto-closes it when done, unless the user expanded it", async () => {
    const user = userEvent.setup();
    const progress = { r1: { step: 1, total: 4, stage: "analysis", stages: ["analysis", "validation"] } };
    const activeProps = {
      rows: [row("r1", { status: "processing" })],
      catalogueProgress: progress,
      events: [ev(BUSY_ANALYSIS)],
      settings: settings(FIELDS),
      queueRunning: true,
    };
    const { rerender } = render(<PipelineFlow {...activeProps} />);
    // In progress: the analysis card is open without any click.
    expect(screen.getByText("POST")).toBeInTheDocument();

    // The user manually expands the auto-opened node further (toggling marks
    // it touched and closes it).
    await user.click(screen.getByText("Call 1 (AI) · Analyse artefact"));
    expect(screen.queryByText("POST")).not.toBeInTheDocument();

    // User re-opens it, then the run completes: their explicit choice sticks.
    await user.click(screen.getByText("Call 1 (AI) · Analyse artefact"));
    expect(screen.getByText("POST")).toBeInTheDocument();
    rerender(
      <PipelineFlow
        {...activeProps}
        rows={[row("r1", { status: "done" })]}
        catalogueProgress={{}}
        events={[ev(BUSY_ANALYSIS), ev(DONE_ANALYSIS), ev({ label: "Populated into cataloguing fields", rowId: "row-r1", detail: "1 field", verbose: { record: { Material: "x (9%)" } } })]}
      />
    );
    expect(screen.getByText("POST")).toBeInTheDocument();

    // Untouched nodes follow the auto rule: a fresh done record is closed.
    cleanup();
    render(
      <PipelineFlow
        rows={[row("r1", { status: "done" })]}
        catalogueProgress={{}}
        events={[ev(BUSY_ANALYSIS), ev(DONE_ANALYSIS)]}
        settings={settings(FIELDS)}
        queueRunning={false}
      />
    );
    expect(screen.queryByText("POST")).not.toBeInTheDocument();
  });

  it("isEffectivelyOpen: touched wins over the auto rule", () => {
    const node = { id: "analysis", state: "done" } as FlowNode;
    expect(isEffectivelyOpen(node, {}, {})).toBe(false); // auto: done → closed
    expect(isEffectivelyOpen({ ...node, state: "active" }, {}, {})).toBe(true); // auto: active → open
    expect(isEffectivelyOpen(node, { analysis: true }, { analysis: true })).toBe(true); // user opened
    expect(isEffectivelyOpen({ ...node, state: "active" }, { analysis: false }, { analysis: true })).toBe(false); // user closed, stays closed
  });
});
