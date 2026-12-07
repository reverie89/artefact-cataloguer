// Persistence bridge: load/save the single settings file beside the binary
// via the Rust `load_state` / `save_state` commands. No localStorage.

import { invoke } from "@tauri-apps/api/core";
import { _DEF, _DEF_ARTEFACT_ANALYSIS_SYSTEM_PROMPT_INSTRUCTION, _DEF_IMAGE_COLUMN_PROMPT, _DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION, IMAGE_PANE_W, SOURCE_LABEL_W, normalizeArtefactField, seedEmptyVocabPrompts } from "../app/defaults";
import { isImageRoleName } from "./spreadsheet";
import { PersistedSettingsSchema } from "../app/schema";
import type { Settings, StateBundle, VocabSource } from "../app/types";

export interface LoadedState {
  settings: Settings;
  darkMode: boolean;
  zoom: number;
  sourceLabelW: number;
  imagePaneW: number;
}

/** Shape of a pre-upgrade `VocabList` — the only fields the migration reads. */
interface LegacyVocabList {
  id: string;
  filename?: string;
  name?: string;
  termData?: string[];
  uploadDate?: string;
}

/**
 * Migrate a raw persisted settings object's old `vocabularyLists` key (one
 * file = one flat term array) to the current `vocabSources` shape, *before*
 * `PersistedSettingsSchema` ever sees it — the schema only ever validates the
 * current shape. No-op when `vocabSources` is already present (current-format
 * file) or `vocabularyLists` is absent (fresh install / already migrated).
 *
 * The old flat `termData` isn't reconstructable into a real uploaded file, so
 * it's dropped here — the migrated source starts empty (no files, no synced
 * index) and the user re-adds real files and syncs it, same as any other
 * fresh source.
 */
export function migrateLegacyVocabularyLists(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const obj = raw as Record<string, unknown>;
  if (obj.vocabSources !== undefined || !Array.isArray(obj.vocabularyLists)) return raw;
  const migrated: VocabSource[] = (obj.vocabularyLists as LegacyVocabList[]).map((vl) => ({
    id: vl.id,
    name: vl.name || vl.filename?.replace(/\.[^.]+$/, "") || "Untitled source",
    files: [],
    fields: [],
    embedding: {
      status: "never",
      providerId: null, model: null, lastSyncedAt: null, rowsEmbedded: null, lastError: null,
    },
  }));
  const { vocabularyLists: _drop, ...rest } = obj;
  void _drop;
  return { ...rest, vocabSources: migrated };
}

/**
 * Always-run pre-pass (after {@link migrateLegacyVocabularyLists}) that rewrites
 * a persisted settings object into the current vocab shape, before schema
 * validation:
 * - strips the removed `builtin`/`legacyTerms` source fields;
 * - rewrites a lingering `status: "legacy"` to `"never"`;
 * - converts the old column shape — per-column `includeForAI` plus
 *   source-level `ingestionField`/`labelField`/`badgeField` — into per-column
 *   `role` (ingestion → "term", label column → "label", other includeForAI
 *   columns → "enrich", everything else "off") and drops the three
 *   source-level keys.
 * A no-op on settings already in the current shape. Without this, a
 * settings.json written before a removal would fail
 * `PersistedSettingsSchema.safeParse` (an unrelated extra field on a
 * strict-ish shape) and `loadState` would fall back to a full defaults reset —
 * wiping providers/fields/everything, not just vocab.
 */
