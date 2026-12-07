import { beforeEach, describe, expect, it, vi } from "vitest";

// saveState reaches the Rust bridge through invoke; mock the module so saver
// tests can inspect the persisted bundles without a Tauri runtime.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import { invoke } from "@tauri-apps/api/core";
import { makeDebouncedSaver, migrateArtefactImageRole, migrateLegacyVisionPromptKey, parsePixelWidth, stripBuiltinLegacyVocabFields, stripLegacyReplyContract, withDefaultSettings } from "./store";
import { _DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION } from "../app/defaults";
import type { Settings } from "../app/types";

/** Minimal bundle for the saver's getState() signature, tagged so tests can
 *  assert which settings generation reached the write. */
function bundleOf(tag: string) {
  return {
    settings: { tag } as unknown as Settings,
    darkMode: false,
    zoom: 1,
    sourceLabelW: 100,
    imagePaneW: 100,
  };
}

/** The `save_state` bundle from the most recent invoke call. */
function lastSavedBundle(): { ac_settings: { tag?: string }; ac_darkMode: string } {
  const calls = vi.mocked(invoke).mock.calls;
  const [, args] = calls[calls.length - 1] as [string, { bundle: { ac_settings: { tag?: string }; ac_darkMode: string } }];
  return args.bundle;
}

describe("migrateLegacyVisionPromptKey", () => {
  it("renames the legacy prompt key, carrying the custom value across", () => {
    const out = migrateLegacyVisionPromptKey({
      visionSystemPromptInstruction: "custom persona",
      vocabNetCount: 20,
    }) as Record<string, unknown>;
    expect(out.artefactAnalysisSystemPromptInstruction).toBe("custom persona");
    expect(out.visionSystemPromptInstruction).toBeUndefined();
    expect(out.vocabNetCount).toBe(20);
  });

  it("is a no-op on current-format settings, fresh installs, and non-objects", () => {
    const current = { artefactAnalysisSystemPromptInstruction: "kept" };
    expect(migrateLegacyVisionPromptKey(current)).toBe(current);
    expect(migrateLegacyVisionPromptKey({})).toEqual({});
    expect(migrateLegacyVisionPromptKey(null)).toBeNull();
    expect(migrateLegacyVisionPromptKey("x")).toBe("x");
  });

  it("strips the legacy key when the current key is already present", () => {
    const out = migrateLegacyVisionPromptKey({
      artefactAnalysisSystemPromptInstruction: "current",
      visionSystemPromptInstruction: "stale",
    }) as Record<string, unknown>;
    expect(out.artefactAnalysisSystemPromptInstruction).toBe("current");
    expect(out.visionSystemPromptInstruction).toBeUndefined();
  });
});

describe("stripLegacyReplyContract", () => {
  const PERSONA = "You are a museum cataloguer. Observe carefully.";
  const TEMPLATE =
    "Reply ONLY in this XML format, using the field names exactly as tagged. Do not add prose:\n<image_description> a description </image_description>";

  it("strips the exact old template from the stored prompt", () => {
    const out = stripLegacyReplyContract({ artefactAnalysisSystemPromptInstruction: `${PERSONA}\n\n${TEMPLATE}` }) as Record<string, unknown>;
    expect(out.artefactAnalysisSystemPromptInstruction).toBe(PERSONA);
  });

  it("strips a reworded tail: everything from the marker to the end goes", () => {
    const reworded = `${PERSONA}\n\nReply ONLY in this XML format, but in my own words:\n<extraction>stuff</extraction>`;
    const out = stripLegacyReplyContract({ artefactAnalysisSystemPromptInstruction: reworded }) as Record<string, unknown>;
    expect(out.artefactAnalysisSystemPromptInstruction).toBe(PERSONA);
  });

  it("leaves a persona-only prompt untouched and is idempotent", () => {
    const raw = { artefactAnalysisSystemPromptInstruction: PERSONA };
    expect(stripLegacyReplyContract(raw)).toBe(raw);
    // Running the migration twice changes nothing further.
    const once = stripLegacyReplyContract({ artefactAnalysisSystemPromptInstruction: `${PERSONA}\n\n${TEMPLATE}` }) as Record<string, unknown>;
    expect(stripLegacyReplyContract(once)).toBe(once);
  });

  it("is a no-op on non-objects and missing keys", () => {
    expect(stripLegacyReplyContract(null)).toBeNull();
    expect(stripLegacyReplyContract("x")).toBe("x");
    expect(stripLegacyReplyContract({})).toEqual({});
  });
});

