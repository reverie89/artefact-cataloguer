import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useCallback, useLayoutEffect, useReducer, useRef, type ChangeEvent } from "react";

import { composeExportTable, computeColumnWidths, csvSafeCell, dragClamp, parsePreFlightError, useActions, type AppActions } from "./actions";
import { CUSTOM_EMBEDDING_IMAGE_DEFAULT, CUSTOM_EMBEDDING_TEXT_DEFAULT, _DEF } from "./defaults";
import { initialState, reducer, type Action, type AppState } from "./state";
import type { AiResults, ArtefactRow, FieldSelection, Provider, Settings, VocabEmbeddingStatus } from "./types";
import { CANCEL_ERROR, catalogueArtefact, cancelCatalogue, testEmbeddingConnection } from "../lib/ai";
import { syncVocabSource } from "../lib/vocab";

// The queue tests below drive useActions (the catalogue drainer) with the AI
// transport mocked at the lib/ai boundary; everything else stays the real
// module, including parsePreFlightError.
vi.mock("../lib/ai", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  catalogueArtefact: vi.fn(),
  cancelCatalogue: vi.fn(async () => {}),
  testEmbeddingConnection: vi.fn(),
}));

// Only the sync call is replaced; the rest of lib/vocab stays real.
vi.mock("../lib/vocab", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  syncVocabSource: vi.fn(),
}));

describe("csvSafeCell", () => {
  // OWASP CSV-formula-injection neutralization: a value whose first char is one
  // of the formula triggers gets a `'` prefix (Excel/LibreOffice/Sheets drop
  // the leading quote on display, treating the cell as text).
  const triggers = ["=", "+", "-", "@", "\t", "\r"];
  for (const trigger of triggers) {
    it(`prefixes a value starting with ${JSON.stringify(trigger)} with a single quote`, () => {
      const malicious = `${trigger}HYPERLINK("https://evil","click")`;
      const safe = csvSafeCell(malicious);
      expect(safe.startsWith("'")).toBe(true);
      // The payload is preserved verbatim after the quote (no content loss).
      expect(safe.slice(1)).toBe(malicious);
    });
  }

  it("prefixes the classic =cmd DDE payload", () => {
    expect(csvSafeCell("=cmd|'/c calc'!A1")).toBe("'=cmd|'/c calc'!A1");
  });

  it("leaves normal values unchanged", () => {
    expect(csvSafeCell("bronze")).toBe("bronze");
    expect(csvSafeCell("Tang dynasty, 8th c. CE")).toBe("Tang dynasty, 8th c. CE");
    expect(csvSafeCell("a value with = inside")).toBe("a value with = inside");
    expect(csvSafeCell("plain text")).toBe("plain text");
  });

  it("does not prefix a value whose only special char is mid-string", () => {
    // Only a leading trigger is dangerous; mid-string `=`/`+`/`-`/`@` are inert.
    expect(csvSafeCell("price = 5")).toBe("price = 5");
    expect(csvSafeCell("a+b")).toBe("a+b");
    expect(csvSafeCell("a-b")).toBe("a-b");
    expect(csvSafeCell("name@example.com")).toBe("name@example.com");
  });

  it("handles empty and single-char strings", () => {
    expect(csvSafeCell("")).toBe("");
    expect(csvSafeCell("=")).toBe("'=");
    expect(csvSafeCell("a")).toBe("a");
  });
});

describe("dragClamp", () => {
  const min = 90;
  const max = 400;

  it("applies the raw delta at zoom 1, clamped", () => {
    expect(dragClamp(130, 70, 1, min, max)).toBe(200);
    expect(dragClamp(130, 500, 1, min, max)).toBe(max);
    expect(dragClamp(130, -500, 1, min, max)).toBe(min);
  });

  it("divides the screen delta by the app zoom so the divider tracks the cursor", () => {
    // At zoom 2 a 100px screen drag is 50 layout px inside the zoomed root.
    expect(dragClamp(130, 100, 2, min, max)).toBe(180);
    expect(dragClamp(200, -100, 1.25, min, max)).toBe(120);
  });

  it("guards a non-positive zoom to 1", () => {
    expect(dragClamp(130, 70, 0, min, max)).toBe(200);
    expect(dragClamp(130, 70, -1, min, max)).toBe(200);
  });
});

