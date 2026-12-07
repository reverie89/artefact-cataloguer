// Derives the Logs drawer's Pipeline tab flow chart from app state + the log
// stream. Pure: no React, no store access — the component feeds
// (rows, catalogueProgress, events, settings, queueRunning, uid) in and
// renders the returned descriptors. The stage identity comes from Rust
// (`ac-catalogue-progress` now carries the run's `stage_plan` sequence), so
// this module never re-implements the plan gates — it mirrors them only for
// the pre-run "skipped" display, where no progress event has arrived yet.

import { formatPercent } from "./utils";
import { logRowKey, type LogEvent } from "./logs";
import { activeEmbeddingProvider, vocabSourceIdsForRetrieval } from "./ai";
import { rowLabel } from "../app/actions";
import type { ArtefactRow, CatalogueField, Settings } from "../app/types";

export type FlowNodeState = "idle" | "active" | "done" | "fail" | "skipped" | "cancelled";

/** Canonical provider-call slots — fixed positions so an intentionally-off
 *  call shows as a numbered gap ("Call 2 · skipped") rather than vanishing.
 *  One global numbering mirroring the Rust call plan's execution order
 *  (`ai::call_plan`): analysis=1, partition=2, embed texts=3, embed image=4,
 *  validation=5. The AI/embedding kind split lives in the node titles below —
 *  one authority per answer. (The results row's progress counter walks the
 *  folded node sequence instead, per `ai::node_plan`.) */
export type CallSlot = 1 | 2 | 3 | 4 | 5;

/** The Rust call labels (`do_completion` for chat, `EmbedCallLogger` for the
 *  embeddings transport) mapped to their slot. The busy (postSent) event
 *  carries the label. */
const CALL_SLOT_BY_LABEL: Record<string, CallSlot> = {
  "Artefact Analysis": 1,
  "Component Partition": 2,
  "Embed Texts": 3,
  "Embed Image": 4,
  "Vocab Validation": 5,
};

/** One AI call's merged request + response for the call card. */
export interface CallCardData {
  /** Per-call group id (`ac-N`) — the log stream's busy-resolution key. */
  jobId: string;
  /** The call's canonical slot number. */
  slot: CallSlot;
  label: string;
  /** Title row shown inside the card; only the retrieval node's two embed
   *  cards need one — the AI nodes' headers already carry their call number. */
  title?: string;
  method?: string;
  endpoint?: string;
  headers?: [string, string][];
  body?: unknown;
  httpStatus?: number;
  elapsedMs?: number;
  /** The model that actually answered (response `model` field). */
  respondedModel?: string;
  /** Raw model output on success, raw body/error on parse failure. */
  output?: string;
  error?: string;
  fail: boolean;
  /** The in-flight event's wall-clock stamp — the live stopwatch's start. */
  busyTs?: string;
}

/** A call whose terminal event hasn't landed: no HTTP status (embeddings
 *  terminals carry none — their transport errors on anything non-2xx), no
 *  error, and no duration (every terminal event carries one). */
export function isCallInFlight(card: CallCardData): boolean {
  return card.httpStatus === undefined && !card.error && card.elapsedMs === undefined;
}

/** A chat body laid out for the card: top-level params + the turns as sent. */
export interface RequestBodyView {
  params: [string, string][];
  turns: { role: string; text: string; image?: string }[];
}

/** One configured field's route through the pipeline (node 3's list). */
export interface FieldDisposition {
  name: string;
  kind: "vocab" | "open";
}

export interface FlowNode {
  id: "import" | "analysis" | "parse" | "partition" | "retrieval" | "validation" | "complete";
  callSlot?: CallSlot;
  title: string;
  tooltip: string;
  state: FlowNodeState;
  /** Muted fact line under the title; call nodes have none (the card's
   *  header row would duplicate it). */
  contextLine?: string;
  /** Second muted line (node 7: next-up record / drained note). */
  subLine?: string;
  callCards?: CallCardData[];
  fieldDispositions?: FieldDisposition[];
  /** Import node: per-file breakdown from the stream's import events. */
  fileBreakdown?: { file: string; records: number; discarded: number }[];
  /** Retrieval node: the stage's sub-steps, shown when it is in the plan. */
  retrievalSteps?: string[];
  /** Retrieval node at completion: matched vocab field → display value. */
  matchedFields?: { name: string; value: string }[];
  /** Node 7 only: populated field → display string ("value (97%)"). */
  receipt?: Record<string, string>;
  /** Judge/gating warnings routed to this node (from the merged
   *  "field parse warnings" row event). */
  warnings?: string[];
  /** Whether the provenance stamp rides this node's title row. */
  stamp: boolean;
}