describe("migrateArtefactImageRole", () => {
  it("designates the column matching the legacy image name", () => {
    const out = migrateArtefactImageRole({
      artefactFields: [
        { id: "a", name: "Material" },
        { id: "b", name: "images" }, // legacy name, case-insensitive
      ],
    }) as Record<string, unknown>;
    expect(out.artefactFields).toEqual([
      { id: "a", name: "Material" },
      { id: "b", name: "images", role: "image" },
    ]);
  });

  it("falls back to the first column when no name matches", () => {
    const out = migrateArtefactImageRole({
      artefactFields: [
        { id: "a", name: "Fotos" },
        { id: "b", name: "Material" },
      ],
    }) as Record<string, unknown>;
    expect(out.artefactFields).toEqual([
      { id: "a", name: "Fotos", role: "image" },
      { id: "b", name: "Material" },
    ]);
  });

  it("collapses duplicate designations to the first", () => {
    const out = migrateArtefactImageRole({
      artefactFields: [
        { id: "a", name: "Material", role: "image" },
        { id: "b", name: "Image", role: "image" },
      ],
    }) as Record<string, unknown>;
    expect(out.artefactFields).toEqual([
      { id: "a", name: "Material", role: "image" },
      { id: "b", name: "Image", role: "value" },
    ]);
  });

  it("is idempotent and a no-op on absent/empty/non-object input", () => {
    const designated = {
      artefactFields: [{ id: "a", name: "Image", role: "image" }],
    };
    expect(migrateArtefactImageRole(designated)).toBe(designated);
    expect(migrateArtefactImageRole({})).toEqual({});
    expect(migrateArtefactImageRole({ artefactFields: [] })).toEqual({ artefactFields: [] });
    expect(migrateArtefactImageRole(null)).toBeNull();
  });
});

