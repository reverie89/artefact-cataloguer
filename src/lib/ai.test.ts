import { describe, expect, it } from "vitest";

import {
  applyEmbeddingConnectionTest,
  baseUrlProblem,
  downgradeKeylessConnOk,
  embeddingModelOptions,
  embeddingProviderEndpoints,
  embeddingTemplateError,
  findUnsyncedVocabField,
  findVocabFieldWithoutEmbedding,
  providerEndpoints,
  recordForAI,
  selectedModelLacksImageInput,
  toRustEmbeddingProvider,
} from "./ai";
import { _DEF } from "../app/defaults";
import type { ArtefactField, CatalogueField, EmbeddingProvider, Provider, Settings, VocabEmbeddingStatus, VocabSource } from "../app/types";

function baseSettings(fields: CatalogueField[], vocabSources: VocabSource[], overrides: Partial<Settings> = {}): Settings {
  return { ..._DEF(), fields, vocabSources, ...overrides };
}

function embedding(status: VocabEmbeddingStatus["status"], model: string | null = null): VocabEmbeddingStatus {
  return { status, providerId: null, model, lastSyncedAt: null, rowsEmbedded: null, lastError: null };
}

function vocabField(id: string, name: string, vocabSources: string[]): CatalogueField {
  return { id, name, type: "vocab", prompt: "", vocabSources, maxComponents: 1, netCount: null, shortlistCount: null };
}

function embeddingProvider(id: string, model: string): EmbeddingProvider {
  return { id, name: id, baseUrl: "https://example.test/v1/embeddings", apiKey: "k", model };
}

function source(id: string, name: string, opts: Partial<VocabSource>): VocabSource {
  return {
    id, name, files: [], fields: [],
    embedding: embedding("never"), ...opts,
  };
}

describe("recordForAI", () => {
  const fields: ArtefactField[] = [
    { id: "a", name: "Material", role: "value", description: "", prompt: "", includeForAI: true, includeInExport: true, useColumnLetter: false, column: "" },
    { id: "b", name: "Internal Notes", role: "value", description: "", prompt: "", includeForAI: false, includeInExport: true, useColumnLetter: false, column: "" },
    { id: "c", name: "Curator's notes", role: "value", description: "", prompt: "", includeForAI: true, includeInExport: false, useColumnLetter: false, column: "" },
  ];

  it("keeps only configured columns with Include for AI on", () => {
    const record = { Material: "bronze", "Internal Notes": "private", "Curator's notes": "fine piece", Unconfigured: "dropped" };
    expect(recordForAI(record, fields)).toEqual({ Material: "bronze", "Curator's notes": "fine piece" });
  });

  it("matches headers case-insensitively, preserving the record's key casing", () => {
    expect(recordForAI({ MATERIAL: "bronze" }, fields)).toEqual({ MATERIAL: "bronze" });
  });

  it("returns an empty record when no column is configured", () => {
    expect(recordForAI({ Material: "bronze" }, [])).toEqual({});
  });
});

describe("findUnsyncedVocabField", () => {
  it("flags a field whose source has never been synced", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("never") })]
    );
    expect(findUnsyncedVocabField(s)).toEqual({
      fieldName: "Material",
      sourceName: "Material Thesaurus",
      reason: "not-synced",
      embeddedModel: null,
      activeModel: null,
    });
  });

  it("flags a stale source (files/fields changed since the last sync)", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("stale") })]
    );
    expect(findUnsyncedVocabField(s)).not.toBeNull();
  });

  it("flags a source whose last sync errored", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("error") })]
    );
    expect(findUnsyncedVocabField(s)).not.toBeNull();
  });

  it("flags a synced source embedded with a different model than the active provider", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("synced", "old-model") })],
      { embeddingProviders: [embeddingProvider("p1", "new-model")], activeEmbeddingProvider: "p1" }
    );
    expect(findUnsyncedVocabField(s)).toEqual({
      fieldName: "Material",
      sourceName: "Material Thesaurus",
      reason: "model-changed",
      embeddedModel: "old-model",
      activeModel: "new-model",
    });
  });

  it("accepts a synced source embedded with the active provider's model", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("synced", "same-model") })],
      { embeddingProviders: [embeddingProvider("p1", "same-model")], activeEmbeddingProvider: "p1" }
    );
    expect(findUnsyncedVocabField(s)).toBeNull();
  });

  it("does not flag a fully synced source", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("synced") })]
    );
    expect(findUnsyncedVocabField(s)).toBeNull();
  });

  it("ignores open-ended fields entirely", () => {
    const s = baseSettings(
      [{ id: "f1", name: "Description", type: "open", prompt: "", vocabSources: ["v1"], maxComponents: 1, netCount: null, shortlistCount: null }],
      [source("v1", "Material Thesaurus", { embedding: embedding("never") })]
    );
    expect(findUnsyncedVocabField(s)).toBeNull();
  });

  it("finds the first unsynced source across multiple fields", () => {
    const s = baseSettings(
      [vocabField("f1", "Style", ["v1"]), vocabField("f2", "Technique", ["v2"])],
      [
        source("v1", "Style Thesaurus", { embedding: embedding("synced") }),
        source("v2", "Technique Thesaurus", { embedding: embedding("never") }),
      ]
    );
    expect(findUnsyncedVocabField(s)).toEqual({
      fieldName: "Technique",
      sourceName: "Technique Thesaurus",
      reason: "not-synced",
      embeddedModel: null,
      activeModel: null,
    });
  });
});

