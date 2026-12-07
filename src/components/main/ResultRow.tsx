import { Ban, ChevronDown, ChevronUp, Image as ImageIcon, Loader2, Play, RotateCcw, Trash2, X, XCircle, Zap } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type { AppActions } from "../../app/actions";
import type { AppState } from "../../app/state";
import type { ArtefactRow } from "../../app/types";
import { _ST } from "../../app/defaults";
import { displayName, termLabel } from "../../app/styles";
import { labelField } from "../../app/vocabColumnRoles";
import { NODE_NAMES } from "../../lib/pipelineFlow";
import { recordValueFor } from "../../lib/spreadsheet";
import { rowShade } from "../../lib/rowShade";
import { SectionLabel } from "@/components/common/SectionLabel";
import { useConfirmingTarget } from "../../hooks/useConfirmingTarget";
import { bySimilarityDesc } from "./VocabCombobox";
import { PICKER_WINDOW, searchVocabTerms } from "../../lib/vocab";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { KeyValueTable } from "@/components/common/KeyValueTable";
import { ImageLightbox } from "@/components/common/ImageLightbox";
import { orderVocabItems, VocabCombobox, type VocabItem } from "./VocabCombobox";
import { cn } from "@/lib/utils";

interface Props {
  row: ArtefactRow;
  index: number;
  state: AppState;
  actions: AppActions;
  convertFileSrc: (path: string) => string;
}