describe("computeColumnWidths", () => {
  it("widens a column to its longest cell, padded", () => {
    const widths = computeColumnWidths(["Place"], [["Borobudur"], ["Prambanan"]]);
    expect(widths).toEqual([11]); // "Prambanan" is 9 chars, +2 padding, min 10 not binding
  });

  it("clamps short columns to the minimum", () => {
    expect(computeColumnWidths(["A", "Place"], [["x", "Java"]])).toEqual([10, 10]);
  });

  it("caps long values at the max so text wraps instead of stretching", () => {
    const long = "x".repeat(300);
    expect(computeColumnWidths(["Physical Description"], [[long]])).toEqual([45]);
  });

  it("sizes from the header when values are shorter", () => {
    expect(computeColumnWidths(["Date/Period"], [["1900"]])).toEqual([13]); // 11-char header + 2 padding
  });

  it("handles empty tables", () => {
    expect(computeColumnWidths(["A", "B"], [])).toEqual([10, 10]);
  });
});

describe("composeExportTable", () => {
  // Build a minimal settings with one AF column (Material) and one catalogue
  // field (Place) so each test can flip flags and assert ordering without a
  // wall of fixture setup.
  function buildSettings(opts: { materialExport?: boolean; imageExport?: boolean } = {}): Settings {
    const s = _DEF();
    s.artefactFields = [
      { id: "af-m", name: "Material", role: "value", description: "", prompt: "", includeForAI: true, includeInExport: opts.materialExport ?? true, useColumnLetter: false, column: "" },
      { id: "af-i", name: "Image", role: "image", description: "", prompt: "", includeForAI: true, includeInExport: opts.imageExport ?? true, useColumnLetter: false, column: "" },
    ];
    s.fields = [{ id: "fp", name: "Place", type: "open", prompt: "", vocabSources: [], maxComponents: 1, netCount: null, shortlistCount: null }];
    return s;
  }
  const rows: ArtefactRow[] = [
    { uid: "u1", fileId: "f1", sourceName: "a.xlsx", status: "done", record: { Material: "bronze", Place: "ignored-in-record" } },
    { uid: "u2", fileId: "f1", sourceName: "a.xlsx", status: "done", record: { material: "Ceramic" } }, // different casing key
    { uid: "u3", fileId: "f1", sourceName: "a.xlsx", status: "queued", record: { Material: "gold" } }, // not done — excluded
  ];
  const aiResults: AiResults = {
    u1: { Place: [{ value: "Java" }] },
    u2: { Place: [{ value: "Bali" }] },
  };
  const fieldSelections: Record<string, FieldSelection> = {
    u1_fp: { source: "manual", value: "Jakarta", values: ["Jakarta"], listName: "", similarity: null },
  };

  it("returns null when zero AF columns are selected for export", () => {
    const table = composeExportTable(buildSettings({ materialExport: false, imageExport: false }), rows, aiResults, fieldSelections);
    expect(table).toBeNull();
  });

  it("emits AF columns before catalogue fields, in configured order", () => {
    const table = composeExportTable(buildSettings(), rows, aiResults, fieldSelections);
    expect(table).not.toBeNull();
    expect(table!.headers).toEqual(["Material", "Image", "Place"]);
  });

  it("reads AF values from the record with case-insensitive header lookup", () => {
    const table = composeExportTable(buildSettings(), rows, aiResults, fieldSelections)!;
    // Row u2's record key is lowercase "material"; it still resolves.
    expect(table.rows[0]).toEqual(["bronze", "", "Jakarta"]);
    expect(table.rows[1]).toEqual(["Ceramic", "", "Bali"]);
  });

  it("matches record keys with collapsed whitespace (wrapped multiline headers)", () => {
    const s = buildSettings();
    s.artefactFields = [...(s.artefactFields || []), { id: "af-n", name: "Curator's Note", role: "value", description: "", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" }];
    const wrapped: ArtefactRow[] = [
      { uid: "u1", fileId: "f1", sourceName: "a.xlsx", status: "done", record: { "Curator's\nNote": "ivory inlay" } },
    ];
    const table = composeExportTable(s, wrapped, {}, {})!;
    // Record key is the sheet's wrapped header; the configured name is
    // single-line. normalizeHeader matching (the parser's) resolves it.
    // headers = [Material, Image, Curator's Note, Place].
    expect(table.rows[0]).toEqual(["", "", "ivory inlay", ""]);
  });

  it("excludes only the AF columns toggled off (opt-out)", () => {
    const table = composeExportTable(buildSettings({ materialExport: false }), rows, aiResults, fieldSelections)!;
    expect(table.headers).toEqual(["Image", "Place"]);
    expect(table.rows[0]).toEqual(["", "Jakarta"]);
  });

  it("skips rows that are not done", () => {
    const table = composeExportTable(buildSettings(), rows, aiResults, fieldSelections)!;
    expect(table.rows).toHaveLength(2); // u3 (queued) excluded
  });

  it("identifies the image column by name for byte-embedding downstream", () => {
    expect(composeExportTable(buildSettings(), rows, aiResults, fieldSelections)!.imageColName).toBe("Image");
    expect(composeExportTable(buildSettings({ imageExport: false }), rows, aiResults, fieldSelections)!.imageColName).toBeNull();
  });

  it("falls back to empty string when a record value or AI suggestion is missing", () => {
    const sparseRows: ArtefactRow[] = [{ uid: "ux", fileId: "f1", sourceName: "a.xlsx", status: "done", record: {} }];
    const table = composeExportTable(buildSettings(), sparseRows, {}, {})!;
    expect(table.rows[0]).toEqual(["", "", ""]);
  });
});

describe("parsePreFlightError", () => {
  // Base passes every check (active provider, no vocab fields) so each test
  // adds exactly one failing ingredient.
  function buildSettings(): Settings {
    const s = _DEF();
    s.providers = [{ id: "p1", name: "Prov", baseUrl: "https://a", apiKey: "k", model: "m" }];
    s.activeProvider = "p1";
    s.fields = [];
    return s;
  }
  const syncedEmbedding: VocabEmbeddingStatus = { status: "synced", providerId: "e1", model: "m", lastSyncedAt: "2026-10-09", rowsEmbedded: 3, lastError: null };
  const vocabField = { id: "f1", name: "Material", type: "vocab" as const, prompt: "", vocabSources: ["s1"], maxComponents: 1, netCount: null, shortlistCount: null };
  const vocabSource = (embedding: VocabEmbeddingStatus) => ({
    id: "s1", name: "AAT", files: [], fields: [], ingestionField: null, labelField: null, badgeField: null, embedding,
  });

  it("requires an active provider at all", () => {
    const s = buildSettings();
    s.activeProvider = null;
    expect(parsePreFlightError(s)).toMatch(/active AI provider is required/);
  });

  it("requires the active provider to still exist in the list", () => {
    const s = buildSettings();
    s.providers = [];
    expect(parsePreFlightError(s)).toMatch(/active AI provider is required/);
  });

  it("rejects a vocab field whose source has no synced embedding", () => {
    const s = buildSettings();
    s.fields = [vocabField];
    s.vocabSources = [vocabSource({ status: "never", providerId: null, model: null, lastSyncedAt: null, rowsEmbedded: null, lastError: null })];
    const err = parsePreFlightError(s);
    expect(err).toMatch(/not yet embedded/);
    expect(err).toContain("Material");
    expect(err).toContain("AAT");
  });

  it("rejects vocab fields when no embedding provider is active", () => {
    const s = buildSettings();
    s.fields = [vocabField];
    s.vocabSources = [vocabSource(syncedEmbedding)];
    // embeddingProviders stays empty (no active embedding provider).
    const err = parsePreFlightError(s);
    expect(err).toMatch(/embedding provider/);
    expect(err).toContain("Material");
  });

  it("passes with no vocab fields and an active provider", () => {
    expect(parsePreFlightError(buildSettings())).toBeNull();
  });

  it("passes when vocab sources are synced and an embedding provider is active", () => {
    const s = buildSettings();
    s.fields = [vocabField];
    s.vocabSources = [vocabSource(syncedEmbedding)];
    s.embeddingProviders = [{ id: "e1", name: "Emb", baseUrl: "https://b", apiKey: "k", model: "m" }];
    s.activeEmbeddingProvider = "e1";
    expect(parsePreFlightError(s)).toBeNull();
  });
});

// ─── Queue sequencing (startQueue / stopQueue / retry) ─────────────────────
// The drainer, its stop path and Retry's auto-restart live in the useActions
// hook. These tests drive the hook through App's exact wiring — reducer state
// plus a ref mirrored at commit — with catalogueArtefact/cancelCatalogue
// mocked, so Retry-after-stop behaves here as it does in the real app.

// catalogueArtefact's per-row return shape: field name → suggestions.
const FIXTURE_AI: Record<string, { value: string; similarity?: number }[]> = { Place: [{ value: "Java" }] };

// Passes parsePreFlightError: active provider, no vocab fields.
function queueSettings(): Settings {
  const s = _DEF();
  s.providers = [{ id: "p1", name: "Prov", baseUrl: "https://a", apiKey: "k", model: "m" }];
  s.activeProvider = "p1";
  s.fields = [];
  return s;
}

function queueRow(uid: string, status: ArtefactRow["status"]): ArtefactRow {
  return { uid, fileId: "f1", sourceName: "a.xlsx", status, record: { Material: "bronze" } };
}

interface Harness {
  state: AppState;
  actions: AppActions;
  dispatched: { current: Action[] };
}

// Mirrors App.tsx's wiring: reducer state, a ref mirrored in a layout effect
// (so getState() sees committed state after one microtask), the drainer
// reading that ref as its live scan.
function useHarness(seed: { rows: ArtefactRow[]; settings: Settings }): Harness {
  const [state, dispatch] = useReducer(reducer, seed, (s) => ({ ...initialState, results: s.rows, settings: s.settings }));
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);
  const dispatched = useRef<Action[]>([]);
  const dispatchSpy = useCallback((a: Action) => {
    dispatched.current.push(a);
    dispatch(a);
  }, [dispatch]);
  const actions = useActions(
    state,
    dispatchSpy,
    { schedule: () => {}, flush: () => Promise.resolve() },
    async () => true,
    () => stateRef.current
  );
  return { state, actions, dispatched };
}

describe("custom provider body kinds (useActions)", () => {
  afterEach(cleanup);

  const customSettings = (overrides: Partial<Provider> = {}): Settings => ({
    ..._DEF(),
    providers: [{
      id: "p1", name: "Gateway", baseUrl: "https://api.test/x", apiKey: "k", model: "",
      apiFormat: "custom", connStatus: "untested",
      ...overrides,
    }],
  });

  it("switching to the multipart body seeds the reference form rows", () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setProvBodyKind("p1", "multipart"));
    const entry = h.result.current.state.providerDraft?.providers[0];
    expect(entry?.bodyKind).toBe("multipart");
    expect(entry?.formFields).toEqual([
      { key: "image01", type: "file", value: "" },
      { key: "query", type: "text", value: "{{input}}" },
    ]);
  });

  it("saving a multipart card persists the body kind and form rows", async () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setProvBodyKind("p1", "multipart"));
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    const saved = h.result.current.state.settings.providers[0];
    expect(saved.bodyKind).toBe("multipart");
    expect(saved.formFields).toEqual([
      { key: "image01", type: "file", value: "" },
      { key: "query", type: "text", value: "{{input}}" },
    ]);
  });

  it("saving a card back in JSON mode leaves no multipart keys behind", async () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setProvBodyKind("p1", "multipart"));
    act(() => h.result.current.actions.setProvBodyKind("p1", "json"));
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    const saved = h.result.current.state.settings.providers[0];
    expect(saved.bodyKind).toBeUndefined();
    expect(saved.formFields).toBeUndefined();
  });

  it("blocked saves name the exact form defect", async () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setProvBodyKind("p1", "multipart"));

    act(() => h.result.current.actions.setProvFormFields("p1", [
      { key: "  ", type: "text", value: "{{input}}" },
      { key: "image01", type: "file", value: "" },
    ]));
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    expect(h.result.current.state.provCardError["p1"]).toBe("Every form field needs a name");

    act(() => h.result.current.actions.setProvFormFields("p1", [
      { key: "lang", type: "text", value: "en" },
      { key: "image01", type: "file", value: "" },
    ]));
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    expect(h.result.current.state.provCardError["p1"]).toBe("A text form field must include {{input}}");

    act(() => h.result.current.actions.setProvFormFields("p1", [
      { key: "query", type: "text", value: "{{input}}" },
    ]));
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    expect(h.result.current.state.provCardError["p1"]).toBe("Needs a file form field for the image");
  });
});