describe("embeddingModelOptions", () => {
  it("passes the full list through when image-input metadata is unknown", () => {
    expect(embeddingModelOptions(["a", "b"], null)).toEqual(["a", "b"]);
  });

  it("filters to the image-capable intersection when metadata is known", () => {
    expect(embeddingModelOptions(["a", "b", "c"], ["b", "c", "unlisted"])).toEqual(["b", "c"]);
  });

  it("returns an empty list when no advertised model accepts image input", () => {
    // No fallback: every full-list option would hard-fail the row anyway.
    expect(embeddingModelOptions(["a", "b"], [])).toEqual([]);
  });
});

describe("selectedModelLacksImageInput", () => {
  it("is false without a selection or without metadata", () => {
    expect(selectedModelLacksImageInput("", ["a"])).toBe(false);
    expect(selectedModelLacksImageInput("a", null)).toBe(false);
  });

  it("is true only when the selected model is absent from the image-capable list", () => {
    expect(selectedModelLacksImageInput("a", ["b"])).toBe(true);
    // Known-empty metadata ("nothing accepts image input"): any pick lacks it.
    expect(selectedModelLacksImageInput("a", [])).toBe(true);
    expect(selectedModelLacksImageInput("a", ["a", "b"])).toBe(false);
  });
});

describe("findVocabFieldWithoutEmbedding", () => {
  it("flags a vocab field when no embedding provider is active", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("synced") })]
    );
    expect(findVocabFieldWithoutEmbedding(s)).toEqual({ fieldName: "Material" });
  });

  it("is null when an embedding provider is active", () => {
    const s = baseSettings(
      [vocabField("f1", "Material", ["v1"])],
      [source("v1", "Material Thesaurus", { embedding: embedding("synced") })]
    );
    s.embeddingProviders = [{ id: "ep1", name: "Emb", baseUrl: "", apiKey: "", model: "" }];
    s.activeEmbeddingProvider = "ep1";
    expect(findVocabFieldWithoutEmbedding(s)).toBeNull();
  });

  it("is null when there are no vocab fields at all", () => {
    const s = baseSettings([], []);
    expect(findVocabFieldWithoutEmbedding(s)).toBeNull();
  });

  it("ignores a vocab field with no attached sources", () => {
    // A vocab field with no sources has nothing to search — it doesn't need an
    // embedding provider any more than an open field does.
    const s = baseSettings([vocabField("f1", "Material", [])], []);
    expect(findVocabFieldWithoutEmbedding(s)).toBeNull();
  });
});