export function stripBuiltinLegacyVocabFields(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.vocabSources)) return raw;
  const stripped = (obj.vocabSources as Record<string, unknown>[]).map((vs) => {
    const { builtin: _b, legacyTerms: _l, ...rest } = vs;
    void _b; void _l;
    const embedding = rest.embedding as Record<string, unknown> | undefined;
    const fixedEmbedding = embedding?.status === "legacy" ? { ...embedding, status: "never" } : embedding;
    // Column roles: old shape (includeForAI flags + source-level role keys)
    // → per-column `role`. No-op once `role` is present on the columns.
    const fields = rest.fields;
    const ingestionField = typeof rest.ingestionField === "string" ? rest.ingestionField : null;
    const labelField = typeof rest.labelField === "string" ? rest.labelField : null;
    if (Array.isArray(fields) && fields.some((f) => (f as Record<string, unknown>).includeForAI !== undefined)) {
      const typed = (fields as Record<string, unknown>[]).map((f) => {
        const name = typeof f.name === "string" ? f.name : "";
        const role =
          name === ingestionField
            ? "term"
            : name === labelField
              ? "label"
              : f.includeForAI === true
                ? "enrich"
                : "off";
        return { name, role };
      });
      const { ingestionField: _i, labelField: _l2, badgeField: _b2, ...sourceRest } = rest;
      void _i; void _l2; void _b2;
      return {
        ...sourceRest,
        ...(fixedEmbedding ? { embedding: fixedEmbedding } : {}),
        fields: typed,
      };
    }
    if (fixedEmbedding && fixedEmbedding !== embedding) {
      return { ...rest, embedding: fixedEmbedding };
    }
    return rest;
  });
  return { ...obj, vocabSources: stripped };
}

/**
 * Rename a raw persisted settings object's pre-rename `visionSystemPromptInstruction`
 * key to `artefactAnalysisSystemPromptInstruction` (the artefact-analysis stage's
 * former name), *before* schema validation — carrying the user's custom system
 * prompt across the rename instead of silently reverting it to the default. The
 * old key is always stripped so it never rides back into saved settings; a no-op
 * on settings without it (fresh install / already migrated).
 */
export function migrateLegacyVisionPromptKey(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const obj = raw as Record<string, unknown>;
  if (obj.visionSystemPromptInstruction === undefined) return raw;
  const { visionSystemPromptInstruction: legacy, ...rest } = obj;
  void legacy;
  if (rest.artefactAnalysisSystemPromptInstruction !== undefined) return rest;
  return { ...rest, artefactAnalysisSystemPromptInstruction: legacy };
}

/** The first line of the old default system prompt's reply-contract block.
 *  Everything from this marker to the end of a stored prompt predates the
 *  contract moving into Rust (`build_unified_prompt`), so the cleanup cuts it
 *  — including reworded variants: the tail after the marker is the format
 *  template by construction. */
const LEGACY_REPLY_CONTRACT_MARKER = "Reply ONLY in this XML format";

/**
 * One-time cleanup, applied on every load (debug and release alike): remove
 * the reply-contract block a stored system prompt still carries from the days
 * when the format template lived in the editable preamble. The contract is
 * now Rust-appended (`build_unified_prompt`) and must not drift against an
 * editable copy. Idempotent; prompts without the marker are untouched.
 */
export function stripLegacyReplyContract(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const obj = raw as Record<string, unknown>;
  const prompt = obj.artefactAnalysisSystemPromptInstruction;
  if (typeof prompt !== "string") return raw;
  const marker = prompt.indexOf(LEGACY_REPLY_CONTRACT_MARKER);
  if (marker === -1) return raw;
  return { ...obj, artefactAnalysisSystemPromptInstruction: prompt.slice(0, marker).trimEnd() };
}

/**
 * One-time migration to the image column's `role: "image"` designation, for
 * settings saved before the role existed (those columns carried no `role`
 * key, which the schema defaults to `"value"`). Designates the column whose
 * name matched the old name-based image role; if none matches, the first
 * column — every settings file ships with a image-column candidate, so a
 * designation always exists. Collapses stray duplicates. Idempotent.
 */
export function migrateArtefactImageRole(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const obj = raw as Record<string, unknown>;
  const fields = obj.artefactFields;
  if (!Array.isArray(fields) || fields.length === 0) return raw;
  let designated = false;
  let changed = false;
  const typed = fields.map((f) => {
    if (typeof f !== "object" || f === null) return f;
    const col = f as Record<string, unknown>;
    if (col.role === "image") {
      if (!designated) {
        designated = true;
        return col;
      }
      changed = true;
      return { ...col, role: "value" };
    }
    if (!designated && (col.role === undefined || col.role === "value") && isImageRoleName(typeof col.name === "string" ? col.name : "")) {
      designated = true;
      changed = true;
      return { ...col, role: "image" };
    }
    return col;
  });
  if (!designated) {
    const first = typed[0];
    if (typeof first === "object" && first !== null) {
      (typed[0] as Record<string, unknown>) = { ...(first as Record<string, unknown>), role: "image" };
      changed = true;
    }
  }
  return changed ? { ...obj, artefactFields: typed } : raw;
}