describe("embedding Test Connection (useActions)", () => {
  afterEach(cleanup);

  const testedSettings = (): Settings => ({
    ..._DEF(),
    embeddingProviders: [{
      id: "e1", name: "Embeddings", baseUrl: "https://api.test/v1/embeddings", apiKey: "k",
      model: "old", modelOptions: ["old"], connStatus: "ok",
    }],
  });

  beforeEach(() => {
    vi.mocked(testEmbeddingConnection).mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("refreshes the model list even when the selected model fails its check", async () => {
    // The provider was reached, so its list must reach the picker.
    vi.mocked(testEmbeddingConnection).mockResolvedValueOnce({ ok: "", models: ["old", "new"], image_input: null, error: "HTTP 404: no endpoints" });
    const h = renderHook(() => useHarness({ rows: [], settings: testedSettings() }));

    await act(async () => { await h.result.current.actions.testEmbConn("e1"); });

    const entry = h.result.current.state.embProviderDraft?.providers[0];
    expect(entry?.modelOptions).toEqual(["old", "new"]);
    expect(entry?.model).toBe("old");
    expect(entry?.connStatus).toBe("err");
    expect(h.result.current.state.embProvStatus["e1"]).toEqual({ test: "err", error: "HTTP 404: no endpoints" });
  });

  it("clears a stale pick so a model can be chosen from the refreshed list", async () => {
    vi.mocked(testEmbeddingConnection).mockResolvedValueOnce({ ok: "", models: ["new"], image_input: null, error: "model 'old' isn't in this provider's model list" });
    const h = renderHook(() => useHarness({ rows: [], settings: testedSettings() }));

    await act(async () => { await h.result.current.actions.testEmbConn("e1"); });

    const entry = h.result.current.state.embProviderDraft?.providers[0];
    expect(entry?.model).toBe("");
    expect(entry?.modelOptions).toEqual(["new"]);
    expect(entry?.connStatus).toBe("err");
  });

  it("keeps the list and model when the provider serves no listing", async () => {
    vi.mocked(testEmbeddingConnection).mockResolvedValueOnce({ ok: "", models: [], image_input: null });
    const h = renderHook(() => useHarness({ rows: [], settings: testedSettings() }));

    await act(async () => { await h.result.current.actions.testEmbConn("e1"); });

    const entry = h.result.current.state.embProviderDraft?.providers[0];
    expect(entry?.model).toBe("old");
    expect(entry?.modelOptions).toEqual(["old"]);
    expect(entry?.connStatus).toBe("ok");
    expect(h.result.current.state.embProvStatus["e1"]).toEqual({ test: "ok", error: undefined });
  });

  it("leaves the list untouched when the command itself fails", async () => {
    vi.mocked(testEmbeddingConnection).mockRejectedValueOnce("HTTP 401: bad key");
    const h = renderHook(() => useHarness({ rows: [], settings: testedSettings() }));

    await act(async () => { await h.result.current.actions.testEmbConn("e1"); });

    const entry = h.result.current.state.embProviderDraft?.providers[0];
    expect(entry?.model).toBe("old");
    expect(entry?.modelOptions).toEqual(["old"]);
    expect(entry?.connStatus).toBe("err");
    expect(h.result.current.state.embProvStatus["e1"]).toEqual({ test: "err", error: "HTTP 401: bad key" });
  });
});

describe("custom embedding provider (useActions)", () => {
  afterEach(cleanup);

  const customSettings = (): Settings => ({
    ..._DEF(),
    embeddingProviders: [{
      id: "e1", name: "Embeddings", baseUrl: "https://gw.example/embed", apiKey: "k",
      model: "", apiFormat: "openai", connStatus: "untested",
    }],
  });

  it("switching to the custom format seeds both request bodies", () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setEmbProvApiFormat("e1", "custom"));
    const entry = h.result.current.state.embProviderDraft?.providers[0];
    expect(entry?.apiFormat).toBe("custom");
    expect(entry?.connStatus).toBe("untested");
    expect(entry?.textTemplate).toBe(CUSTOM_EMBEDDING_TEXT_DEFAULT);
    expect(entry?.imageTemplate).toBe(CUSTOM_EMBEDDING_IMAGE_DEFAULT);
  });

  it("typed bodies survive a round trip through another format", () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setEmbProvApiFormat("e1", "custom"));
    act(() => h.result.current.actions.setEmbProvTextTemplate("e1", '{"texts":"{{input}}"}'));
    act(() => h.result.current.actions.setEmbProvApiFormat("e1", "openai"));
    act(() => h.result.current.actions.setEmbProvApiFormat("e1", "custom"));
    expect(h.result.current.state.embProviderDraft?.providers[0]?.textTemplate).toBe('{"texts":"{{input}}"}');
  });

  it("blocked saves name the exact defect", async () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setEmbProvApiFormat("e1", "custom"));
    await act(async () => { await h.result.current.actions.saveEmbProvCard("e1"); });
    expect(h.result.current.state.embProvCardError["e1"]).toBe("Needs a model");

    act(() => h.result.current.actions.setEmbProvModel("e1", "embed-1"));
    act(() => h.result.current.actions.setEmbProvTextTemplate("e1", "{ not json"));
    await act(async () => { await h.result.current.actions.saveEmbProvCard("e1"); });
    expect(h.result.current.state.embProvCardError["e1"]).toBe("Text request must be valid JSON");

    act(() => h.result.current.actions.setEmbProvTextTemplate("e1", '{"model":"{{model}}"}'));
    await act(async () => { await h.result.current.actions.saveEmbProvCard("e1"); });
    expect(h.result.current.state.embProvCardError["e1"]).toBe('Text request must include "{{input}}"');

    act(() => h.result.current.actions.setEmbProvTextTemplate("e1", '{"input":"{{input}}"}'));
    act(() => h.result.current.actions.setEmbProvImageTemplate("e1", '{"model":"{{model}}"}'));
    await act(async () => { await h.result.current.actions.saveEmbProvCard("e1"); });
    expect(h.result.current.state.embProvCardError["e1"]).toBe('Image request must include "{{image}}"');
  });

  it("saving a custom card persists the typed fields", async () => {
    const h = renderHook(() => useHarness({ rows: [], settings: customSettings() }));
    act(() => h.result.current.actions.setEmbProvApiFormat("e1", "custom"));
    act(() => h.result.current.actions.setEmbProvModel("e1", "embed-1"));
    act(() => h.result.current.actions.setEmbProvAuthHeader("e1", "x-api-key"));
    await act(async () => { await h.result.current.actions.saveEmbProvCard("e1"); });
    expect(h.result.current.state.settings.embeddingProviders[0]).toMatchObject({
      apiFormat: "custom", model: "embed-1", authHeader: "x-api-key",
      textTemplate: CUSTOM_EMBEDDING_TEXT_DEFAULT, imageTemplate: CUSTOM_EMBEDDING_IMAGE_DEFAULT,
    });
  });

  it("discarding a custom card restores its persisted fields", () => {
    const settings = customSettings();
    settings.embeddingProviders[0] = {
      ...settings.embeddingProviders[0], apiFormat: "custom", model: "embed-1",
      authHeader: "x-api-key", textTemplate: '{"texts":"{{input}}"}', imageTemplate: '{"image":"{{image}}"}',
    };
    const h = renderHook(() => useHarness({ rows: [], settings }));
    act(() => h.result.current.actions.setEmbProvTextTemplate("e1", "changed"));
    act(() => h.result.current.actions.discardEmbProvCard("e1"));
    expect(h.result.current.state.embProviderDraft?.providers[0]).toMatchObject({
      authHeader: "x-api-key", textTemplate: '{"texts":"{{input}}"}', imageTemplate: '{"image":"{{image}}"}',
    });
  });
});

