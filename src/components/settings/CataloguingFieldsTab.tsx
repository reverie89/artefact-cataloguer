import { useCallback, useMemo, useRef, useState } from "react";
import { createRowColumnHelper } from "../../hooks/useRowTable";
import { AlertTriangle, Eye, X } from "lucide-react";
import type { AppActions } from "../../app/actions";
import type { AppState, CardRow } from "../../app/state";
import { _DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION } from "../../app/defaults";
import { fieldsDiffer, rowDirty } from "../../app/drafts";
import { displayName } from "../../app/styles";
import { buildPartitionPromptPreview } from "../../lib/ai";
import type { CatalogueField, FieldType, Settings, VocabSource } from "../../app/types";
import { CardActions } from "./CardActions";
import { Field, FieldInput, FieldTextarea, Segmented } from "./FormControls";
import { PromptPreviewSheet } from "./PromptPreviewSheet";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { UnsavedBadge } from "./UnsavedBadge";
import { ExpandCollapseAll } from "@/components/common/ExpandCollapseAll";
import { AddButton } from "@/components/common/AddButton";
import { InfoCard } from "@/components/common/InfoCard";
import { TabIntro } from "@/components/common/TabIntro";
import { SortableList } from "./SortableList";
import { useScrollNewRowIntoView } from "../../hooks/useScrollNewRowIntoView";

interface Props {
  state: AppState;
  actions: AppActions;
}

/** Badge suffix marking a multi-component vocab field: ×N components, ×∞ for
 *  unlimited (0). Single-pick fields (1) get no suffix — that's the default. */
function vocabComponentSuffix(maxComponents: number): string {
  if (maxComponents === 1) return "";
  return maxComponents === 0 ? " · ×∞" : ` · ×${maxComponents}`;
}

/** Desc copy for the Distinct components input — what the number means and
 *  what the pipeline does at the current value. The number is a cap applied
 *  in Rust after validation; the partition prompt never sees it. */
function componentsDesc(maxComponents: number, shortlistCount: number): string {
  const meaning =
    "Terms the AI records: 1 = only the top match; 2+ = one top match per distinct component, keeping this many best-validated picks; 0 = unlimited.";
  if (maxComponents === 1) {
    return `${meaning} Validation shortlists ${shortlistCount} candidates for the top pick.`;
  }
  if (maxComponents === 0) {
    return `${meaning} Every perceived component is retrieved and shortlisted (${shortlistCount} candidates each).`;
  }
  return `${meaning} Components are retrieved separately (${shortlistCount} candidates each).`;
}