export function ResultRowBase({ row, index, state, actions, convertFileSrc }: Props) {
  const st = _ST[row.status || "queued"] || _ST.queued;
  // Pipeline position for an in-flight run (absent until Rust's first stage
  // event lands); rendered as the node-labelled counter beside the spinner on
  // the strip below. `stage` names the run node the counter sits on — resolved
  // through the same names the Pipeline tab's node titles use; an unknown id
  // (untrusted payload) falls back to the bare counter.
  const progress = state.catalogueProgress[row.uid];
  const stageName = progress ? (NODE_NAMES as Record<string, string>)[progress.stage] : undefined;
  const expanded = !!state.expandedRows[row.uid];

  // Track asset-protocol load failures so a blocked/missing image falls back to
  // the "no image" box instead of leaving the raw broken-image glyph on screen.
  const [imgFailed, setImgFailed] = useState(false);

  // Transient per-row lightbox open state — local, not in global AppState.
  const [lightboxOpen, setLightboxOpen] = useState(false);

  // True while this row's delete confirmation is open: the row tints so the
  // user can still tell which record they're deciding about behind the dialog.
  // deleteRow resolves exactly when the dialog closes (either answer).
  const { confirming: confirmingUid, run: runConfirming } = useConfirmingTarget<string>();
  const confirmingDelete = confirmingUid === row.uid;
  const handleDelete = () => runConfirming(row.uid, () => actions.deleteRow(row.uid));

  // Source Record shows every configured column, in configured order — an
  // em-dash marks a cell that is empty in this row's sheet (records are
  // sparse: the parser omits empty cells). The image-role column is excluded
  // (its text never enters the record; the extracted drawing renders in the
  // Image pane), and unconfigured sheet columns don't render at all.
  // Matching mirrors the parser: record keys are the sheet's own header text,
  // compared case-insensitively with whitespace runs collapsed
  // (recordValueFor).
  const record = row.record ?? {};
  const afs = state.settings.artefactFields || [];
  const imageIdx = afs.findIndex((f) => f.role === "image");
  const sourceFields = afs
    .filter((_, i) => i !== imageIdx)
    .map((f) => ({ key: f.name || "Untitled column", value: recordValueFor(record, f.name), forAI: f.includeForAI }));

  // The strip's single status-driven action — the record's entire control
  // surface lives on the collapsed row so no expansion is needed to act on it
  // (the expanded body is informational only). Start/Retry queue the row and
  // the drainer runs it automatically (FIFO); Stop cancels the in-flight call
  // or un-queues the row back to `ready`, per its status.
  const rowAction: { icon: React.ReactNode; text: string; label: string; run: () => void } | null =
    row.status === "processing"
      ? { icon: <Ban className="size-3" />, text: "Stop", label: "Stop this record", run: () => void actions.stopRow(row.uid) }
      : row.status === "ready"
        ? { icon: <Play className="size-3" />, text: "Start", label: "Start this record", run: () => actions.queueRow(row.uid) }
        : row.status === "queued"
          ? { icon: <Ban className="size-3" />, text: "Stop", label: "Stop queueing this record", run: () => actions.dequeueRow(row.uid) }
          : row.status === "error" || row.status === "cancelled" || row.status === "done"
            ? { icon: <RotateCcw className="size-3" />, text: "Retry", label: "Retry this record", run: () => actions.queueRow(row.uid) }
            : null;

  return (
    <div className={cn("border-border/60 border-b", confirmingDelete && "bg-destructive/10")}>
      <div
        onClick={() => actions.toggleRow(row.uid)}
        className={cn(
          "relative grid min-w-0 cursor-pointer grid-cols-[80px_1fr] items-center overflow-hidden px-5 py-2.5",
          // Zebra: tint every 2nd visible row (per group, aligned with S/N) so
          // the eye can track across the wide row. The delete-confirmation
          // tint paints the whole row beneath, so the stripe yields to it.
          !confirmingDelete && rowShade(index - 1)
        )}
      >
        {/* In-flight shimmer sweep (the sanctioned keyframe), matching the
            Pipeline tab's active-node overlay. */}
        {row.status === "processing" && (
          <div className="animate-shimmer pointer-events-none absolute inset-0 bg-gradient-to-r from-transparent via-primary/15 to-transparent bg-[length:200%_100%]" />
        )}
        <span className="text-muted-foreground truncate text-sm">{index}</span>
        <div className="flex items-center gap-1">
          {/* In-flight cue shared with the Pipeline tab's active node: the
              spinner stands in for the status label — the counter below names
              the current phase. */}
          {row.status === "processing" ? (
            <Loader2 className="size-3.5 animate-spin text-warning" />
          ) : (
            <>
              <span className="size-1.5 rounded-full" style={{ background: st.clr }} />
              <span className="text-muted-foreground text-[13px]">{st.label}</span>
            </>
          )}
          {row.status === "processing" && progress && (
            <span className="text-muted-foreground text-[11px] tabular-nums">
              · {progress.step}/{progress.total}
              {stageName ? ` ${stageName}` : ""}
            </span>
          )}
          <span className="ml-auto flex items-center">
            {rowAction && (
              <Button
                onClick={(e) => { e.stopPropagation(); rowAction.run(); }}
                variant="outline"
                size="xs"
                aria-label={rowAction.label}
                className="mr-1.5"
              >
                {rowAction.icon}
                <span>{rowAction.text}</span>
              </Button>
            )}
            <Button
              onClick={(e) => { e.stopPropagation(); void handleDelete(); }}
              variant="ghostDestructive"
              size="icon-xs"
              aria-label="Delete record"
              className={cn("mr-0.5", confirmingDelete && "text-destructive")}
            >
              <Trash2 className="size-3" />
            </Button>
            {expanded ? <ChevronUp className="size-3 text-primary" /> : <ChevronDown className="text-muted-foreground size-3" />}
          </span>
        </div>
      </div>

      {expanded && (
        <div className="bg-muted/30 border-l-primary/30 border-border/60 animate-in fade-in border-t border-l-[3px] duration-150">
          {/* Status bars — informational only; the collapsed strip above owns
              the in-flight signal (spinner + node-labelled counter), so there
              is deliberately no processing bar here. The `done` case has no
              bar either (it renders the Catalogue Fields editor further
              below). */}
          {row.status === "queued" && (
            <div className="text-muted-foreground px-4 py-3.5 text-sm">Queued</div>
          )}
          {row.status === "cancelled" && (
            <div className="text-muted-foreground px-4 py-3.5 text-sm">Cancelled</div>
          )}
          {row.status === "error" && (
            <div className="text-destructive flex items-center gap-2 px-4 py-3.5 text-sm">
              <XCircle className="size-3.5" />
              <span>Processing failed — check Logs Viewer</span>
            </div>
          )}

          {/* Source record + image. Column widths come from the shared
              --src-label-w / --img-pane-w vars (persisted; see defaults.ts). */}
          <div className="border-border/60 relative grid grid-cols-[1fr_var(--img-pane-w)] border-b">
            <div className="border-border/60 p-3 pr-4.5 border-r">
              <SectionLabel compact className="mb-2">Source Record</SectionLabel>
              <KeyValueTable
                bordered
                labelWidth="w-(--src-label-w)"
                labelClassName="pt-1.5 text-[11px] uppercase tracking-[0.05em]"
                valueClassName="text-sm"
                entries={sourceFields.map((sf) => ({
                  key: sf.key,
                  label: sf.key,
                  labelSuffix: !sf.forAI && (
                    <Badge variant="secondary" title="Not sent to AI" className="flex shrink-0 select-none items-center gap-1 px-1.5 text-[10px] font-normal normal-case tracking-[0.04em]">
                      <X className="size-2.5" />
                      <span>AI</span>
                    </Badge>
                  ),
                  value: (
                    <span className={sf.value ? "text-foreground" : "text-muted-foreground"}>{sf.value || "—"}</span>
                  ),
                }))}
              />
            </div>
            <div className="flex flex-col gap-1.5 p-3">
              <SectionLabel compact>Image</SectionLabel>
              {row.imagePath && !imgFailed ? (
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); setLightboxOpen(true); }}
                  aria-label="Open image preview"
                  className="bg-muted hover:bg-accent w-full cursor-zoom-in overflow-hidden rounded-md border transition-colors"
                >
                  <img
                    src={convertFileSrc(row.imagePath)}
                    alt="Artefact image"
                    className="w-full object-contain max-h-[var(--img-pane-w)]"
                    onError={() => setImgFailed(true)}
                  />
                </button>
              ) : (
                <div className="bg-muted text-muted-foreground flex min-h-22 flex-col items-center justify-center gap-1 rounded-md border p-2.5">
                  <ImageIcon className="size-5" />
                  <span className="text-center text-[11px] leading-tight [word-break:break-all]">no image</span>
                </div>
              )}
            </div>
            {/* Column drag handles: absolute strips centered on each boundary
                (they don't participate in the grid), driving the shared
                --src-label-w / --img-pane-w vars so every expanded row resizes
                together; nothing dispatches until release. */}
            <div
              onMouseDown={actions.onSourceLabelResizeStart}
              title="Drag to resize the column names"
              className="absolute inset-y-0 z-0 flex w-2 -translate-x-1/2 cursor-col-resize items-start justify-center hover:bg-primary/10"
              style={{ left: "calc(0.75rem + var(--src-label-w) + 3px)" }}
            >
              <div className="bg-border mt-2.5 h-6 w-0.5 rounded-full" />
            </div>
            <div
              onMouseDown={actions.onImagePaneResizeStart}
              title="Drag to resize the image pane"
              className="absolute inset-y-0 z-0 flex w-2 -translate-x-1/2 cursor-col-resize items-start justify-center hover:bg-primary/10"
              style={{ left: "calc(100% - var(--img-pane-w))" }}
            >
              <div className="bg-border mt-2.5 h-6 w-0.5 rounded-full" />
            </div>
          </div>

          {row.status === "done" && (
            <CatalogueFields row={row} state={state} actions={actions} />
          )}
        </div>
      )}

      {row.imagePath && (
        <ImageLightbox
          src={convertFileSrc(row.imagePath)}
          alt="Artefact image"
          open={lightboxOpen}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
}

function CatalogueFields({ row, state, actions }: { row: ArtefactRow; state: AppState; actions: AppActions }) {
  const activeProvName = state.settings.providers.find((p) => p.id === state.settings.activeProvider)?.name || "AI";
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5">
      <SectionLabel compact className="flex items-center justify-between">
        <span>Catalogue Fields</span>
        <div className="flex items-center gap-1 normal-case tracking-normal">
          <Zap className="size-3 text-primary" />
          <span className="text-muted-foreground text-[11px] font-normal">{activeProvName}</span>
        </div>
      </SectionLabel>
      {state.settings.fields.map((f) => {
        const key = `${row.uid}_${f.id}`;
        const aiSugs = ((state.aiResults[row.uid] || {})[f.name] || []).slice().sort(bySimilarityDesc((s) => s.similarity ?? null));
        const sel = state.fieldSelections[key];
        return (
          <FieldControl
            key={f.id}
            field={f}
            fieldKey={key}
            aiSugs={aiSugs}
            sel={sel}
            state={state}
            actions={actions}
          />
        );
      })}
    </div>
  );
}