export interface FlowChart {
  nodes: FlowNode[];
  /** 1-based position of the viewed record in `rows` (0 = none). */
  recordIndex: number;
  recordCount: number;
  rowLabel?: string;
  sourceName?: string;
  /** True when the viewed row ended in `error` — drives the pager's `*`. */
  failed: boolean;
  /** Total wall time of the row's run, from its terminal event. */
  rowElapsedMs?: number;
}

export interface FlowInput {
  rows: ArtefactRow[];
  catalogueProgress: Record<string, { step: number; total: number; stage: string; stages: string[] }>;
  events: LogEvent[];
  settings: Settings;
  queueRunning: boolean;
  /** The record to render; undefined = nothing viewed yet (all idle). */
  uid?: string;
}

const TOOLTIPS = {
  import: "Validates the .xlsx and loads its rows into the app as records.",
  analysis: "Sends the record's image and columns to the vision model and waits for its XML reply.",
  parse: "Reads the model's XML: free-text fields are kept verbatim; vocab fields go on to matching.",
  partition: "A second AI call names the distinct parts of multi-part fields (e.g. 'bronze; lost-wax' → two).",
  retrieval: "Embeds each field value and searches your vocabulary sources for the closest terms.",
  validation: "The model takes a second look and picks the best vocab term per field from the shortlist.",
  complete: "The record's fields are populated; the queue moves on to the next record.",
} as const;

/** Run-node display names for the five nodes a record's run walks through —
 *  the one naming authority shared by the Pipeline tab's node titles and the
 *  results row's progress counter. */
export const NODE_NAMES = {
  analysis: "Analyse artefact",
  parse: "Parse model reply",
  partition: "Partition components (judge)",
  retrieval: "Match vocabulary",
  validation: "Validate candidates (judge)",
} as const;

const TITLES = {
  import: "Parse spreadsheet",
  analysis: `Call 1 (AI) · ${NODE_NAMES.analysis}`,
  parse: NODE_NAMES.parse,
  partition: `Call 2 (AI) · ${NODE_NAMES.partition}`,
  retrieval: `Call 3–4 (Embedding) · ${NODE_NAMES.retrieval}`,
  validation: `Call 5 (AI) · ${NODE_NAMES.validation}`,
  complete: "Record complete → next record",
} as const;

/** Parse a log `HH:MM:SS.mmm` stamp into milliseconds-of-day. */
export function parseLogTs(ts: string): number {
  const m = /^(\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(ts);
  if (!m) return 0;
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4];
}

/** Elapsed milliseconds for an in-flight call, from its start stamp to
 *  `nowMs` (ms-of-day). Midnight wrap clamps to the forward difference. */
export function liveElapsed(nowMs: number, startTs: string): number {
  const start = parseLogTs(startTs);
  const diff = nowMs - start;
  return diff >= 0 ? diff : diff + 24 * 60 * 60 * 1000;
}

/** Lay out a redacted chat/embeddings body for the call card: the known
 *  shapes (OpenAI/Anthropic `messages`, Gemini chat `input`, OpenAI
 *  embeddings `input`, Gemini embeddings `requests`) become params + turns;
 *  anything else (custom templates, multipart description strings) returns
 *  null so the card falls back to a pretty-printed JSON dump. */