describe("withDefaultSettings", () => {
  it("seeds the partition preamble default when the key is absent, and keeps a custom value", () => {
    const absent = withDefaultSettings({ fields: [] } as unknown as Settings);
    expect(absent.partitionSystemPromptInstruction).toBe(_DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION);
    const custom = withDefaultSettings({ partitionSystemPromptInstruction: "my judge framing" } as unknown as Settings);
    expect(custom.partitionSystemPromptInstruction).toBe("my judge framing");
  });

  it("backfills the image column's empty prompt once, then respects a cleared prompt", () => {
    const imageCol = { id: "a", name: "Fotos", role: "image" as const, description: "", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" };
    // Flag absent (settings written before the backfill existed): the empty
    // image prompt is seeded with the default guidance.
    const seeded = withDefaultSettings({ artefactFields: [imageCol] } as unknown as Settings);
    expect(seeded.artefactFields[0].prompt).not.toBe("");
    expect(seeded.imageColumnPromptBackfilled).toBe(true);
    // After the flag is set, a deliberately cleared prompt stays cleared.
    const cleared = withDefaultSettings({
      imageColumnPromptBackfilled: true,
      artefactFields: [{ ...imageCol, prompt: "" }],
    } as unknown as Settings);
    expect(cleared.artefactFields[0].prompt).toBe("");
    // A non-empty prompt is never touched, flag or not.
    const filled = withDefaultSettings({
      artefactFields: [{ ...imageCol, prompt: "describe the glaze" }],
    } as unknown as Settings);
    expect(filled.artefactFields[0].prompt).toBe("describe the glaze");
    // Value columns are never seeded.
    const valueOnly = withDefaultSettings({
      artefactFields: [{ ...imageCol, id: "v", role: "value" as const }],
    } as unknown as Settings);
    expect(valueOnly.artefactFields[0].prompt).toBe("");
  });
});

describe("parsePixelWidth", () => {
  const min = 90;
  const max = 400;

  it("parses a valid value, clamped to the range", () => {
    expect(parsePixelWidth("260", 130, min, max)).toBe(260);
    expect(parsePixelWidth("5000", 130, min, max)).toBe(max);
    expect(parsePixelWidth("1", 130, min, max)).toBe(min);
  });

  it("falls back on garbage and missing values", () => {
    expect(parsePixelWidth(undefined, 130, min, max)).toBe(130);
    expect(parsePixelWidth("", 130, min, max)).toBe(130);
    expect(parsePixelWidth("wide", 130, min, max)).toBe(130);
  });
});

describe("makeDebouncedSaver", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockClear();
  });

  // Regression: patchNow dispatches and flushes in the same tick, before React
  // commits — a flush that read state at call time persisted the pre-patch
  // bundle while the UI reported success, and edits reverted on restart.
  it("flush() persists the state as of the write, not the snapshot at flush() time", async () => {
    let bundle = bundleOf("before");
    const saver = makeDebouncedSaver(() => bundle);
    const pending = saver.flush();
    bundle = bundleOf("after"); // the dispatch commits between call and write
    await pending;
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("save_state", expect.anything());
    expect(lastSavedBundle().ac_settings.tag).toBe("after");
  });

  it("schedule() coalesces rapid edits into one write after the debounce", async () => {
    vi.useFakeTimers();
    try {
      let bundle = bundleOf("v1");
      const saver = makeDebouncedSaver(() => bundle, 300);
      saver.schedule();
      bundle = bundleOf("v2");
      saver.schedule();
      await vi.advanceTimersByTimeAsync(299);
      expect(vi.mocked(invoke)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
      expect(lastSavedBundle().ac_settings.tag).toBe("v2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("flush() rejects when the write fails, so card save status can show the error", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("disk full"));
    const saver = makeDebouncedSaver(() => bundleOf("x"));
    await expect(saver.flush()).rejects.toThrow("disk full");
  });
});


describe("stripBuiltinLegacyVocabFields — old column shape → roles", () => {
  const legacySource = {
    id: "s1",
    name: "Objects",
    files: [],
    fields: [
      { name: "Term", includeForAI: true },
      { name: "Gloss", includeForAI: true },
      { name: "Field Name", includeForAI: false },
    ],
    ingestionField: "Term",
    labelField: "Field Name",
    badgeField: "Gloss",
    embedding: { status: "synced", providerId: "p", model: "m", lastSyncedAt: null, rowsEmbedded: 3, lastError: null },
  };

  it("derives roles from the old shape and drops the source-level keys", () => {
    const out = stripBuiltinLegacyVocabFields({ vocabSources: [legacySource] }) as {
      vocabSources: Record<string, unknown>[];
    };
    const vs = out.vocabSources[0];
    // Precedence: ingestion → term, labelField → label, other includeForAI
    // columns → enrich; the (deleted) badge role loses to label.
    expect(vs.fields).toEqual([
      { name: "Term", role: "term" },
      { name: "Gloss", role: "enrich" },
      { name: "Field Name", role: "label" },
    ]);
    expect(vs.ingestionField).toBeUndefined();
    expect(vs.labelField).toBeUndefined();
    expect(vs.badgeField).toBeUndefined();
    // Unrelated metadata rides through untouched.
    expect(vs.embedding).toEqual(legacySource.embedding);
  });

  it("is a no-op on sources already carrying roles", () => {
    const modern = {
      id: "s2",
      name: "",
      files: [],
      fields: [{ name: "Term", role: "term" }],
      embedding: { status: "never", providerId: null, model: null, lastSyncedAt: null, rowsEmbedded: null, lastError: null },
    };
    const out = stripBuiltinLegacyVocabFields({ vocabSources: [modern] }) as {
      vocabSources: Record<string, unknown>[];
    };
    expect(out.vocabSources[0]).toEqual(modern);
  });

  it("still rewrites a legacy embedding status alongside the roles migration", () => {
    const out = stripBuiltinLegacyVocabFields({
      vocabSources: [{ ...legacySource, embedding: { ...(legacySource.embedding as Record<string, unknown>), status: "legacy" } }],
    }) as { vocabSources: Record<string, unknown>[] };
    const embedding = out.vocabSources[0].embedding as { status: string };
    expect(embedding.status).toBe("never");
  });
});
