import { describe, expect, it } from "vitest";
import type { VocabSource } from "./types";
import { enrichFields, labelField, roleAffectsRetrieval, termField, termFieldName, toRustSyncFields } from "./vocabColumnRoles";

function source(fields: VocabSource["fields"]): VocabSource {
  return { id: "s", name: "", files: [], fields, embedding: { status: "never", providerId: null, model: null, lastSyncedAt: null, rowsEmbedded: null, lastError: null } };
}

describe("vocabColumnRoles", () => {
  const s = source([
    { name: "Term", role: "term" },
    { name: "Gloss", role: "enrich" },
    { name: "Title", role: "label" },
    { name: "ID", role: "off" },
  ]);

  it("derives the term column and its name", () => {
    expect(termField(s)?.name).toBe("Term");
    expect(termFieldName(s)).toBe("Term");
    expect(termFieldName(source([]))).toBeNull();
  });

  it("derives enrichment and label columns", () => {
    expect(enrichFields(s).map((f) => f.name)).toEqual(["Gloss"]);
    expect(labelField(s)).toBe("Title");
    expect(labelField(source([]))).toBeNull();
  });

  it("maps to the Rust sync contract: term + enrich reach the embedding", () => {
    expect(toRustSyncFields(s)).toEqual([
      { name: "Term", includeForAI: true },
      { name: "Gloss", includeForAI: true },
      { name: "Title", includeForAI: false },
      { name: "ID", includeForAI: false },
    ]);
  });

  it("classifies which roles affect retrieval", () => {
    expect(roleAffectsRetrieval("term")).toBe(true);
    expect(roleAffectsRetrieval("enrich")).toBe(true);
    expect(roleAffectsRetrieval("label")).toBe(false);
    expect(roleAffectsRetrieval("off")).toBe(false);
  });
});