export function parseRequestBody(body: unknown): RequestBodyView | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const params: [string, string][] = [];
  for (const [k, v] of Object.entries(b)) {
    if (k === "messages" || k === "input" || k === "requests") continue;
    params.push([k, typeof v === "string" ? v : JSON.stringify(v)]);
  }
  const turns: RequestBodyView["turns"] = [];
  const pushText = (role: string, text: unknown, image?: string) => {
    if (typeof text === "string" && text) {
      turns.push({ role, text, ...(image ? { image } : {}) });
      return;
    }
    // An image block belongs to the message it was sent in — attach it to
    // the role's last turn when present, else stand alone.
    const last = [...turns].reverse().find((t) => t.role === role && !t.image);
    if (last && image) last.image = image;
    else if (image) turns.push({ role, text: "", image });
  };
  // A chat-completions content block: inline text, or an image rendered as a
  // compact chip (the Rust redaction has already collapsed the bytes).
  const pushBlock = (role: string, block: unknown) => {
    if (!block || typeof block !== "object") return;
    const bl = block as Record<string, unknown>;
    if (bl.type === "text" && typeof bl.text === "string") pushText(role, bl.text);
    else if (bl.type === "image_url" || bl.type === "image") pushText(role, "", imageChip(bl));
  };
  if (Array.isArray(b.messages)) {
    for (const m of b.messages) {
      if (!m || typeof m !== "object") continue;
      const role = typeof (m as Record<string, unknown>).role === "string" ? (m as Record<string, unknown>).role as string : "user";
      const content = (m as Record<string, unknown>).content;
      if (typeof content === "string") {
        pushText(role, content);
      } else if (Array.isArray(content)) {
        for (const block of content) pushBlock(role, block);
      }
    }
    return { params, turns };
  }
  // Gemini embeddings body: one request per input, parts of text or
  // inline_data image. Each request is one self-contained input → one turn;
  // image attachment never crosses requests.
  if (Array.isArray(b.requests)) {
    for (const r of b.requests) {
      if (!r || typeof r !== "object") continue;
      const content = (r as Record<string, unknown>).content;
      const parts =
        content && typeof content === "object" && Array.isArray((content as Record<string, unknown>).parts)
          ? ((content as Record<string, unknown>).parts as unknown[])
          : [];
      const texts: string[] = [];
      let image: string | undefined;
      for (const p of parts) {
        if (!p || typeof p !== "object") continue;
        const part = p as Record<string, unknown>;
        if (typeof part.text === "string") texts.push(part.text);
        else if (part.inline_data && !image) image = imageChip(part.inline_data as Record<string, unknown>);
      }
      if (texts.length > 0 || image) {
        turns.push({ role: "user", text: texts.join("\n"), ...(image ? { image } : {}) });
      }
    }
    return { params, turns };
  }
  if (Array.isArray(b.input)) {
    for (const step of b.input) {
      // OpenAI embeddings text input: a plain string per input.
      if (typeof step === "string") {
        pushText("user", step);
        continue;
      }
      if (!step || typeof step !== "object") continue;
      const s = step as Record<string, unknown>;
      // OpenAI multimodal image input: a message-object with a content array.
      if (Array.isArray(s.content)) {
        for (const block of s.content) pushBlock("user", block);
        continue;
      }
      if (s.type === "text" && typeof s.text === "string") pushText("user", s.text);
      else if (s.type === "image") pushText("user", "", imageChip(s));
    }
    return { params, turns };
  }
  return null;
}

/** Compact chip label from an image block: mime when the shape carries one,
 *  else the Rust redaction marker itself. */
function imageChip(block: Record<string, unknown>): string {
  const inner = (block.image_url ?? {}) as Record<string, unknown>;
  const url = (typeof block.url === "string" && block.url) || (typeof inner.url === "string" && inner.url) || "";
  const mime =
    (typeof block.mime_type === "string" && block.mime_type) ||
    (typeof block.media_type === "string" && block.media_type) ||
    (url.startsWith("data:") ? url.slice(5, url.indexOf(";")) : "") ||
    "";
  const ext = mime.split("/")[1];
  return ext ? `image · ${ext} · redacted` : "image · redacted";
}

/** The row events that delimit one catalogue run — one emitted per `runRow`
 *  exit, whatever way it ends (see `actions.ts`). Everything a chart shows
 *  about a record belongs to exactly one run. */
const ROW_TERMINAL_LABELS = new Set(["Populated into cataloguing fields", "Row failed", "Row cancelled"]);

/** The events of the row's most recent run. Retry (and re-run) events
 *  accumulate in the stream under the same `rowId`, so derivations must scope
 *  to one run or the previous run's cards/receipt/warnings bleed into the
 *  current view. The row's terminal events delimit runs: when the last
 *  terminal is also the row's last event, the run has ended and the window is
 *  everything since the previous terminal through it; otherwise a newer run
 *  is in flight and the window is everything after the last terminal. With no
 *  terminal yet, the row's whole history is its (first) run. */
