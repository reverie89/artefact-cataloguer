// Runtime validation schemas for untrusted settings JSON.
//
// The one untrusted entry point is the persisted `settings.json` (`loadState`,
// which may be hand-edited or come from an older schema). It is validated here
// before it is trusted as `Settings`, instead of being `JSON.parse`d and cast.

import { z } from "zod";

const fieldType = z.enum(["open", "vocab"]);
const apiFormat = z.enum(["openai", "anthropic", "gemini", "custom"]);
const embeddingApiFormat = z.enum(["openai", "gemini", "custom"]);
const thinkingEffort = z.enum(["low", "medium", "high"]);

const CatalogueFieldSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: fieldType,
  prompt: z.string(),
  vocabSources: z.array(z.string()),
  // `.default(1)` so settings written before this field existed load cleanly —
  // an absent key reads as 1 (single: the AI picks only the top match).
  maxComponents: z.number().int().min(0).default(1),
  // `.default(null)` so settings written before per-field retrieval overrides
  // existed load cleanly — an absent key reads as "use the global counts".
  netCount: z.number().int().min(1).max(100).nullable().default(null),
  shortlistCount: z.number().int().min(1).nullable().default(null),
});

const VocabSourceFileSchema = z.object({
  id: z.string(),
  filename: z.string(),
  addedDate: z.string(),
  sizeBytes: z.number(),
  rowCountLast: z.number().optional(),
  enrichmentGuidance: z.string().optional(),
});

const vocabColumnRole = z.enum(["term", "label", "enrich", "off"]);

const VocabSourceFieldSchema = z.object({
  name: z.string(),
  // `.default("off")` so settings written before roles existed load cleanly —
  // the raw-JSON pre-pass in lib/store.ts derives real roles from the old
  // shape before this schema sees them; the default covers anything else.
  role: vocabColumnRole.default("off"),
});

const VocabEmbeddingStatusSchema = z.object({
  status: z.enum(["never", "stale", "syncing", "synced", "error"]),
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  rowsEmbedded: z.number().nullable(),
  lastError: z.string().nullable(),
});

const VocabSourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  files: z.array(VocabSourceFileSchema),
  fields: z.array(VocabSourceFieldSchema),
  embedding: VocabEmbeddingStatusSchema,
});

const ProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  baseUrl: z.string(),
  apiKey: z.string(),
  model: z.string(),
  modelOptions: z.array(z.string()).optional(),
  apiFormat: apiFormat.optional(),
  thinking: thinkingEffort.optional(),
  connStatus: z.enum(["ok", "err", "untested"]).optional(),
  requestsPerMinute: z.number().int().positive().optional(),
  // Custom-format-only fields; absent for every other format (and for custom
  // providers saved before they existed).
  authHeader: z.string().optional(),
  bodyTemplate: z.string().optional(),
  bodyKind: z.enum(["json", "multipart"]).optional(),
  formFields: z
    .array(
      z.object({
        key: z.string(),
        // `.default("text")` so rows saved before the type existed load cleanly.
        type: z.enum(["text", "file"]).default("text"),
        value: z.string().optional(),
      }),
    )
    .optional(),
});

const EmbeddingProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  baseUrl: z.string(),
  apiKey: z.string(),
  model: z.string(),
  modelOptions: z.array(z.string()).optional(),
  // `.optional()` so settings written before this field existed load cleanly —
  // an absent key reads as "input modalities unknown" (no picker filtering).
  imageInputModels: z.array(z.string()).nullable().optional(),
  apiFormat: embeddingApiFormat.optional(),
  connStatus: z.enum(["ok", "err", "untested"]).optional(),
  requestsPerMinute: z.number().int().positive().optional(),
  // Custom-format-only fields; absent for every other format (and for custom
  // providers saved before they existed).
  authHeader: z.string().optional(),
  textTemplate: z.string().optional(),
  imageTemplate: z.string().optional(),
});