describe("downgradeKeylessConnOk", () => {
  // A settings.json moved from another install arrives with connStatus "ok"
  // whose API key didn't come along (keys live in the .env file beside the
  // binary). The Test Connection button itself refuses a keyless provider, so
  // those claims are dead on arrival — degrade to "err" at startup.
  function chatProvider(opts: Partial<Provider>): Provider {
    return { id: "p", name: "", baseUrl: "https://example.test/v1", apiKey: "k", model: "m", ...opts };
  }

  it("degrades a keyless provider's persisted ok to err", () => {
    const out = downgradeKeylessConnOk([chatProvider({ apiKey: "", connStatus: "ok" })]);
    expect(out).toEqual([chatProvider({ apiKey: "", connStatus: "err" })]);
  });

  it("downgrades only the offending entries in a mixed list", () => {
    const keyed = chatProvider({ id: "a", connStatus: "ok" });
    const keyless = chatProvider({ id: "b", apiKey: "", connStatus: "ok" });
    const out = downgradeKeylessConnOk([keyed, keyless]);
    expect(out[0]).toBe(keyed);
    expect(out[1].connStatus).toBe("err");
  });

  it("returns the same array reference when nothing needs downgrading", () => {
    const providers = [
      chatProvider({ connStatus: "ok" }),
      chatProvider({ id: "b", apiKey: "", connStatus: "err" }),
      chatProvider({ id: "c" }), // connStatus undefined
    ];
    expect(downgradeKeylessConnOk(providers)).toBe(providers);
  });

  it("works on embedding providers through the same structural shape", () => {
    const emb = { id: "e", name: "", baseUrl: "https://example.test/v1", apiKey: "", model: "m", imageInputModels: null, connStatus: "ok" } as const;
    const out = downgradeKeylessConnOk([emb]);
    expect(out[0].connStatus).toBe("err");
  });
});

describe("providerEndpoints", () => {
  it("uses chat/completions by default and per-family versioned paths otherwise", () => {
    expect(providerEndpoints({ baseUrl: "https://api.test/v1", apiFormat: undefined }).completions).toBe("https://api.test/v1/chat/completions");
    expect(providerEndpoints({ baseUrl: "https://api.test", apiFormat: "anthropic" }).completions).toBe("https://api.test/v1/messages");
    expect(providerEndpoints({ baseUrl: "https://api.test", apiFormat: "gemini" }).completions).toBe("https://api.test/v1beta/interactions");
  });

  it("posts to the custom family's base URL verbatim", () => {
    expect(
      providerEndpoints({ baseUrl: "https://vision.example.com/platform/gpt-6-luna/", apiFormat: "custom" }).completions,
    ).toBe("https://vision.example.com/platform/gpt-6-luna");
  });
});

describe("applyEmbeddingConnectionTest", () => {
  const tested = { id: "e1", name: "e1", baseUrl: "https://example.test/v1/embeddings", apiKey: "k", model: "old", modelOptions: ["old"], imageInputModels: null };

  it("applies a fresh list and keeps a model it still advertises", () => {
    expect(applyEmbeddingConnectionTest(tested, { ok: "", models: ["old", "new"], image_input: ["new"] })).toEqual({
      model: "old", modelOptions: ["old", "new"], imageInputModels: ["new"], connStatus: "ok",
    });
  });

  it("refreshes the list on a failed model check and reports err", () => {
    // The provider was reached, so its list must still reach the picker.
    expect(applyEmbeddingConnectionTest(tested, { ok: "", models: ["old", "new"], image_input: null, error: "HTTP 404: no endpoints" })).toEqual({
      model: "old", modelOptions: ["old", "new"], imageInputModels: null, connStatus: "err",
    });
  });

  it("clears a model a fresh list no longer advertises", () => {
    expect(applyEmbeddingConnectionTest(tested, { ok: "", models: ["new"], image_input: null, error: "stale pick" })).toEqual({
      model: "", modelOptions: ["new"], imageInputModels: null, connStatus: "err",
    });
  });

  it("keeps the list and model when no listing was available", () => {
    // An empty list means nothing was listed — it must not wipe the card.
    expect(applyEmbeddingConnectionTest(tested, { ok: "", models: [], image_input: null })).toEqual({
      model: "old", modelOptions: ["old"], imageInputModels: null, connStatus: "ok",
    });
  });
});

describe("toRustEmbeddingProvider", () => {
  it("defaults the format and sends empty custom fields for a native provider", () => {
    expect(toRustEmbeddingProvider(embeddingProvider("e1", "m"))).toEqual({
      name: "e1", baseUrl: "https://example.test/v1/embeddings", apiKey: "k", model: "m",
      apiFormat: "openai", authHeader: "", requestsPerMinute: 0, textTemplate: "", imageTemplate: "",
    });
  });

  it("carries a custom provider's typed fields", () => {
    const custom: EmbeddingProvider = {
      ...embeddingProvider("e1", "m"), apiFormat: "custom", authHeader: "x-api-key", textTemplate: '{"input":"{{input}}"}', imageTemplate: '{"image":"{{image}}"}',
    };
    expect(toRustEmbeddingProvider(custom)).toMatchObject({
      apiFormat: "custom", authHeader: "x-api-key", textTemplate: '{"input":"{{input}}"}', imageTemplate: '{"image":"{{image}}"}',
    });
  });
});