describe("queue sequencing (useActions)", () => {
  afterEach(cleanup);

  beforeEach(() => {
    vi.mocked(catalogueArtefact).mockReset();
    vi.mocked(catalogueArtefact).mockResolvedValue(FIXTURE_AI);
    vi.mocked(cancelCatalogue).mockReset();
    vi.mocked(cancelCatalogue).mockResolvedValue(undefined);
  });

  const runningFlags = (h: Harness): boolean[] =>
    h.dispatched.current.filter((a) => a.type === "SET_QUEUE_RUNNING").map((a) => a.running);

  it("Retry on a stopped queue requeues the failed rows and restarts", async () => {
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "error"), queueRow("u2", "cancelled")], settings: queueSettings() }));
    act(() => {
      h.result.current.actions.retryFailed();
    });
    await waitFor(() => expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "done"]), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    expect(vi.mocked(catalogueArtefact)).toHaveBeenCalledTimes(2);
    expect(runningFlags(h.result.current)).toEqual([true, false]);
  });

  it("Start queues every ready row and drains the queue", async () => {
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "ready"), queueRow("u2", "ready")], settings: queueSettings() }));
    act(() => {
      void h.result.current.actions.startQueue();
    });
    await waitFor(() => expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "done"]), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    expect(vi.mocked(catalogueArtefact)).toHaveBeenCalledTimes(2);
    expect(runningFlags(h.result.current)).toEqual([true, false]);
  });

  it("row Start queues only that record — other ready rows are untouched", async () => {
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "ready"), queueRow("u2", "ready")], settings: queueSettings() }));
    act(() => {
      h.result.current.actions.queueRow("u1");
    });
    await waitFor(() => expect(h.result.current.state.results[0].status).toBe("done"), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    expect(vi.mocked(catalogueArtefact)).toHaveBeenCalledTimes(1);
    expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "ready"]);
    expect(runningFlags(h.result.current)).toEqual([true, false]);
  });

  it("row Retry re-queues only that row; the drained queue runs just it", async () => {
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "cancelled"), queueRow("u2", "ready")], settings: queueSettings() }));
    act(() => {
      h.result.current.actions.queueRow("u1");
    });
    await waitFor(() => expect(h.result.current.state.results[0].status).toBe("done"), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    expect(vi.mocked(catalogueArtefact)).toHaveBeenCalledTimes(1);
    expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "ready"]);
  });

  it("a row queued mid-run joins the live drainer's FIFO", async () => {
    let release!: () => void;
    vi.mocked(catalogueArtefact).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(FIXTURE_AI); }));
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "ready"), queueRow("u2", "error")], settings: queueSettings() }));
    act(() => {
      void h.result.current.actions.startQueue();
    });
    await waitFor(() => expect(h.result.current.state.results[0].status).toBe("processing"));
    act(() => {
      h.result.current.actions.queueRow("u2");
    });
    release();
    // The live drainer ran both rows — queueing never claims a second drainer.
    await waitFor(() => expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "done"]), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    expect(vi.mocked(catalogueArtefact)).toHaveBeenCalledTimes(2);
    expect(runningFlags(h.result.current)).toEqual([true, false]);
  });

  it("queue order is click order, not list order", async () => {
    let releaseU2!: () => void;
    vi.mocked(catalogueArtefact).mockImplementationOnce(() => new Promise((resolve) => { releaseU2 = () => resolve(FIXTURE_AI); }));
    // Distinct records make each catalogueArtefact call identifiable by row.
    const row = (uid: string, material: string): ArtefactRow => ({
      uid, fileId: "f1", sourceName: "a.xlsx", status: "ready" as const, record: { Material: material },
    });
    const h = renderHook(() =>
      useHarness({ rows: [row("u1", "one"), row("u2", "two"), row("u3", "three")], settings: queueSettings() })
    );
    // The reported scenario: u2 starts (claims the drainer), u3 queues next,
    // then u1 — above both in the list — queues last.
    act(() => {
      h.result.current.actions.queueRow("u2");
    });
    await waitFor(() => expect(h.result.current.state.results[1].status).toBe("processing"));
    act(() => {
      h.result.current.actions.queueRow("u3");
      h.result.current.actions.queueRow("u1");
    });
    releaseU2();
    await waitFor(() => expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "done", "done"]), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    // u3 ran before u1: tickets decide the order — the old first-in-list pick
    // ran u1 first because it sits above the others.
    expect(vi.mocked(catalogueArtefact).mock.calls.map((c) => c[2].Material)).toEqual(["two", "three", "one"]);
  });

  it("row Stop removes a queued row from the drainer's work list", async () => {
    let release!: () => void;
    vi.mocked(catalogueArtefact).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(FIXTURE_AI); }));
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "ready"), queueRow("u2", "ready")], settings: queueSettings() }));
    act(() => {
      void h.result.current.actions.startQueue();
    });
    await waitFor(() => expect(h.result.current.state.results[0].status).toBe("processing"));
    expect(h.result.current.state.results[1].status).toBe("queued");
    act(() => {
      h.result.current.actions.dequeueRow("u2");
    });
    expect(h.result.current.state.results[1].status).toBe("ready");
    release();
    await waitFor(() => expect(h.result.current.state.results[0].status).toBe("done"), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    // Only u1 ran — u2 left the queue before the drainer reached it.
    expect(vi.mocked(catalogueArtefact)).toHaveBeenCalledTimes(1);
    expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "ready"]);
  });

  it("row Stop never starts the drainer", () => {
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "queued")], settings: queueSettings() }));
    act(() => {
      h.result.current.actions.dequeueRow("u1");
    });
    expect(h.result.current.state.results[0].status).toBe("ready");
    expect(h.result.current.state.queueRunning).toBe(false);
    expect(vi.mocked(catalogueArtefact)).not.toHaveBeenCalled();
  });

  it("queueing with a failed preflight shows the banner and leaves rows ready", async () => {
    const settings = _DEF();
    settings.activeProvider = "";
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "ready")], settings }));
    act(() => {
      h.result.current.actions.queueRow("u1");
    });
    await waitFor(() => expect(h.result.current.state.parseError).toBeTruthy(), { timeout: 3000 });
    expect(vi.mocked(catalogueArtefact)).not.toHaveBeenCalled();
    expect(h.result.current.state.results[0].status).toBe("ready");
    expect(h.result.current.state.queueRunning).toBe(false);
  });

  it("Retry while the queue is running starts no second drainer", async () => {
    let release!: () => void;
    vi.mocked(catalogueArtefact).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(FIXTURE_AI); }));
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "ready"), queueRow("u2", "error")], settings: queueSettings() }));
    act(() => {
      void h.result.current.actions.startQueue();
    });
    await waitFor(() => expect(h.result.current.state.results[0].status).toBe("processing"));
    act(() => {
      h.result.current.actions.retryFailed();
    });
    release();
    await waitFor(() => expect(h.result.current.state.results.map((r) => r.status)).toEqual(["done", "done"]), { timeout: 3000 });
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 3000 });
    expect(vi.mocked(catalogueArtefact)).toHaveBeenCalledTimes(2);
    expect(runningFlags(h.result.current)).toEqual([true, false]);
  });

  it("Stop flips queueRunning false without the inter-row pause", async () => {
    let rejectRow!: (e: Error) => void;
    vi.mocked(catalogueArtefact).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRow = reject; }));
    const h = renderHook(() => useHarness({ rows: [queueRow("u1", "queued"), queueRow("u2", "queued")], settings: queueSettings() }));
    act(() => {
      void h.result.current.actions.startQueue();
    });
    await waitFor(() => expect(h.result.current.state.results[0].status).toBe("processing"));
    await act(async () => {
      await h.result.current.actions.stopQueue();
    });
    rejectRow(new Error(CANCEL_ERROR));
    // The flip must land before the 300 ms inter-row pause would elapse —
    // that tail delay is exactly what this guards against reintroducing.
    await waitFor(() => expect(h.result.current.state.queueRunning).toBe(false), { timeout: 250 });
    // Stop empties the work list: queued rows return to `ready` (under
    // auto-FIFO a leftover queued row would resume instantly).
    expect(h.result.current.state.results.map((r) => r.status)).toEqual(["cancelled", "ready"]);
  });
});