function rowRunWindow(events: LogEvent[], uid: string): LogEvent[] {
  const rowKey = `row-${uid}`;
  const rowEvents: { e: LogEvent; i: number }[] = [];
  const terminals: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (logRowKey(events[i]) !== rowKey) continue;
    rowEvents.push({ e: events[i], i });
    if (ROW_TERMINAL_LABELS.has(events[i].label)) terminals.push(rowEvents.length - 1);
  }
  if (terminals.length === 0) return rowEvents.map(({ e }) => e);
  const last = terminals[terminals.length - 1];
  // Run ended iff its terminal is the row's last event; then the window is
  // this run (since the previous terminal), else the in-flight run after it.
  const startIdx = rowEvents.length - 1 === last ? terminals[terminals.length - 2] ?? -1 : last;
  return rowEvents.slice(startIdx + 1).map(({ e }) => e);
}

/** Group one record's AI-call events into per-slot call cards, scoped to the
 *  record's most recent run (see `rowRunWindow` — without the window, a
 *  retried record accumulates one card per run and an old failed card pins
 *  the node to `fail`). Call events carry `jobId = ac-N` (per-call group) and
 *  `rowId = row-<uid>`; the request event holds the envelope + label, the
 *  terminal one the outcome. The request event is selected by its envelope
 *  (`verbose.method`), NOT by `status === "busy"`: `pushLog` retro-resolves a
 *  call's busy event to the terminal status once the call completes, and that
 *  resolved event must still build the card. */
export function callCardsForRow(events: LogEvent[], uid: string): Partial<Record<CallSlot, CallCardData[]>> {
  const bySlot: Partial<Record<CallSlot, CallCardData[]>> = {};
  const groups = new Map<string, LogEvent[]>();
  for (const e of rowRunWindow(events, uid)) {
    if (!e.jobId?.startsWith("ac-")) continue;
    const list = groups.get(e.jobId) ?? [];
    list.push(e);
    groups.set(e.jobId, list);
  }
  for (const [jobId, list] of groups) {
    const request = list.find((e) => e.verbose?.method);
    const label = request?.label ?? "";
    const slot = CALL_SLOT_BY_LABEL[label];
    if (!slot) continue;
    // Events are chronological; the group's last event is the terminal one
    // (absent while the call is in flight).
    const terminal = list.length > 1 ? list[list.length - 1] : undefined;
    (bySlot[slot] ??= []).push({
      jobId,
      slot,
      label,
      method: request?.verbose?.method,
      endpoint: request?.verbose?.url,
      headers: request?.verbose?.headers,
      body: request?.verbose?.body,
      busyTs: request?.ts,
      httpStatus: terminal?.verbose?.status,
      elapsedMs: terminal?.elapsedMs,
      respondedModel: terminal?.verbose?.model,
      output: terminal?.verbose?.description,
      error: terminal?.verbose?.error,
      fail: terminal?.status === "fail",
    });
  }
  return bySlot;
}

/** State of a call node from its cards: any failure wins, then an in-flight
 *  call, then success. */
function callNodeState(cards: CallCardData[] | undefined): FlowNodeState | undefined {
  if (!cards?.length) return undefined;
  if (cards.some((c) => c.fail)) return "fail";
  if (cards.some(isCallInFlight)) return "active";
  return "done";
}

/** The record the chart shows while auto-following: a row with live
 *  `catalogueProgress` (the one with the newest row event wins if several
 *  manual runs overlap), else the row owning the stream's last row-keyed
 *  event, else nothing. */
export function pickRecordUid(
  rows: ArtefactRow[],
  catalogueProgress: FlowInput["catalogueProgress"],
  events: LogEvent[]
): string | undefined {
  const progressing = rows.filter((r) => catalogueProgress[r.uid]);
  if (progressing.length > 0) {
    // Newest-first: the first progressing row that owns a stream event wins;
    // only when none has an event yet (progress beat the log to the UI) do we
    // fall back to list order.
    for (let i = events.length - 1; i >= 0; i--) {
      const key = logRowKey(events[i]);
      const uid = key?.startsWith("row-") ? key.slice(4) : undefined;
      if (uid && catalogueProgress[uid]) return uid;
    }
    return progressing[0].uid;
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const key = logRowKey(events[i]);
    if (key?.startsWith("row-")) return key.slice(4);
  }
  return undefined;
}