export function CataloguingFieldsTab({ state, actions }: Props) {
  const { settings } = state;

  // Render from the pending draft if there are unsaved edits, otherwise from
  // persisted settings. Edits accumulate in the draft and only hit disk on Save.
  const live = useMemo(
    () =>
      state.fieldDraft ?? {
        fields: settings.fields,
        partitionSystemPromptInstruction: settings.partitionSystemPromptInstruction ?? "",
      },
    [state.fieldDraft, settings.fields, settings.partitionSystemPromptInstruction]
  );

  // The partition preamble card — dirty when its draft slice differs from
  // persisted settings (mirrors the Artefact File tab's system instruction).
  const partitionInstrDirty =
    !!state.fieldDraft &&
    (state.fieldDraft.partitionSystemPromptInstruction ?? "") !== (settings.partitionSystemPromptInstruction ?? "");

  // Local UI state for the partition prompt preview sheet — mirrors
  // ArtefactFileTab's previewOpen. Transient tab affordance, not reducer state.
  const [previewOpen, setPreviewOpen] = useState(false);
  // Effective settings (persisted merged with the in-progress draft) so the
  // preview reflects exactly what would be sent if the user saved now.
  const previewSettings: Settings = useMemo(
    () => ({
      ...settings,
      fields: live.fields,
      partitionSystemPromptInstruction: live.partitionSystemPromptInstruction,
    }),
    [settings, live.fields, live.partitionSystemPromptInstruction]
  );
  const buildPartitionPreview = useCallback(
    () => buildPartitionPromptPreview(previewSettings),
    [previewSettings]
  );

  // A row is "unsaved" when it's newly added (no persisted match) or its
  // draft entry differs from the persisted field.
  const rows: FieldRow[] = live.fields.map((field) => {
    const saved = settings.fields.find((s) => s.id === field.id);
    return {
      id: field.id,
      field,
      dirty: rowDirty(!!state.fieldDraft, field, saved, (a, b) => fieldsDiffer(a, b, ["id", "name", "type", "prompt", "vocabSources", "maxComponents", "netCount", "shortlistCount"])),
      cardStatus: state.fieldCardSaveStatus[field.id] ?? null,
    };
  });

  // Per-row DOM refs so a newly-added row can be scrolled into view.
  const rowRefs = useRef<Record<string, HTMLElement | null>>({});
  useScrollNewRowIntoView(rows.length, rowRefs, rows[rows.length - 1]?.id);

  // Summary columns: name / type. The Type column is wide enough for the
  // multi-component suffix ("Controlled vocab · ×3").
  const columns = useMemo(
    () => [
      rowColumn.display({
        id: "name",
        header: "Name",
        cell: ({ row }) => (
          <>
            <span className="truncate text-[15px] font-semibold">{row.original.field.name || "Untitled field"}</span>
            <UnsavedBadge dirty={row.original.dirty} />
          </>
        ),
      }),
      rowColumn.display({
        id: "type",
        header: "Type",
        cell: ({ row }) => (
          <Badge variant={row.original.field.type === "vocab" ? "default" : "secondary"} className="w-fit tracking-[0.04em]">
            {row.original.field.type === "vocab"
              ? `Controlled vocab${vocabComponentSuffix(row.original.field.maxComponents)}`
              : "Open-ended"}
          </Badge>
        ),
      }),
    ],
    [],
  );

  return (
    <div className="flex flex-col gap-2.5">
      <TabIntro>
        Teach the AI how to fill in each field: click a row to edit its prompt and type. Open-ended fields get a
        free-text answer; Controlled vocab fields are matched against terms from your Vocabulary Lists. The system
        prompt lives on the Artefact File tab.
      </TabIntro>

      {/* Component Partition Prompt (the partition judge's preamble) — mirrors
          the Artefact File tab's System Prompt card: Override-gated since it
          frames how the judge splits each field into distinct components. The
          per-field component list, the <artefact_file> record, and the
          <components> reply contract are appended by Rust at runtime (visible
          in the Preview). */}
      <InfoCard>
        <Field
          label="Component Partition Prompt"
          desc="Frames the separate AI call that names each multi-component vocab field's distinct components before vocabulary matching. Each field row's Prompt Instruction stays its counting definition. Edit with care."
          action={
            <>
              <Button onClick={() => setPreviewOpen(true)} variant="secondary" size="sm" className="shrink-0">
                <Eye className="size-3" />
                <span>Preview Prompt</span>
              </Button>
              {state.promptEditing ? (
                <Button
                  onClick={() => { actions.updatePartitionSystemPromptInstruction(_DEF_PARTITION_SYSTEM_PROMPT_INSTRUCTION); actions.setPromptEditing(false); }}
                  variant="ghost"
                  size="sm"
                  className="shrink-0"
                >
                  Reset to default
                </Button>
              ) : (
                <Button onClick={() => void actions.overridePartitionPrompt()} variant="secondary" size="sm" className="shrink-0">
                  Override
                </Button>
              )}
            </>
          }
        >
          <Textarea
            value={live.partitionSystemPromptInstruction || ""}
            onChange={(e) => actions.updatePartitionSystemPromptInstruction(e.target.value)}
            readOnly={!state.promptEditing}
            rows={4}
            className={cn("resize-y leading-relaxed", !state.promptEditing && "bg-muted/40 text-muted-foreground")}
          />
        </Field>
        <CardActions
          dirty={partitionInstrDirty}
          status={state.fieldCardSaveStatus["partition-instruction"] ?? null}
          onSave={() => { void actions.savePartitionSystemPromptInstruction(); actions.setPromptEditing(false); }}
          onDiscard={() => { void actions.discardPartitionSystemPromptInstruction(); actions.setPromptEditing(false); }}
        />
      </InfoCard>

      <ExpandCollapseAll
        onExpandAll={() => actions.setAllExpanded("settingsFieldExpanded", live.fields.map((f) => f.id), true)}
        onCollapseAll={() => actions.setAllExpanded("settingsFieldExpanded", live.fields.map((f) => f.id), false)}
      />

      <Card className="gap-0 overflow-hidden p-0">
        <SortableList
          data={rows}
          columns={columns}
          grid="grid-cols-[48px_minmax(0,1fr)_180px]"
          getRowId={(row) => row.id}
          expandedIds={state.settingsFieldExpanded}
          onToggleRow={actions.toggleSF}
          onReorder={(ids) => void actions.reorderFields(ids)}
          rowRefs={rowRefs}
          renderEditor={(row) => (
            <>
              <FieldEditor
                field={row.field}
                lists={settings.vocabSources}
                netCount={settings.vocabNetCount}
                shortlistCount={settings.vocabShortlistCount}
                onName={(v) => actions.updateField(row.id, "name", v)}
                onType={(v) => actions.updateField(row.id, "type", v)}
                onMaxComponents={(v) => actions.updateField(row.id, "maxComponents", v)}
                onNet={(v) => actions.updateField(row.id, "netCount", v)}
                onShortlist={(v) => actions.updateField(row.id, "shortlistCount", v)}
                onPrompt={(v) => actions.updateField(row.id, "prompt", v)}
                onAddSource={(vId) => actions.addVocabSrc(row.id, vId)}
                onRemoveSource={(vId) => actions.removeVocabSrc(row.id, vId)}
              />
              {/* Per-card actions: Delete/Discard/Save target only this field.
                  Delete buffers into the draft (flushed by the Apply banner). */}
              <CardActions
                dirty={row.dirty}
                status={row.cardStatus}
                onSave={() => void actions.saveFieldCard(row.id)}
                onDiscard={() => void actions.discardFieldCard(row.id)}
                onDelete={() => void actions.removeField(row.id)}
                deleteLabel="Delete Field"
              />
            </>
          )}
        />
      </Card>

      <AddButton label="Add Field" onClick={actions.startAddField} />

      <PromptPreviewSheet
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        build={buildPartitionPreview}
        description={
          <>
            The exact message sent to the separate component-partition call when validation is on and
            multi-component vocab fields exist: the preamble above, then one line per multi-component field
            (its Prompt Instruction is the counting definition), the record placeholder, and the fixed reply
            contract. Single-component and open-ended fields never reach this call. Reflects your current
            (possibly unsaved) edits.
          </>
        }
      />
    </div>
  );
}