describe("embeddingProviderEndpoints", () => {
  it("posts a custom provider's base URL as-is and has no model listing", () => {
    expect(embeddingProviderEndpoints({ baseUrl: "https://gw.example/embed/", apiFormat: "custom" })).toEqual({
      embeddings: "https://gw.example/embed", models: "",
    });
  });
});

describe("embeddingTemplateError", () => {
  // Mirrors Rust's embeddings/custom.rs, which raises the same rules at sync
  // time; these cases track its unit tests.
  const validText = '{\n  "model": "{{model}}",\n  "input": "{{input}}"\n}';
  const validImage = '{\n  "model": "{{model}}",\n  "image": "data:{{mime}};base64,{{image}}"\n}';

  it("accepts a text request whose whole value is the input token, at any depth", () => {
    expect(embeddingTemplateError("text", validText)).toBeNull();
    expect(embeddingTemplateError("text", '{"body":{"texts":["{{input}}"]}}')).toBeNull();
  });

  it("names each text-request defect", () => {
    expect(embeddingTemplateError("text", "  ")).toBe("Needs a text request");
    expect(embeddingTemplateError("text", "{ not json")).toBe("Text request must be valid JSON");
    expect(embeddingTemplateError("text", '{"model":"{{model}}"}')).toBe('Text request must include "{{input}}"');
    expect(embeddingTemplateError("text", '{"input":"prefix {{input}}"}')).toBe(
      "Text request must use {{input}} as a whole value — it becomes the batch as a JSON array",
    );
    expect(embeddingTemplateError("text", '{"input":"{{input}}","type":"{{mime}}"}')).toBe(
      "Text request carries texts only — remove {{image}} and {{mime}}",
    );
  });

  it("accepts an image request carrying the image token inside a longer string", () => {
    expect(embeddingTemplateError("image", validImage)).toBeNull();
  });

  it("names each image-request defect", () => {
    expect(embeddingTemplateError("image", "")).toBe("Needs an image request");
    expect(embeddingTemplateError("image", "[")).toBe("Image request must be valid JSON");
    expect(embeddingTemplateError("image", '{"model":"{{model}}"}')).toBe('Image request must include "{{image}}"');
    expect(embeddingTemplateError("image", '{"image":"{{image}}","text":"{{input}}"}')).toBe(
      "Image request can't use {{input}} — it carries an image",
    );
  });
});

describe("baseUrlProblem", () => {
  it("accepts https anywhere and loopback/LAN plain http", () => {
    expect(baseUrlProblem("https://api.openai.com/v1")).toBeNull();
    expect(baseUrlProblem("https://gateway.example")).toBeNull();
    expect(baseUrlProblem("http://localhost:11434")).toBeNull();
    expect(baseUrlProblem("http://127.0.0.1:8080")).toBeNull();
    expect(baseUrlProblem("http://[::1]:11434")).toBeNull();
    expect(baseUrlProblem("http://192.168.1.50:8000")).toBeNull();
    expect(baseUrlProblem("http://10.0.0.5")).toBeNull();
    expect(baseUrlProblem("http://[fd00::5]:8000")).toBeNull();
  });

  it("rejects public plain http with the rule", () => {
    expect(baseUrlProblem("http://example.com")).toBe(
      "Base URL must be https:// — plain http is allowed only for localhost and LAN addresses",
    );
    expect(baseUrlProblem("http://8.8.8.8")).toContain("https://");
    expect(baseUrlProblem("http://sub.attacker.example")).toContain("https://");
  });

  it("rejects other schemes, embedded credentials and garbage", () => {
    expect(baseUrlProblem("ftp://example.com")).toBe("Only http:// and https:// addresses are allowed");
    expect(baseUrlProblem("localhost:11434")).toBe("Only http:// and https:// addresses are allowed");
    expect(baseUrlProblem("https://user:pass@api.example.com")).toBe(
      "Remove the user:password part from the address",
    );
    expect(baseUrlProblem("not a url")).toBe("Needs a valid URL starting with http:// or https://");
    expect(baseUrlProblem("   ")).toBe("Needs a valid URL starting with http:// or https://");
  });
});