/** The row's merged "field parse warnings" lines of its latest run, split on
 *  the Rust join separator ("; ") — partition lines route to node 4, the rest
 *  to node 6. */
function rowWarnings(events: LogEvent[], uid: string): string[] {
  const ev = rowRunWindow(events, uid)
    .reverse()
    .find((e) => e.label === "field parse warnings");
  return ev?.detail ? ev.detail.split("; ").filter(Boolean) : [];
}

/** One field's recorded picks as a receipt string: value plus a similarity
 *  percentage when present, ` · `-joined. Shared by the pipeline receipt and
 *  the run's verbose log record. */
export function formatPicks(
  sugs: { value: string; similarity?: number | null; picked?: boolean }[] | undefined
): string {
  return (sugs ?? [])
    .filter((s) => s.picked !== false)
    .map((s) => `${s.value}${s.similarity != null ? ` (${formatPercent(s.similarity)})` : ""}`)
    .join(" · ");
}

/** Node 7's receipt: prefer the latest run's terminal "Populated" event's
 *  captured per-field strings; fall back to building them from the row's AI
 *  results — but only once the row has reached a terminal status, so a retry
 *  in flight never shows the previous run's values. */
function populatedReceipt(row: ArtefactRow, events: LogEvent[]): Record<string, string> {
  const ev = rowRunWindow(events, row.uid)
    .reverse()
    .find((e) => e.label === "Populated into cataloguing fields");
  if (ev?.verbose?.record && Object.keys(ev.verbose.record).length > 0) return ev.verbose.record;
  const terminal = row.status === "done" || row.status === "error" || row.status === "cancelled";
  if (!terminal) return {};
  const ai = (row as ArtefactRow & { ai?: Record<string, { value: string; similarity?: number; picked?: boolean }[]> }).ai;
  if (!ai) return {};
  return Object.fromEntries(Object.entries(ai).map(([k, v]) => [k, formatPicks(v)]));
}

/** Import node's per-file breakdown from the stream's "Imported N records"
 *  ok events (detail = "<file>[ · n discarded field(s)]"). */
export function importBreakdown(events: LogEvent[]): { file: string; records: number; discarded: number }[] {
  const out: { file: string; records: number; discarded: number }[] = [];
  for (const e of events) {
    const m = /^Imported (\d+) records?$/.exec(e.label);
    if (!m || e.status !== "ok") continue;
    const file = e.detail?.split(" · ")[0] ?? "";
    out.push({ file, records: +m[1], discarded: /(\d+) discarded/.exec(e.detail ?? "")?.[1] ? +(/(\d+) discarded/.exec(e.detail ?? "")![1]) : 0 });
  }
  return out;
}

function planStages(settings: Settings): string[] {
  const fields = settings.fields;
  const hasMulti = fields.some((f) => f.type === "vocab" && f.maxComponents !== 1);
  const hasVocab = fields.some((f) => f.type === "vocab" && vocabSourceIdsForRetrieval(f, settings).length > 0);
  const hasEmb = Boolean(activeEmbeddingProvider(settings));
  const stages = ["analysis"];
  if (hasMulti) stages.push("partition");
  if (hasVocab && hasEmb) stages.push("retrieval");
  if (hasVocab && hasEmb) stages.push("validation");
  return stages;
}

/** Mirror of the stage_plan gates for a node's "not in plan" reason. Only
 *  consulted when the authoritative plan (progress.stages) also lacks the
 *  stage — a run whose Rust plan includes it is never "skipped". */
function skipReason(nodeId: FlowNode["id"], stages: string[], settings: Settings): string | undefined {
  const map: Partial<Record<FlowNode["id"], string>> = {
    partition: "partition",
    retrieval: "retrieval",
    validation: "validation",
  };
  const stage = map[nodeId];
  if (!stage || stages.includes(stage)) return undefined;
  if (stage === "partition") return "Call 2 · skipped · no multi-component fields";
  const hasVocab = settings.fields.some((f) => f.type === "vocab" && vocabSourceIdsForRetrieval(f, settings).length > 0);
  if (stage === "retrieval") {
    return hasVocab
      ? "Call 3–4 · skipped · no embedding provider"
      : "Call 3–4 · skipped · no vocab fields or no embedding provider";
  }
  return hasVocab
    ? "Call 5 · skipped · no embedding provider or no candidates"
    : "Call 5 · skipped · no vocab fields or no embedding provider";
}