describe("vocab sync failure (useActions)", () => {
  afterEach(cleanup);

  // A source last synced with the OLD model while the active provider now runs
  // a NEW one: the first attempt rebuilds, and a failure part-way must not make
  // the retry rebuild again (that would drop the rows already saved).
  function switchedModelSettings(): Settings {
    const s = _DEF();
    s.embeddingProviders = [{ id: "e1", name: "Emb", baseUrl: "https://b", apiKey: "k", model: "new-model" }];
    s.activeEmbeddingProvider = "e1";
    s.vocabSources = [{
      id: "s1", name: "AAT", fields: [],
      files: [{ id: "f1", filename: "a.csv", addedDate: "2026-12-01", sizeBytes: 1 }],
      embedding: { status: "stale", providerId: "e1", model: "old-model", lastSyncedAt: "2026-12-01", rowsEmbedded: 3, lastError: null },
    }];
    return s;
  }

  it("a failed rebuild keeps the new model so the retry resumes instead of rebuilding", async () => {
    const sync = vi.mocked(syncVocabSource);
    sync.mockReset().mockRejectedValue(new Error("HTTP 429: slow down"));
    const h = renderHook(() => useHarness({ rows: [], settings: switchedModelSettings() }));

    await act(async () => { await h.result.current.actions.syncVocabSource("s1"); });
    expect(sync.mock.calls[0][4]).toBe(true); // first attempt: model switched → rebuild
    expect(h.result.current.state.settings.vocabSources[0].embedding).toMatchObject({
      status: "error", model: "new-model", lastError: "HTTP 429: slow down",
    });

    await act(async () => { await h.result.current.actions.syncVocabSource("s1"); });
    expect(sync.mock.calls[1][4]).toBe(false); // retry: resume by hash
  });
});