/** Strip a trailing "(Column: value[; Column2: value2...])" hint suffix —
 *  the shape `format_candidate` (src-tauri/src/ai.rs) appends to a shortlisted
 *  vocab candidate before showing it to the model. The output contract asks
 *  the model to drop this before answering, but it doesn't always comply;
 *  matching against a stripped copy lets the vocab term (and its real label/
 *  badge) still resolve correctly instead of falling back to a raw, badge-less
 *  "AI" row. Only strips parenthetical content containing a colon — the hint
 *  format's signature — so a term that legitimately ends in plain parentheses
 *  is left untouched. */
function stripHintSuffix(value: string): string {
  return value.replace(/\s*\([^()]*:[^()]*\)\s*$/, "").trim();
}

interface FieldControlProps {
  field: import("../../app/types").CatalogueField;
  fieldKey: string;
  aiSugs: import("../../app/types").AiSuggestion[];
  sel: import("../../app/types").FieldSelection | undefined;
  state: AppState;
  actions: AppActions;
}

/** How long the picker waits for typing to settle before re-querying the
 *  source tables; the client-side filter keeps the visible list current in
 *  the gap. */
const SEARCH_DEBOUNCE_MS = 150;

function FieldControl({ field, fieldKey, aiSugs, sel, state, actions }: FieldControlProps) {
  // Multi-component fields (maxComponents ≠ 1) accumulate picks; single-pick
  // fields replace the selection and close the popover on pick.
  const multi = field.maxComponents !== 1;
  const isVocab = field.type === "vocab";

  // Popover open + search are this picker's own state — no global dispatch
  // per keystroke or open/close; the combobox owns the interaction and this
  // component feeds it from the bounded per-source fetch below.
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  // The picker asks Rust for a bounded window per attached source — the
  // earliest terms while the search is empty, the matches as it narrows —
  // so a whole vocabulary never ships into the renderer. This list is one
  // picker's ephemeral view (local state, not app state), refetched on
  // open and on a debounced query change; the client-side filter covers the
  // gap a keystroke leaves before the debounce lands.
  const debouncedSearch = useDebouncedValue(open && isVocab ? search : "", SEARCH_DEBOUNCE_MS);
  const [vocabTerms, setVocabTerms] = useState<{ term: string; label: string; listName: string }[]>([]);
  const [loading, setLoading] = useState(false);
  // Labels seen in any fetched window, keyed by lowercased term — a pick's
  // trigger label survives later refetches and window bounds.
  const labelsRef = useRef(new Map<string, string>());

  useEffect(() => {
    if (!open || !isVocab) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const perSource = await Promise.all(
          (field.vocabSources || []).map(async (sid) => {
            const vs = state.settings.vocabSources.find((v) => v.id === sid);
            if (!vs) return [];
            const entries = await searchVocabTerms(sid, debouncedSearch, PICKER_WINDOW);
            const labelCol = labelField(vs);
            const listName = displayName(vs);
            return entries.map((entry) => {
              const label = termLabel(entry, labelCol);
              labelsRef.current.set(entry.term.toLowerCase(), label);
              return { term: entry.term, label, listName };
            });
          }),
        );
        if (!cancelled) setVocabTerms(perSource.flat());
      } catch (e) {
        console.error("[artefact] vocab term search failed:", e);
        if (!cancelled) setVocabTerms([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, isVocab, field.vocabSources, debouncedSearch, state.settings.vocabSources]);

  // Keyed by the hint-stripped AI value so a suggestion the model returned
  // with its shortlist hint still intact (e.g. "Ceram (Thesaurus: Getty TGN)")
  // matches the bare vocab term ("Ceram") instead of missing it.
  const aiByLower = new Map(aiSugs.map((s) => [stripHintSuffix(s.value).toLowerCase(), s]));
  const selectedValues = new Set((sel?.values || []).map((v) => stripHintSuffix(v).toLowerCase()));

  // First-appearance order of each kind across the field's suggestions —
  // stable regardless of dropdown search/sort, so a kind's shade never shifts.
  const kindShades = new Map<string, number>();
  for (const s of aiSugs) {
    if (s.kind && !kindShades.has(s.kind)) kindShades.set(s.kind, kindShades.size);
  }

  const matchedAiLower = new Set<string>();
  const vocabItems: VocabItem[] = vocabTerms.map((vt) => {
    const lower = vt.term.toLowerCase();
    const ai = aiByLower.get(lower);
    if (ai) matchedAiLower.add(lower);
    return {
      value: vt.term,
      label: vt.label,
      listName: vt.listName,
      aiSimilarity: ai ? ai.similarity ?? null : null,
      kind: ai ? ai.kind ?? null : null,
      selected: selectedValues.has(lower),
      onPick: () => (ai
        ? actions.toggleFieldValue(fieldKey, vt.term, "ai", vt.listName, ai.similarity ?? null, multi)
        : actions.toggleFieldValue(fieldKey, vt.term, "vocab", vt.listName, null, multi)),
    };
  });
  // AI suggestions with no matching vocab term (source not yet synced/cached,
  // or the AI answered outside the list) still get their own row. Cleaned of
  // any hint suffix too, so a stray leftover hint never shows up raw or gets
  // stored if picked.
  const aiOnlyItems: VocabItem[] = aiSugs
    .filter((s) => !matchedAiLower.has(stripHintSuffix(s.value).toLowerCase()))
    .map((s) => {
      const cleaned = stripHintSuffix(s.value);
      return {
        value: cleaned,
        label: cleaned,
        listName: "AI",
        aiSimilarity: s.similarity ?? null,
        kind: s.kind ?? null,
        selected: selectedValues.has(cleaned.toLowerCase()),
        onPick: () => actions.toggleFieldValue(fieldKey, cleaned, "ai", "AI", s.similarity ?? null, multi),
      };
    });

  const allItems = orderVocabItems([...vocabItems, ...aiOnlyItems]);

  // Resolve the single selected value's label (unfiltered by search) so the
  // collapsed trigger mirrors the open list's label layout instead of the
  // bare raw term. Multi-select shows the "N selected" count badge instead —
  // no single term's label applies there. A value outside the current window
  // falls back to a label learned from an earlier fetch, then to one exact
  // lookup, then to the raw value.
  const [exactLabel, setExactLabel] = useState<string | null>(null);
  const selValue = sel && sel.values.length === 1 ? stripHintSuffix(sel.value) : null;
  const selValueLower = selValue?.toLowerCase() ?? null;
  const selLabel = selValueLower == null
    ? undefined
    : (allItems.find((i) => i.value.toLowerCase() === selValueLower)?.label
      ?? labelsRef.current.get(selValueLower)
      ?? exactLabel
      ?? undefined);
  useEffect(() => {
    // Only a vocab selection no local source can label needs the lookup; any
    // selection change re-runs this, resetting the previous lookup's result.
    setExactLabel(null);
    if (!isVocab || selValue == null || selLabel != null || (field.vocabSources || []).length === 0) return;
    let cancelled = false;
    void (async () => {
      for (const sid of field.vocabSources || []) {
        const vs = state.settings.vocabSources.find((v) => v.id === sid);
        if (!vs) continue;
        try {
          const entries = await searchVocabTerms(sid, selValue, 1);
          const hit = entries.find((e) => e.term.toLowerCase() === selValue.toLowerCase());
          if (hit) {
            const label = termLabel(hit, labelField(vs));
            labelsRef.current.set(selValue.toLowerCase(), label);
            if (!cancelled) setExactLabel(label);
            return;
          }
        } catch {
          // The raw-value fallback stands.
        }
        if (cancelled) return;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isVocab, selValue, selValueLower, selLabel, sel, field.vocabSources, state.settings.vocabSources]);

  return (
    <div>
      <SectionLabel className="mb-1 flex items-center gap-1.5 text-[11px]">
        <span>{field.name}</span>
        <Badge variant="secondary" className="text-[11px] italic normal-case tracking-normal">
          {field.type === "vocab" ? (multi ? "Controlled Vocab · Multi" : "Controlled Vocab") : "Open-ended"}
        </Badge>
      </SectionLabel>

      {field.type === "open" ? (
        <Textarea
          value={sel ? sel.value : aiSugs[0]?.value || ""}
          onChange={(e) => actions.setOpenFieldValue(fieldKey, e.target.value)}
          rows={3}
          className="min-h-15 text-sm leading-relaxed"
        />
      ) : (
        <VocabCombobox
          open={open}
          onOpenChange={setOpen}
          search={search}
          onSearchChange={setSearch}
          items={allItems}
          kindShades={kindShades}
          loading={loading}
          sel={sel}
          selLabel={selLabel}
          hasSelection={!!sel}
          multi={multi}
          onClear={() => actions.clearField(fieldKey)}
          onUseTyped={(value) => actions.toggleFieldValue(fieldKey, value, "manual", "", null, multi)}
        />
      )}
    </div>
  );
}

/** Memo gate: a dispatch re-renders only the rows whose own data moved, not
 *  every row of every group (the per-row-completion render storm). `state`
 *  changes identity on every dispatch, so it is compared slice by slice —
 *  the row's own entries plus, for the per-field maps, only this row's
 *  `uid_<fieldId>` keys. `actions` is deliberately excluded (the
 *  VocabFileTable precedent): its methods are stable useCallbacks, so
 *  ignoring the wrapper's identity never risks a stale closure. */
export const ResultRow = memo(
  ResultRowBase,
  (prev, next) => {
    const uid = next.row.uid;
    if (
      prev.row !== next.row ||
      prev.index !== next.index ||
      prev.convertFileSrc !== next.convertFileSrc ||
      prev.state.settings !== next.state.settings ||
      prev.state.catalogueProgress[uid] !== next.state.catalogueProgress[uid] ||
      prev.state.expandedRows[uid] !== next.state.expandedRows[uid] ||
      prev.state.aiResults[uid] !== next.state.aiResults[uid]
    ) {
      return false;
    }
    for (const f of next.state.settings.fields) {
      const key = `${uid}_${f.id}`;
      if (prev.state.fieldSelections[key] !== next.state.fieldSelections[key]) {
        return false;
      }
    }
    return true;
  },
);