/** Derive the full chart for one viewed record. */
export function deriveFlowChart(input: FlowInput): FlowChart {
  const { rows, catalogueProgress, events, settings, queueRunning } = input;
  const recordCount = rows.length;
  const idx = input.uid ? rows.findIndex((r) => r.uid === input.uid) : -1;
  const row = idx >= 0 ? rows[idx] : undefined;
  const base: FlowChart = {
    nodes: [],
    recordIndex: idx + 1,
    recordCount,
    rowLabel: row ? rowLabel(row, idx) : undefined,
    sourceName: row?.sourceName,
    failed: row?.status === "error",
  };
  if (!row) return base;

  const progress = catalogueProgress[row.uid];
  const stages = progress?.stages ?? planStages(settings);
  const stagePos = (s: string) => stages.indexOf(s);
  const curStage = progress ? stagePos(progress.stage) : -1;
  const posState = (s: string): FlowNodeState => {
    if (!stages.includes(s)) return "skipped";
    if (row.status === "cancelled") return "cancelled";
    if (row.status === "done" || row.status === "error") return "done";
    if (curStage < 0) return "idle";
    const p = stagePos(s);
    if (p < curStage) return "done";
    if (p === curStage) return "active";
    return "idle";
  };

  const cards = callCardsForRow(events, row.uid);
  const warnings = rowWarnings(events, row.uid);
  const dispositions: FieldDisposition[] = settings.fields.map((f: CatalogueField) => ({ name: f.name, kind: f.type }));
  const vocabCount = dispositions.filter((d) => d.kind === "vocab").length;
  const heldCount = dispositions.length - vocabCount;
  const receipt = populatedReceipt(row, events);
  const receiptCount = Object.keys(receipt).length;
  // Matched vocab fields: receipt entries carrying a similarity percentage
  // (open fields are taken verbatim and never carry one).
  const matchedFields = Object.entries(receipt)
    .filter(([, v]) => /\(\d+%\)/.test(v))
    .map(([name, value]) => ({ name, value }));
  const bestPct = matchedFields.reduce((best, f) => Math.max(best, Number(/\((\d+)%\)/.exec(f.value)?.[1] ?? 0)), 0);
  const RETRIEVAL_STEPS = [
    "embed_texts — one batched call for every component text",
    "embed_image — always; retries once, then the row fails",
    "search_similar — per component per source (LanceDB cosine)",
    "fuse_by_max_cosine — merge across sources + text/image",
  ];

  // Node 7's sub-line: the drainer's next ticket while the queue runs, a
  // waiting count when idle, and the drained note once nothing remains.
  const remaining = rows
    .filter((r) => r.status === "ready" || r.status === "queued")
    .sort((a, b) => (a.queueTicket ?? Infinity) - (b.queueTicket ?? Infinity));
  const next = remaining[0];
  const nextLine = !next
    ? "all records processed"
    : queueRunning
      ? `next: ${rowLabel(next, rows.indexOf(next))} · ${next.sourceName}`
      : `${remaining.length} record${remaining.length === 1 ? "" : "s"} waiting`;

  const breakdown = importBreakdown(events);
  const importLine =
    breakdown.length > 0
      ? `${new Set(breakdown.map((b) => b.file)).size} files · ${recordCount} records`
      : undefined;

  const analysisState = callNodeState(cards[1]) ?? posState("analysis");

  // The retrieval node hosts both embedding calls; each card carries its own
  // call number + role under the node header. The image embed is gated on an
  // image being present — without one, its slot shows as a numbered gap.
  const retrievalCards = [...(cards[3] ?? []), ...(cards[4] ?? [])].map((c) => ({
    ...c,
    title: `Call ${c.slot} · ${c.slot === 3 ? "component texts (batched)" : "artefact image"}`,
  }));
  const retrievalSkip = skipReason("retrieval", stages, settings);
  const retrievalState =
    callNodeState(retrievalCards) ?? (progress?.stage === "retrieval" ? "active" : posState("retrieval"));

  const nodes: FlowNode[] = [
    {
      id: "import",
      title: TITLES.import,
      tooltip: TOOLTIPS.import,
      state: rows.length > 0 ? "done" : "idle",
      contextLine: importLine,
      fileBreakdown: breakdown.length > 0 ? breakdown : undefined,
      // The stamp is the viewed record's identity — one stable home on the
      // Parse node for every record, not a moving marker.
      stamp: true,
    },
    {
      id: "analysis",
      callSlot: 1,
      title: TITLES.analysis,
      tooltip: TOOLTIPS.analysis,
      state: analysisState,
      callCards: cards[1],
      stamp: false,
    },
    {
      id: "parse",
      title: TITLES.parse,
      tooltip: TOOLTIPS.parse,
      // Nothing parses until the reply lands: idle while Call 1 is in
      // flight, active during the (millisecond) parse tick — which the
      // progress event names directly — then done once parsing completes
      // (parsing runs synchronously with the terminal event's arrival).
      state:
        analysisState === "fail"
          ? "fail"
          : progress?.stage === "parse"
            ? "active"
            : analysisState === "active"
              ? "idle"
              : analysisState,
      contextLine:
        analysisState === "done"
          ? `${receiptCount || settings.fields.length} fields extracted · ${vocabCount} forwarded · ${heldCount} held verbatim`
          : undefined,
      fieldDispositions: dispositions,
      stamp: false,
    },
    {
      id: "partition",
      callSlot: 2,
      title: TITLES.partition,
      tooltip: TOOLTIPS.partition,
      state: callNodeState(cards[2]) ?? posState("partition"),
      contextLine: skipReason("partition", stages, settings),
      callCards: cards[2],
      warnings: warnings.filter((w) => w.startsWith("Component partition")),
      stamp: false,
    },
    {
      id: "retrieval",
      title: TITLES.retrieval,
      tooltip: TOOLTIPS.retrieval,
      state: retrievalState,
      contextLine: retrievalSkip ?? (
        retrievalState === "active"
          ? "searching…"
          : matchedFields.length > 0
            ? `${matchedFields.length} field${matchedFields.length === 1 ? "" : "s"} matched · best ${bestPct}%`
            : undefined
      ),
      subLine: !retrievalSkip && !row.imagePath ? "Call 4 · skipped · no image" : undefined,
      retrievalSteps: retrievalSkip ? undefined : RETRIEVAL_STEPS,
      matchedFields: !retrievalSkip && matchedFields.length > 0 ? matchedFields : undefined,
      callCards: retrievalCards.length > 0 ? retrievalCards : undefined,
      stamp: false,
    },
    {
      id: "validation",
      callSlot: 5,
      title: TITLES.validation,
      tooltip: TOOLTIPS.validation,
      state: callNodeState(cards[5]) ?? posState("validation"),
      contextLine: skipReason("validation", stages, settings),
      callCards: cards[5],
      warnings: warnings.filter((w) => !w.startsWith("Component partition")),
      stamp: false,
    },
    {
      id: "complete",
      title: TITLES.complete,
      tooltip: TOOLTIPS.complete,
      // No active phase: the populate moment is instantaneous (the terminal
      // event and the row's `done` status land together), so an active state
      // would just shimmer for the whole run. The current stage's node
      // carries the in-progress cue instead.
      state:
        row.status === "done"
          ? "done"
          : row.status === "error"
            ? "fail"
            : row.status === "cancelled"
              ? "cancelled"
              : "idle",
      contextLine: receiptCount > 0 ? `${receiptCount} fields populated` : undefined,
      subLine: row.status === "done" || row.status === "error" ? nextLine : undefined,
      receipt: receiptCount > 0 ? receipt : undefined,
      stamp: false,
    },
  ];

  // Row-total duration: the latest run's terminal event (Populated / failed /
  // cancelled) carries the run's elapsed ms.
  const terminal = rowRunWindow(events, row.uid)
    .reverse()
    .find((e) => ROW_TERMINAL_LABELS.has(e.label) && e.elapsedMs != null);
  base.rowElapsedMs = terminal?.elapsedMs;
  base.nodes = nodes;
  return base;
}