describe("provider base-URL gate (useActions)", () => {
  afterEach(cleanup);

  const provSettings = (baseUrl: string): Settings => ({
    ..._DEF(),
    providers: [{
      id: "p1", name: "Gateway", baseUrl, apiKey: "k", model: "m",
      apiFormat: "openai", connStatus: "untested",
    }],
  });

  const setBaseUrl = (h: { result: { current: Harness } }, value: string) =>
    act(() => h.result.current.actions.setProvF("p1", "baseUrl", { target: { value } } as ChangeEvent<HTMLInputElement>));

  it("Save blocks a public plain-http URL and states the rule", async () => {
    const h = renderHook(() => useHarness({ rows: [], settings: provSettings("https://api.test/x") }));
    act(() => h.result.current.actions.setProvBodyKind("p1", "json"));
    setBaseUrl(h, "http://example.com");
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    expect(h.result.current.state.provCardError["p1"]).toBe(
      "Base URL must be https:// — plain http is allowed only for localhost and LAN addresses",
    );
    // Blocked before persist: settings keep the last saved URL.
    expect(h.result.current.state.settings.providers[0].baseUrl).toBe("https://api.test/x");
  });

  it("Save accepts localhost http and public https", async () => {
    const h = renderHook(() => useHarness({ rows: [], settings: provSettings("https://api.test/x") }));
    act(() => h.result.current.actions.setProvBodyKind("p1", "json"));
    setBaseUrl(h, "http://localhost:11434");
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    expect(h.result.current.state.provCardError["p1"] ?? null).toBeNull();
    expect(h.result.current.state.settings.providers[0].baseUrl).toBe("http://localhost:11434");

    setBaseUrl(h, "https://api.openai.com/v1");
    await act(async () => { await h.result.current.actions.saveProvCard("p1"); });
    expect(h.result.current.state.settings.providers[0].baseUrl).toBe("https://api.openai.com/v1");
  });
});