/** Parse a stringified px width from the persisted bundle: clamp to
 *  [min, max], fall back on anything unparseable — bundle values are
 *  hand-editable and may predate the key. */
export function parsePixelWidth(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw === undefined ? NaN : parseFloat(raw);
  return isNaN(n) ? fallback : Math.max(min, Math.min(max, n));
}

/** Read the persisted bundle, falling back to defaults if anything is off. */
export async function loadState(): Promise<LoadedState> {
  try {
    const bundle = await invoke<StateBundle>("load_state");
    // Validate the persisted (hand-editable, possibly older-schema) settings
    // before trusting them, instead of casting blindly. Legacy vocab lists are
    // migrated, the legacy prompt-instruction key renamed, the image column's
    // role designated, and the stale reply contract stripped from stored
    // prompts first so the schema only ever sees the current shape.
    const migrated = stripLegacyReplyContract(
      migrateArtefactImageRole(
        migrateLegacyVisionPromptKey(stripBuiltinLegacyVocabFields(migrateLegacyVocabularyLists(bundle.ac_settings))),
      ),
    );
    const parsed = PersistedSettingsSchema.safeParse(migrated);
    let settings: Settings;
    if (parsed.success) {
      settings = withDefaultSettings(parsed.data as Settings);
    } else {
      settings = withDefaultSettings(_DEF());
    }
    const darkMode = bundle.ac_darkMode !== undefined ? bundle.ac_darkMode === "true" : true;
    const zoom = bundle.ac_zoom ? parseFloat(bundle.ac_zoom) : 1.0;
    const z = !isNaN(zoom) && zoom > 0 ? zoom : 1.0;
    return {
      settings,
      darkMode,
      zoom: z,
      sourceLabelW: parsePixelWidth(bundle.ac_sourceLabelW, SOURCE_LABEL_W.default, SOURCE_LABEL_W.min, SOURCE_LABEL_W.max),
      imagePaneW: parsePixelWidth(bundle.ac_imagePaneW, IMAGE_PANE_W.default, IMAGE_PANE_W.min, IMAGE_PANE_W.max),
    };
  } catch {
    const defaults = withDefaultSettings(_DEF());
    return { settings: defaults, darkMode: true, zoom: 1.0, sourceLabelW: SOURCE_LABEL_W.default, imagePaneW: IMAGE_PANE_W.default };
  }
}

/** Fill fields added after older settings files were saved, and seed
 *  catalogue arrays from `_DEF()` when absent (normal first-run path).
 *
 *  Pre-XML-pipeline keys (`systemPromptInstruction`, `systemPromptContractOverride`
 *  — the old prompt and JSON contract) and the removed validation-off settings
 *  (`call3Enabled`, `validationEnabled`, `vocabMinSimilarity` — validation now
 *  always runs) are dropped here: the JSON contract is fundamentally replaced
 *  by the fixed XML contract built in Rust, and the removals are breaking by
 *  design — the old values cannot carry over. The persona now lives in
 *  `artefactAnalysisSystemPromptInstruction`. */
