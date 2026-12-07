import { describe, expect, it } from "vitest";

import { _DEF, _DEF_AF, _DEF_FIELDS, _DEF_IMAGE_COLUMN_PROMPT, _DEF_VOCAB, seedEmptyVocabPrompts, vocabDefinitionFor } from "./defaults";
import type { CatalogueField } from "./types";

/**
 * Guards for the synced seed data. `defaults.ts` is the single source of truth
 * for fresh installs / resets, so these tests pin the shape that was ported
 * from the live in-app settings: artefact columns, cataloguing fields, and the
 * structural vocab-source config (API keys and vocab file bytes are excluded —
 * they don't belong in the repo).
 */
describe("synced seed data", () => {
  it("seeds 9 artefact columns: the image column carries the role + prompt seed, the rest are plain value columns", () => {
    expect(_DEF_AF).toHaveLength(9);
    const imageCols = _DEF_AF.filter((c) => c.role === "image");
    // Exactly one image column; every other column is an ordinary value column.
    expect(imageCols).toHaveLength(1);
    for (const col of _DEF_AF) {
      expect(col.role === "image" || col.role === "value").toBe(true);
      expect(col.includeForAI).toBe(true);
      expect(col.includeInExport).toBe(true);
      expect(typeof col.name).toBe("string");
      expect(col.name.length).toBeGreaterThan(0);
      if (col.role === "image") continue;
      // Value columns ship with no prompt guidance.
      expect(col.prompt).toBe("");
    }
    // The image column's prompt is seeded with the description guidance (the
    // user-editable wording for the internal <image_description> tag).
    expect(imageCols[0].prompt).toBe(_DEF_IMAGE_COLUMN_PROMPT);
  });

  it("seeds 8 cataloguing fields whose vocab refs resolve to seeded sources", () => {
    expect(_DEF_FIELDS).toHaveLength(8);
    const sourceIds = new Set(_DEF_VOCAB.map((v) => v.id));
    for (const f of _DEF_FIELDS) {
      for (const sid of f.vocabSources) {
        // Every vocab reference in the seeded fields points at a seeded source.
        expect(sourceIds.has(sid), `field "${f.name}" references unknown vocab source "${sid}"`).toBe(true);
      }
      // Vocab fields must have at least one source; open fields must have none.
      if (f.type === "vocab") {
        expect(f.vocabSources.length).toBeGreaterThan(0);
      } else {
        expect(f.type).toBe("open");
        expect(f.vocabSources).toEqual([]);
      }
    }
  });

  it("seeds 7 vocab sources with structural config only (no files, never-synced)", () => {
    expect(_DEF_VOCAB).toHaveLength(7);
    for (const v of _DEF_VOCAB) {
      expect(v.files).toEqual([]);
      expect(v.embedding.status).toBe("never");
      // Shared column layout ported from the live config: Term is the
      // identity column; the other two are shown in the editor but unused.
      expect(v.fields).toEqual([
        { name: "Field Name", role: "off" },
        { name: "Term", role: "term" },
        { name: "Thesaurus", role: "off" },
      ]);
    }
  });

  it("_DEF() deep-clones the seed (mutations don't leak across instances)", () => {
    const a = _DEF();
    const b = _DEF();
    a.artefactFields[0].name = "mutated";
    a.fields[0].prompt = "mutated";
    a.vocabSources[0].name = "mutated";
    expect(b.artefactFields[0].name).not.toBe("mutated");
    expect(b.fields[0].prompt).not.toBe("mutated");
    expect(b.vocabSources[0].name).not.toBe("mutated");
  });

  it("_DEF() seeds the unified system prompt and keeps providers empty", () => {
    const d = _DEF();
    // The unified prompt is persona-only: no reply-contract template (the
    // contract is Rust-owned in build_unified_prompt).
    expect(d.artefactAnalysisSystemPromptInstruction.length).toBeGreaterThan(0);
    expect(d.artefactAnalysisSystemPromptInstruction).not.toContain("Reply ONLY in this XML format");
    expect(d.artefactAnalysisSystemPromptInstruction).not.toContain("<image_description>");
    // The partition preamble carries the judge's persona + component
    // definition — example-free by convention (worked-example pairs bias the
    // model toward the example domains).
    expect(d.partitionSystemPromptInstruction.length).toBeGreaterThan(0);
    expect(d.partitionSystemPromptInstruction).toContain("distinct");
    expect(d.partitionSystemPromptInstruction).not.toMatch(/\bjute\b|\bcrimson\b|\bsynthetic lining\b/);
    // Recall-first defaults: a wide net into the vision judge (validation
    // always runs — the embedding rank alone can't judge visual correctness).
    expect(d.vocabNetCount).toBe(50);
    expect(d.vocabShortlistCount).toBe(3);
    // The validation-off mode is gone; its settings keys must not resurface.
    expect("validationEnabled" in d).toBe(false);
    expect("vocabMinSimilarity" in d).toBe(false);
    expect(d.providers).toEqual([]);
    expect(d.embeddingProviders).toEqual([]);
    expect(d.activeProvider).toBeNull();
    expect(d.fieldPromptDefinitionsBackfilled).toBe(true);
  });
});

