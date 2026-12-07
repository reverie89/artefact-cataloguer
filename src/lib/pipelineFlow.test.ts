import { describe, expect, it } from "vitest";

import {
  callCardsForRow,
  deriveFlowChart,
  importBreakdown,
  isCallInFlight,
  liveElapsed,
  NODE_NAMES,
  parseRequestBody,
  parseLogTs,
  pickRecordUid,
  type FlowChart,
} from "./pipelineFlow";
import type { LogEvent } from "./logs";
import { _DEF } from "../app/defaults";
import type { ArtefactRow, CatalogueField, Settings } from "../app/types";

function settings(fields: CatalogueField[], overrides: Partial<Settings> = {}): Settings {
  return {
    ..._DEF(),
    fields,
    embeddingProviders: [{ id: "emb", name: "emb", baseUrl: "https://e.test", apiKey: "k", model: "e-1" }],
    activeEmbeddingProvider: "emb",
    ...overrides,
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
  verbose: {
    method: "POST",
    url: "https://p.test/v1/chat/completions",
    headers: [["Authorization", "Bearer ••••wxyz"]],
    body: { model: "gpt-4o", temperature: 0.2, messages: [{ role: "user", content: [{ type: "text", text: "catalogue this" }, { type: "image_url", image_url: { url: "data:image/png;base64,<redacted base64 image, 9 bytes>" } }] }] },
  },
};

const DONE_ANALYSIS: Partial<LogEvent> = {
  status: "ok",
  jobId: "ac-1",
  rowId: "row-r1",
  elapsedMs: 2300,
  verbose: { status: 200, description: "<image_description>bronze vessel</image_description>", model: "routed-4o" },
};

function fullInput(rows: ArtefactRow[], events: LogEvent[], settings_: Settings, uid?: string, over: Partial<Parameters<typeof deriveFlowChart>[0]> = {}) {
  return { rows, events, settings: settings_, queueRunning: false, uid, catalogueProgress: {}, ...over };
}

describe("parseLogTs / liveElapsed", () => {
  it("parses HH:MM:SS.mmm into ms-of-day", () => {
    expect(parseLogTs("01:02:03.004")).toBe((1 * 3600 + 2 * 60 + 3) * 1000 + 4);
  });
  it("computes forward elapsed and wraps at midnight", () => {
    const start = "23:59:58.000";
    expect(liveElapsed(parseLogTs("23:59:59.500"), start)).toBe(1500);
    expect(liveElapsed(parseLogTs("00:00:01.000"), start)).toBe(3000);
  });
});

describe("parseRequestBody", () => {
  it("lays out OpenAI messages: params without messages, turns with image chip", () => {
    const view = parseRequestBody(BUSY_ANALYSIS.verbose!.body);
    expect(view).not.toBeNull();
    expect(view!.params).toEqual([["model", "gpt-4o"], ["temperature", "0.2"]]);
    expect(view!.turns).toHaveLength(1);
    expect(view!.turns[0]).toMatchObject({ role: "user", text: "catalogue this", image: "image · png · redacted" });
  });
  it("lays out Gemini input steps", () => {
    const view = parseRequestBody({ model: "gemini", input: [{ type: "text", text: "hi" }, { type: "image", data: "x", mime_type: "image/jpeg" }] });
    // The image rides the same step's turn (it was sent within it).
    expect(view!.turns).toEqual([{ role: "user", text: "hi", image: "image · jpeg · redacted" }]);
  });
  it("lays out OpenAI embeddings bodies: string inputs as turns", () => {
    const view = parseRequestBody({ model: "e-1", input: ["bronze body", "lost-wax seam"] });
    expect(view!.params).toEqual([["model", "e-1"]]);
    expect(view!.turns).toEqual([
      { role: "user", text: "bronze body" },
      { role: "user", text: "lost-wax seam" },
    ]);
  });
  it("lays out the OpenAI multimodal image-embed input as a redacted chip", () => {
    const view = parseRequestBody({ model: "e-1", input: [{ content: [{ type: "image_url", image_url: { url: "<redacted base64 image, 9 bytes>" } }] }] });
    expect(view!.turns).toEqual([{ role: "user", text: "", image: "image · redacted" }]);
  });
  it("lays out Gemini embeddings bodies: text or inline_data parts per request", () => {
    const view = parseRequestBody({
      requests: [
        { model: "models/e-1", content: { parts: [{ text: "bronze" }] } },
        { model: "models/e-1", content: { parts: [{ inline_data: { mime_type: "image/png", data: "<redacted base64, 9 bytes>" } }] } },
      ],
    });
    expect(view!.params).toEqual([]);
    expect(view!.turns).toEqual([
      { role: "user", text: "bronze" },
      { role: "user", text: "", image: "image · png · redacted" },
    ]);
  });
  it("returns null for unknown bodies (custom templates, multipart strings)", () => {
    expect(parseRequestBody("multipart form description")).toBeNull();
    expect(parseRequestBody({ template: "x", image: "{{image}}" })).toBeNull();
  });
});

describe("callCardsForRow", () => {
  it("merges a call group's busy request + terminal response into one card", () => {
    const cards = callCardsForRow([ev(BUSY_ANALYSIS), ev(DONE_ANALYSIS)], "r1");
    const card = cards[1]![0];
    expect(card.endpoint).toBe("https://p.test/v1/chat/completions");
    expect(card.headers).toHaveLength(1);
    expect(card.httpStatus).toBe(200);
    expect(card.respondedModel).toBe("routed-4o");
    expect(card.output).toContain("<image_description>");
    expect(card.fail).toBe(false);
  });
  it("marks failed calls and skips other rows' events", () => {
    const cards = callCardsForRow(
      [ev(BUSY_ANALYSIS), ev({ ...DONE_ANALYSIS, status: "fail", verbose: { status: 500, error: "boom" } }), ev({ ...BUSY_ANALYSIS, jobId: "ac-9", rowId: "row-other" })],
      "r1"
    );
    expect(cards[1]).toHaveLength(1);
    expect(cards[1]![0].fail).toBe(true);
    expect(cards[1]![0].error).toBe("boom");
  });
  it("still builds the card after pushLog retro-resolves the busy event", () => {
    // Real-stream shape: when the terminal event lands, pushLog rewrites the
    // request event's status from "busy" to the terminal status. The card
    // must survive that resolution (regression: Call nodes used to become
    // un-expandable the moment they completed).
    const resolvedRequest = { ...BUSY_ANALYSIS, status: "ok" as const };
    const cards = callCardsForRow([ev(resolvedRequest), ev(DONE_ANALYSIS)], "r1");
    const card = cards[1]![0];
    expect(card.endpoint).toBe("https://p.test/v1/chat/completions");
    expect(card.respondedModel).toBe("routed-4o");
    expect(card.fail).toBe(false);
  });
});

describe("embedding call cards", () => {
  // Synced vocab sources so the retrieval stage is in-plan (mirrors the
  // PipelineFlow.test.tsx settings helper).
  function retrievalSettings(): Settings {
    const def = _DEF();
    return settings(FIELDS, {
      vocabSources: def.vocabSources.map((v) => ({ ...v, embedding: { ...v.embedding, status: "synced" as const } })),
    });
  }
  const BUSY_EMBED_TEXTS: Partial<LogEvent> = {
    status: "busy",
    jobId: "ac-3",
    rowId: "row-r1",
    label: "Embed Texts",
    verbose: { method: "POST", url: "https://e.test", headers: [["Authorization", "Bearer ••••k"]], body: { model: "e-1", input: ["bronze body", "lost-wax seam"] } },
  };
  const DONE_EMBED_TEXTS: Partial<LogEvent> = {
    status: "ok",
    jobId: "ac-3",
    rowId: "row-r1",
    elapsedMs: 310,
    verbose: { description: "2 vectors" },
  };

  it("slots the two embedding calls into the retrieval node with per-call titles", () => {
    const events = [
      ev(BUSY_EMBED_TEXTS),
      ev(DONE_EMBED_TEXTS),
      ev({ status: "busy", jobId: "ac-4", rowId: "row-r1", label: "Embed Image", verbose: { method: "POST", url: "https://e.test", body: { model: "e-1", input: [{ content: [{ type: "image_url", image_url: { url: "<redacted base64 image, 9 bytes>" } }] }] } } }),
      ev({ status: "fail", jobId: "ac-4", rowId: "row-r1", elapsedMs: 120, verbose: { error: "image embed request failed: boom" } }),
    ];
    const chart = deriveFlowChart(fullInput([row("r1", { status: "error", imagePath: "/tmp/a.png" })], events, retrievalSettings(), "r1"));
    const retrieval = chart.nodes.find((n) => n.id === "retrieval")!;
    expect(retrieval.state).toBe("fail"); // an embed failure hard-fails the row
    expect(retrieval.callCards).toHaveLength(2);
    expect(retrieval.callCards![0]).toMatchObject({ slot: 3, title: "Call 3 · component texts (batched)", output: "2 vectors" });
    expect(retrieval.callCards![1]).toMatchObject({ slot: 4, title: "Call 4 · artefact image", fail: true });
    expect(retrieval.callCards![1]!.error).toContain("boom");
  });

  it("treats an embedding terminal (no HTTP status, has duration) as done, not in flight", () => {
    const cards = callCardsForRow([ev(BUSY_EMBED_TEXTS), ev(DONE_EMBED_TEXTS)], "r1");
    expect(cards[3]).toHaveLength(1);
    expect(cards[3]![0].slot).toBe(3);
    expect(isCallInFlight(cards[3]![0])).toBe(false);
    expect(isCallInFlight({ ...cards[3]![0], elapsedMs: undefined })).toBe(true);
  });

  it("shows the Call 4 gap when the record has no image", () => {
    const chart = deriveFlowChart(fullInput([row("r1", { status: "done" })], [ev(BUSY_EMBED_TEXTS), ev(DONE_EMBED_TEXTS)], retrievalSettings(), "r1"));
    const retrieval = chart.nodes.find((n) => n.id === "retrieval")!;
    expect(retrieval.state).toBe("done");
    expect(retrieval.callCards).toHaveLength(1);
    expect(retrieval.subLine).toBe("Call 4 · skipped · no image");
  });
});

describe("retry: derivations scope to the latest run", () => {
  // Run 1: analysis failed → row failed. Run 2: the retry.
  const RUN1 = [
    ev(BUSY_ANALYSIS),
    ev({ ...DONE_ANALYSIS, status: "fail", verbose: { status: 500, error: "boom" } }),
    ev({ status: "fail", jobId: "row-r1", rowId: "row-r1", label: "Row failed", detail: "boom", elapsedMs: 4000, verbose: { error: "boom" } }),
  ];
  const RUN2_IN_FLIGHT = [
    ev({ status: "busy", jobId: "row-r1", rowId: "row-r1", label: "Now cataloguing", detail: "#00r1" }),
    ev({ ...BUSY_ANALYSIS, jobId: "ac-10" }),
  ];
  const RUN2_DONE = [
    ...RUN2_IN_FLIGHT,
    ev({ ...DONE_ANALYSIS, jobId: "ac-10", elapsedMs: 1800 }),
    ev({ status: "ok", jobId: "row-r1", rowId: "row-r1", label: "Populated into cataloguing fields", detail: "1 field", elapsedMs: 2500, verbose: { record: { Material: "jade (88%)" } } }),
  ];

  it("an old failed card cannot pin the retried run's node to fail", () => {
    const byId = (events: LogEvent[], status: ArtefactRow["status"]) =>
      Object.fromEntries(
        deriveFlowChart(fullInput([row("r1", { status })], [...RUN1, ...events], settings(FIELDS), "r1")).nodes.map((n) => [n.id, n])
      );
    // Run 2 in flight: the analysis node is active — not pinned fail by run 1.
    const inFlight = byId(RUN2_IN_FLIGHT, "processing");
    expect(inFlight.analysis.state).toBe("active");
    expect(inFlight.complete.state).toBe("idle");
    // Run 2 complete: done with the new run's duration, not run 1's.
    const done = byId(RUN2_DONE, "done");
    expect(done.analysis.state).toBe("done");
    expect(done.analysis.callCards).toHaveLength(1);
    expect(done.analysis.callCards![0]!.elapsedMs).toBe(1800);
    expect(done.complete.receipt).toEqual({ Material: "jade (88%)" });
    expect(done.complete.state).toBe("done");
  });

  it("callCardsForRow returns only the latest run's cards", () => {
    const cards = callCardsForRow([...RUN1, ...RUN2_DONE], "r1");
    expect(cards[1]).toHaveLength(1);
    expect(cards[1]![0].jobId).toBe("ac-10");
    expect(cards[1]![0].fail).toBe(false);
  });

  it("a finished run's terminal is the window's end — its own cards survive", () => {
    const cards = callCardsForRow([...RUN1, ...RUN2_DONE], "r1");
    expect(cards[1]![0].elapsedMs).toBe(1800);
    const chart = deriveFlowChart(fullInput([row("r1", { status: "done" })], [...RUN1, ...RUN2_DONE], settings(FIELDS), "r1"));
    expect(chart.rowElapsedMs).toBe(2500); // the latest run's terminal, not run 1's
  });

  it("the receipt fallback stays quiet while a retry runs, then serves terminal rows", () => {
    const staleAiRow = (status: ArtefactRow["status"]) =>
      row("r1", { status, ai: { Material: [{ value: "stale", similarity: 0.5 }] } } as Partial<ArtefactRow>);
    // Retry in flight: no Populated event in the run window and the row's old
    // AI results must not masquerade as the new run's receipt.
    const processing = deriveFlowChart(fullInput([staleAiRow("processing")], [...RUN1, ...RUN2_IN_FLIGHT], settings(FIELDS), "r1"));
    expect(processing.nodes.find((n) => n.id === "complete")!.receipt).toBeUndefined();
    // Terminal row whose events were evicted (empty stream): the fallback
    // still builds the receipt from the row's AI results.
    const evicted = deriveFlowChart(fullInput([staleAiRow("done")], [], settings(FIELDS), "r1"));
    expect(evicted.nodes.find((n) => n.id === "complete")!.receipt).toEqual({ Material: "stale (50%)" });
  });
});

describe("pickRecordUid", () => {
  it("prefers the progressing row, newest event first", () => {
    const rows = [row("r1"), row("r2")];
    const progress = { r1: { step: 1, total: 4, stage: "analysis", stages: ["analysis"] } };
    const events = [ev({ rowId: "row-r1" }), ev({ rowId: "row-r2" })];
    expect(pickRecordUid(rows, progress, events)).toBe("r1");
  });
  it("falls back to the last row-keyed event, then undefined", () => {
    const rows = [row("r1"), row("r2")];
    expect(pickRecordUid(rows, {}, [ev({ rowId: "row-r1" }), ev({ rowId: "row-r2" })])).toBe("r2");
    expect(pickRecordUid(rows, {}, [])).toBeUndefined();
  });
});

describe("importBreakdown", () => {
  it("parses file name, record count and discarded count", () => {
    const out = importBreakdown([ev({ label: "Imported 12 records", detail: "artefacts.xlsx · 3 discarded fields" }), ev({ label: "Imported 8 records", detail: "photos.xlsx" })]);
    expect(out).toEqual([
      { file: "artefacts.xlsx", records: 12, discarded: 3 },
      { file: "photos.xlsx", records: 8, discarded: 0 },
    ]);
  });
});

describe("deriveFlowChart", () => {
  it("renders a completed run: done nodes, receipt on the last node, warnings routed", () => {
    const events = [
      ev({ label: "Imported 2 records", detail: "artefacts.xlsx", status: "ok" }),
      ev(BUSY_ANALYSIS),
      ev(DONE_ANALYSIS),
      ev({ status: "busy", jobId: "ac-2", rowId: "row-r1", label: "Vocab Validation", verbose: { method: "POST", url: "https://p.test/v1/chat/completions", body: {} } }),
      ev({ status: "ok", jobId: "ac-2", rowId: "row-r1", elapsedMs: 1100, verbose: { status: 200, description: "<picks/>", model: "gpt-4o" } }),
      ev({ label: "field parse warnings", rowId: "row-r1", detail: "Component partition failed: x — falling back; Material: no candidates matched after validation" }),
      ev({ label: "Populated into cataloguing fields", rowId: "row-r1", detail: "2 fields", verbose: { record: { Material: "bronze (92%)", Provenance: "Unknown" } } }),
    ];
    const chart = deriveFlowChart(fullInput([row("r1", { status: "done" })], events, settings(FIELDS), "r1"));
    expect(chart.recordIndex).toBe(1);
    expect(chart.failed).toBe(false);
    const byId = Object.fromEntries(chart.nodes.map((n) => [n.id, n]));
    expect(byId.import.state).toBe("done");
    expect(byId.import.contextLine).toBe("1 files · 1 records");
    expect(byId.analysis.state).toBe("done");
    expect(byId.analysis.contextLine).toBeUndefined(); // call nodes carry no endpoint line
    expect(byId.parse.contextLine).toBe("2 fields extracted · 1 forwarded · 1 held verbatim");
    expect(byId.partition.state).toBe("skipped");
    expect(byId.partition.warnings).toEqual(["Component partition failed: x — falling back"]);
    expect(byId.validation.state).toBe("done");
    expect(byId.validation.warnings).toEqual(["Material: no candidates matched after validation"]);
    expect(byId.complete.receipt).toEqual({ Material: "bronze (92%)", Provenance: "Unknown" });
    expect(byId.complete.subLine).toBe("all records processed");
    expect(byId.import.stamp).toBe(true); // the stamp's one stable home: the Parse node
  });

  it("marks the in-flight stage active and puts the stamp there", () => {
    const progress = { r1: { step: 3, total: 4, stage: "retrieval", stages: ["analysis", "retrieval", "validation"] } };
    const chart = deriveFlowChart(fullInput([row("r1", { status: "processing" })], [], settings(FIELDS), "r1", { catalogueProgress: progress, queueRunning: true }));
    const byId = Object.fromEntries(chart.nodes.map((n) => [n.id, n]));
    expect(byId.analysis.state).toBe("done"); // plan position 0 < retrieval's 1
    expect(byId.retrieval.state).toBe("active");
    expect(byId.import.stamp).toBe(true); // stamp stays on Parse, not the active node
    expect(byId.validation.state).toBe("idle");
    expect(byId.complete.state).toBe("idle"); // the populate moment is instantaneous — no shimmer
  });

  it("keeps the parse node idle while the analysis call is in flight", () => {
    const progress = { r1: { step: 1, total: 4, stage: "analysis", stages: ["analysis"] } };
    const chart = deriveFlowChart(fullInput([row("r1", { status: "processing" })], [ev({ ...BUSY_ANALYSIS })], settings(FIELDS), "r1", { catalogueProgress: progress }));
    const byId = Object.fromEntries(chart.nodes.map((n) => [n.id, n]));
    expect(byId.analysis.state).toBe("active");
    expect(byId.parse.state).toBe("idle");
    expect(byId.parse.contextLine).toBeUndefined();
  });

  it("marks the parse node active during the parse progress tick", () => {
    // Rust emits a `parse` stage event for the millisecond the reply is being
    // read; the tab mirrors the row counter's walk.
    const progress = { r1: { step: 2, total: 4, stage: "parse", stages: ["analysis"] } };
    const chart = deriveFlowChart(fullInput([row("r1", { status: "processing" })], [], settings(FIELDS), "r1", { catalogueProgress: progress }));
    const byId = Object.fromEntries(chart.nodes.map((n) => [n.id, n]));
    expect(byId.parse.state).toBe("active");
  });

  it("names every stage id Rust's node plan can emit", () => {
    // The shared label vocabulary: its keys are exactly the stage ids the
    // Rust pipeline can put in a progress event (ai.rs stage_plan + parse).
    expect(Object.keys(NODE_NAMES).sort()).toEqual(["analysis", "parse", "partition", "retrieval", "validation"]);
  });

  it("shows skipped reasons from the mirrored plan gates and the failed flag", () => {
    const s = settings(FIELDS, { activeEmbeddingProvider: undefined });
    const chart: FlowChart = deriveFlowChart(fullInput([row("r1", { status: "error" })], [], s, "r1"));
    const byId = Object.fromEntries(chart.nodes.map((n) => [n.id, n]));
    expect(byId.partition.state).toBe("skipped");
    expect(byId.partition.contextLine).toBe("Call 2 · skipped · no multi-component fields");
    expect(byId.retrieval.contextLine).toBe("Call 3–4 · skipped · no vocab fields or no embedding provider");
    expect(byId.validation.contextLine).toBe("Call 5 · skipped · no vocab fields or no embedding provider");
    expect(chart.failed).toBe(true);
  });

  it("renders the next-up line from the drainer's ticket order", () => {
    const rows = [row("r1", { status: "done", queueTicket: 1 }), row("r2", { status: "queued", queueTicket: 2 })];
    const events = [ev({ label: "Populated into cataloguing fields", rowId: "row-r1", verbose: { record: { Material: "x" } } })];
    const chart = deriveFlowChart(fullInput(rows, events, settings(FIELDS), "r1", { queueRunning: true }));
    const complete = chart.nodes.find((n) => n.id === "complete")!;
    expect(complete.subLine).toBe("next: #00r2 · artefacts.xlsx");
  });
});