/** Everything one catalogue-field card shows or does. Clicking anywhere on the
 *  row toggles its editor; the grip is drag-only. */
interface FieldRow extends CardRow<CatalogueField> {}

const rowColumn = createRowColumnHelper<FieldRow>();

/** Shared editor body for a catalogue field. Rendered inside the expanded row
 *  editor. Kept as a component so the field edits stay in one place (DRY). */
interface FieldEditorProps {
  field: { name: string; type: FieldType; prompt: string; vocabSources: string[]; maxComponents: number; netCount: number | null; shortlistCount: number | null };
  lists: VocabSource[];
  /** Global retrieval-net count — shown in the override's blank-state desc. */
  netCount: number;
  /** Global AI shortlist count — per-component candidate multiplier basis. */
  shortlistCount: number;
  onName: (v: string) => void;
  onType: (v: FieldType) => void;
  onMaxComponents: (v: number) => void;
  /** Per-field retrieval-net override; null clears it (use the global). */
  onNet: (v: number | null) => void;
  /** Per-field shortlist override; null clears it (use the global). */
  onShortlist: (v: number | null) => void;
  onPrompt: (v: string) => void;
  onAddSource: (vId: string) => void;
  onRemoveSource: (vId: string) => void;
}

function FieldEditor({ field, lists, netCount, shortlistCount, onName, onType, onMaxComponents, onNet, onShortlist, onPrompt, onAddSource, onRemoveSource }: FieldEditorProps) {
  const sources = field.vocabSources || [];
  const available = lists.filter((v) => !sources.includes(v.id));
  // Radix keeps the last-selected item's label displayed even after it's
  // filtered out of `available`, leaving the trigger blank. Remounting via a
  // changing `key` resets it back to uncontrolled/placeholder state each add.
  const [addKey, setAddKey] = useState(0);
  // The shortlist desc shows this field's effective value (override, else
  // the global), matching what the pipeline actually does.
  const effShortlist = field.shortlistCount ?? shortlistCount;
  return (
    <>
      <FieldInput
        label="Field Name"
        value={field.name}
        onChange={(e) => onName(e.target.value)}
        placeholder="Field name"
        desc="Shown in the fields list and as the column header in exported results."
      />
      <Field
        label="Type"
        desc="Whether the AI can suggest any value (Open-ended) or must pick from attached vocabulary sources (Controlled vocab)."
      >
        <Segmented
          value={field.type}
          onChange={(v) => onType(v as FieldType)}
          options={[
            { value: "open", label: "Open-ended" },
            { value: "vocab", label: "Controlled vocab" },
          ]}
        />
      </Field>
      {field.type === "vocab" && (
        <FieldInput
          label="Distinct components"
          type="number"
          value={String(field.maxComponents)}
          onChange={(e) => onMaxComponents(Number(e.target.value))}
          desc={componentsDesc(field.maxComponents, effShortlist)}
        />
      )}
      {field.type === "vocab" && (
        <div className="grid grid-cols-2 gap-2.5">
          <FieldInput
            label="Net override"
            type="number"
            value={field.netCount === null ? "" : String(field.netCount)}
            onChange={(e) => onNet(e.target.value.trim() === "" ? null : Number(e.target.value))}
            placeholder={`blank = global ${netCount}`}
            desc={`Candidates the embedding search returns per component before fusion (1–100). Blank uses the global ${netCount}. Raise for a wide candidate net on a hard field; lower to trim the validation prompt.`}
          />
          <FieldInput
            label="Shortlist override"
            type="number"
            value={field.shortlistCount === null ? "" : String(field.shortlistCount)}
            onChange={(e) => onShortlist(e.target.value.trim() === "" ? null : Number(e.target.value))}
            placeholder={`blank = global ${shortlistCount}`}
            desc={`Alternates per kind in the review dropdown. Blank uses the global ${shortlistCount}.`}
          />
        </div>
      )}
      {field.type === "vocab" && (
        <Field
          label="Vocabulary Sources"
          labelSuffix={sources.length === 0 && (
            <Badge variant="destructive" className="gap-1 text-[10px] font-normal tracking-[0.04em]">
              <AlertTriangle className="size-2.5" />
              No source added
            </Badge>
          )}
          desc="Terms the AI can draw from and match against for this field."
        >
          <div className="flex flex-wrap items-center gap-1">
            {sources.map((sid) => {
              const vl = lists.find((v) => v.id === sid);
              if (!vl) return null;
              return (
                <div key={sid} className="flex items-center gap-1 rounded border px-2.5 py-1 text-sm">
                  <span>{displayName(vl)}</span>
                  <button type="button" onClick={() => onRemoveSource(sid)} title="Remove this source" className="text-muted-foreground pl-1 cursor-pointer"><X className="size-2.5" /></button>
                </div>
              );
            })}
            {available.length > 0 && (
              <Select key={addKey} onValueChange={(v) => { if (v) onAddSource(v); setAddKey((k) => k + 1); }}>
                <SelectTrigger className="text-muted-foreground h-8 w-auto gap-1 text-[13px]">
                  <SelectValue placeholder="+ Add source" />
                </SelectTrigger>
                <SelectContent>
                  {available.map((v) => (
                    <SelectItem key={v.id} value={v.id}>{displayName(v)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
        </Field>
      )}
      <FieldTextarea
        label="Prompt Instruction"
        desc={field.type === "vocab"
          ? "Guides how the AI writes this field's answer — for controlled-vocab fields it is also the component judge's distinct definition (what counts as one), and your pick preferences reach validation from here."
          : "Teach the AI how to answer this field."}
        value={field.prompt}
        onChange={(e) => onPrompt(e.target.value)}
        rows={2}
        className="resize-y leading-relaxed"
      />
    </>
  );
}