export function withDefaultSettings(settings: Settings): Settings {
  const def = _DEF();
  // One-time backfill: settings saved before the counting definitions moved
  // into the per-field prompts get their empty vocab prompts seeded. This
  // function is the only loading path, and it always sets the done-flag — so
  // the migration runs exactly once (the saved flag afterwards), and a prompt
  // the user deliberately cleared after that stays cleared.
  const fields = settings.fieldPromptDefinitionsBackfilled || !settings.fields
    ? settings.fields
    : seedEmptyVocabPrompts(settings.fields);
  // One-time backfill: settings saved before the image column carried a
  // prompt seed get its empty prompt filled with the default description
  // guidance — the user then sees and edits real text instead of an invisible
  // Rust-side fallback. Same done-flag contract as the vocab backfill above.
  const artefactFields = (settings.artefactFields ?? def.artefactFields).map((f) =>
    !settings.imageColumnPromptBackfilled && f.role === "image" && !f.prompt?.trim()
      ? { ...f, prompt: _DEF_IMAGE_COLUMN_PROMPT }
      : f,
  );
  return {
    artefactAnalysisSystemPromptInstruction: settings.artefactAnalysisSystemPromptInstruction ?? _DEF_ARTEFACT_ANALYSIS_SYSTEM_PROMPT_INSTRUCTION,
    partitionSystemPromptInstruction: settings.partitionSystemPromptInstruction ?? _DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION,
    vocabNetCount: settings.vocabNetCount ?? def.vocabNetCount,
    vocabShortlistCount: settings.vocabShortlistCount ?? def.vocabShortlistCount,
    activeProvider: settings.activeProvider ?? settings.providers?.[0]?.id ?? null,
    fields: fields ?? def.fields,
    vocabSources: settings.vocabSources ?? def.vocabSources,
    providers: settings.providers ?? [],
    embeddingProviders: settings.embeddingProviders ?? [],
    activeEmbeddingProvider: settings.activeEmbeddingProvider ?? settings.embeddingProviders?.[0]?.id ?? null,
    artefactFields: artefactFields.map(normalizeArtefactField),
    fieldPromptDefinitionsBackfilled: true,
    imageColumnPromptBackfilled: true,
    // Absent on pre-update-check settings files: "no release seen yet", so the
    // first startup after the upgrade runs the check.
    knownLatestVersion: settings.knownLatestVersion ?? "",
  };
}

/** Persist the whole bundle (settings + dark + zoom + Source Record column
 *  widths) atomically. */
export function saveState(settings: Settings, darkMode: boolean, zoom: number, sourceLabelW: number, imagePaneW: number): Promise<void> {
  const bundle: StateBundle = {
    ac_settings: settings,
    ac_darkMode: String(darkMode),
    ac_zoom: String(zoom),
    ac_sourceLabelW: String(sourceLabelW),
    ac_imagePaneW: String(imagePaneW),
  };
  return invoke<void>("save_state", { bundle });
}

/** Saver handed to useActions after settings mutations. `schedule()` coalesces
 *  high-frequency edits (typing, toggles); `flush()` persists immediately for
 *  structural ops — and lets the action await the write so per-card save
 *  status isn't a lie. Both save only after React has committed:
 *  `schedule()` fires from a timer long after the edits, and `flush()` yields
 *  one macrotask first (patchNow dispatches and flushes in the same tick,
 *  before the commit), so the write reads committed settings and never a
 *  pre-commit snapshot. */
export interface DebouncedSaver {
  schedule(): void;
  /** Persist now, resolving with the write's outcome (rejects on failure).
   *  Safe while another save is in flight — writes are serialized in issue
   *  order, so later-issued bundles never land before earlier ones. */
  flush(): Promise<void>;
}

export function makeDebouncedSaver(
  getState: () => { settings: Settings; darkMode: boolean; zoom: number; sourceLabelW: number; imagePaneW: number },
  ms = 300
): DebouncedSaver {
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Settled both ways so one failed save never poisons the chain.
  let tail: Promise<unknown> = Promise.resolve();
  const saveNow = (): Promise<void> => {
    const { settings, darkMode, zoom, sourceLabelW, imagePaneW } = getState();
    const p = tail.then(
      () => saveState(settings, darkMode, zoom, sourceLabelW, imagePaneW),
      () => saveState(settings, darkMode, zoom, sourceLabelW, imagePaneW)
    );
    tail = p.catch(() => undefined);
    return p;
  };
  return {
    schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        saveNow().catch((e) => console.error("[artefact] scheduled save failed:", e));
      }, ms);
    },
    flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      // Yield one macrotask before writing: patchNow dispatches and flushes in
      // the same tick, and stateRef only mirrors state at React commit — a
      // synchronous saveNow() here would persist the pre-patch bundle while
      // the UI reports success. Discrete-event updates commit at event end
      // and scheduler-driven updates in the task React queued at dispatch
      // time; both precede this timer. A no-op patch simply writes unchanged
      // (correct) state.
      return new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          saveNow().then(resolve, reject);
        }, 0);
      });
    },
  };
}