describe("vocab counting definitions", () => {
  it("matches each seeded vocab field family, case-insensitively", () => {
    expect(vocabDefinitionFor("Material")).toContain("distinct substance");
    expect(vocabDefinitionFor("Colour")).toContain("colour family");
    expect(vocabDefinitionFor("Color")).toContain("colour family"); // US spelling
    expect(vocabDefinitionFor("Shape")).toContain("silhouette");
    expect(vocabDefinitionFor("Technique")).toContain("making process");
    expect(vocabDefinitionFor("Place")).toContain("broadest known origin");
    expect(vocabDefinitionFor("Obj./Work type")).toContain("object kind");
    // Renamed variants keep their family clause via substring matching.
    expect(vocabDefinitionFor("Wood Material")).toContain("distinct substance");
  });

  it("falls back to the generic sentence for unknown families", () => {
    expect(vocabDefinitionFor("Subject")).toContain("genuinely distinct kind");
    expect(vocabDefinitionFor("Period")).toContain("genuinely distinct kind");
  });

  it("keeps all counting sentences structural — no named worked-example pairs", () => {
    const names = ["Material", "Colour", "Shape", "Technique", "Place", "Obj./Work type", "Subject"];
    for (const name of names) {
      const d = vocabDefinitionFor(name);
      expect(d, name).not.toMatch(/crimson|rosewood|oak|maroon/i);
    }
  });

  it("seeds every vocab field's prompt with its definition (plus any custom guidance)", () => {
    for (const f of _DEF_FIELDS) {
      if (f.type !== "vocab") continue;
      expect(f.prompt, f.name).toContain(vocabDefinitionFor(f.name));
    }
    // Existing custom guidance is preserved alongside the definition.
    const technique = _DEF_FIELDS.find((f) => f.name === "Technique")!;
    expect(technique.prompt).toContain("never use generic terms");
  });

  it("seedEmptyVocabPrompts fills only empty vocab prompts, never open fields or non-empty ones", () => {
    const field = (over: Partial<CatalogueField>): CatalogueField => ({
      id: "x", name: "Material", type: "vocab", prompt: "", vocabSources: [], maxComponents: 1, netCount: null, shortlistCount: null, ...over,
    });
    const out = seedEmptyVocabPrompts([
      field({}), // empty vocab → filled
      field({ prompt: "my own words" }), // non-empty vocab → untouched
      field({ name: "Date/Period", type: "open" }), // open → untouched
    ]);
    expect(out[0].prompt).toBe(vocabDefinitionFor("Material"));
    expect(out[1].prompt).toBe("my own words");
    expect(out[2].prompt).toBe("");
  });
});