const ArtefactFieldSchema = z.object({
  id: z.string(),
  name: z.string(),
  // `.default("value")` so settings written before the role existed load with
  // every column an ordinary record column — the one-time role migration in
  // lib/store.ts then designates the image column before this schema parses.
  role: z.enum(["value", "image"]).default("value"),
  description: z.string(),
  // `.default("")` so settings.json written before this field existed load
  // cleanly — an absent key reads as "no per-column analysis guidance".
  prompt: z.string().default(""),
  // `.default(true)` so settings written before this field existed load with
  // every column exporting (the opt-out default) — no separate migration step.
  includeInExport: z.boolean().default(true),
  // Same back-compat: settings written before this field existed load with
  // every configured column sent to the AI — the pre-toggle behaviour.
  includeForAI: z.boolean().default(true),
  // `.default(false)` so settings written before this field existed load
  // cleanly — an absent key reads as "identify by Header Text" (the default).
  useColumnLetter: z.boolean().default(false),
  // `.default("")` so settings written before this field existed load cleanly —
  // an absent key reads as "no letter binding" (name-based identification).
  column: z.string().default(""),
});

/**
 * Full `Settings` shape — the base `PersistedSettingsSchema` relaxes for
 * older settings files.
 */
const SettingsSchema = z.object({
  artefactAnalysisSystemPromptInstruction: z.string(),
  partitionSystemPromptInstruction: z.string(),
  vocabNetCount: z.number(),
  vocabShortlistCount: z.number(),
  fields: z.array(CatalogueFieldSchema),
  vocabSources: z.array(VocabSourceSchema),
  providers: z.array(ProviderSchema),
  activeProvider: z.string().nullable(),
  embeddingProviders: z.array(EmbeddingProviderSchema),
  activeEmbeddingProvider: z.string().nullable(),
  artefactFields: z.array(ArtefactFieldSchema),
  fieldPromptDefinitionsBackfilled: z.boolean(),
  imageColumnPromptBackfilled: z.boolean(),
  knownLatestVersion: z.string(),
});

/**
 * Tolerant variant for `loadState`: every field is optional so an older or
 * hand-edited `settings.json` parses, then `withDefaultSettings` fills gaps.
 * This validates element *shapes* (each provider/field is well-formed) without
 * rejecting a file merely for missing top-level keys.
 *
 * Note: the legacy `vocabularyLists` key (pre-VocabSource settings files) is
 * migrated to `vocabSources` by a raw-JSON pre-pass in lib/store.ts, *before*
 * this schema ever sees the object — so this schema only ever validates the
 * current `vocabSources` shape, not the old one. The pre-rename
 * `visionSystemPromptInstruction` key is likewise renamed to
 * `artefactAnalysisSystemPromptInstruction` by a pre-pass, carrying the user's
 * custom prompt across the stage rename.
 *
 * The pre-XML-pipeline keys `systemPromptInstruction` and
 * `systemPromptContractOverride` (the old prompt + JSON contract) are
 * accepted here for back-compat but dropped by `withDefaultSettings` — the JSON
 * contract is fundamentally replaced by the fixed XML contract in Rust.
 */
export const PersistedSettingsSchema = SettingsSchema.partial({
  artefactAnalysisSystemPromptInstruction: true,
  partitionSystemPromptInstruction: true,
  vocabNetCount: true,
  vocabShortlistCount: true,
  activeProvider: true,
  activeEmbeddingProvider: true,
  // Optional so settings written before the flag existed load cleanly — an
  // absent key reads as "the one-time prompt backfill has not run yet".
  fieldPromptDefinitionsBackfilled: true,
  // Same back-compat: an absent key reads as "the image prompt backfill has
  // not run yet".
  imageColumnPromptBackfilled: true,
  // Optional so settings written before the update-check flag existed load
  // cleanly — an absent key reads as "no release seen yet".
  knownLatestVersion: true,
})
  .extend({
    // Arrays are optional so an absent key produces `undefined` (not `[]`).
    // `withDefaultSettings` seeds them from `_DEF()` when undefined, preserving
    // an explicit `[]` the user may have intentionally saved.
    fields: z.array(CatalogueFieldSchema).optional(),
    vocabSources: z.array(VocabSourceSchema).optional(),
    providers: z.array(ProviderSchema).optional(),
    embeddingProviders: z.array(EmbeddingProviderSchema).optional(),
    artefactFields: z.array(ArtefactFieldSchema).optional(),
    // Deprecated pre-XML-pipeline keys: accepted so old files load, then
    // dropped. They are not part of Settings and never reach the reducer.
    systemPromptInstruction: z.string().optional(),
    systemPromptContractOverride: z.string().optional(),
  })
  .passthrough();
