import { useCallback, useMemo, useRef, useState } from "react";
import { createRowColumnHelper } from "../../hooks/useRowTable";
import { Eye, FileText } from "lucide-react";
import type { AppActions } from "../../app/actions";
import type { AppState, CardRow } from "../../app/state";
import { _DEF_AF, _DEF_ARTEFACT_ANALYSIS_SYSTEM_PROMPT_INSTRUCTION, normalizeArtefactField } from "../../app/defaults";
import { fieldsDiffer, rowDirty } from "../../app/drafts";
import { buildPromptPreview } from "../../lib/ai";
import type { ArtefactField, Settings } from "../../app/types";
import { CardActions } from "./CardActions";
import { Field, FieldInput, FieldTextarea, OptionalBadge, Segmented } from "./FormControls";
import { PromptPreviewSheet } from "./PromptPreviewSheet";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { AddButton } from "@/components/common/AddButton";
import { EmptyState } from "@/components/common/EmptyState";
import { InfoCard } from "@/components/common/InfoCard";
import { cn } from "@/lib/utils";
import type { SaveState } from "./SaveActions.types";
import { UnsavedBadge } from "./UnsavedBadge";
import { ExpandCollapseAll } from "@/components/common/ExpandCollapseAll";
import { SortableList } from "./SortableList";
import { useScrollNewRowIntoView } from "../../hooks/useScrollNewRowIntoView";

interface Props {
  state: AppState;
  actions: AppActions;
}

export function ArtefactFileTab({ state, actions }: Props) {
  const { settings } = state;

  // Render from the pending draft if there are unsaved edits, otherwise from
  // persisted settings. Edits accumulate in the draft and only hit disk on Save.
  const live = state.artefactDraft ?? {
    artefactAnalysisSystemPromptInstruction: settings.artefactAnalysisSystemPromptInstruction ?? "",
    artefactFields: settings.artefactFields || _DEF_AF,
  };
  const artefactAnalysisInstrDirty =
    !!state.artefactDraft &&
    (state.artefactDraft.artefactAnalysisSystemPromptInstruction ?? "") !== (settings.artefactAnalysisSystemPromptInstruction ?? "");

  // Local UI state for the artefact-analysis prompt preview sheet — mirrors
  // CataloguingFieldsTab's previewOpen. Transient tab affordance, not reducer state.
  const [previewOpen, setPreviewOpen] = useState(false);
  // Effective settings (persisted merged with the in-progress draft) so the
  // preview reflects exactly what would be sent if the user saved now. Memoized
  // so the preview builder below has a stable dependency.
  const previewSettings: Settings = useMemo(
    () => ({
      ...settings,
      artefactFields: live.artefactFields,
      artefactAnalysisSystemPromptInstruction: live.artefactAnalysisSystemPromptInstruction,
    }),
    [settings, live.artefactFields, live.artefactAnalysisSystemPromptInstruction]
  );
  const buildArtefactAnalysisPreview = useCallback(
    () => buildPromptPreview(previewSettings),
    [previewSettings]
  );

  // A row is "unsaved" when it's newly added (no persisted match) or its
  // draft entry differs from the persisted column.
  const rows: ArtefactColumnRow[] = live.artefactFields.map((field) => {
    const saved = (settings.artefactFields || _DEF_AF).find((s) => s.id === field.id);
    return {
      id: field.id,
      field,
      dirty: rowDirty(
        !!state.artefactDraft,
        field,
        saved,
        (a, b) => fieldsDiffer(
          normalizeArtefactField(a),
          normalizeArtefactField(b),
          ["id", "name", "role", "description", "prompt", "includeForAI", "includeInExport", "useColumnLetter", "column"],
        ),
      ),
      cardStatus: state.artefactCardSaveStatus[field.id] ?? null,
    };
  });

  // Per-row DOM refs so a newly-added row can be scrolled into view.
  const rowRefs = useRef<Record<string, HTMLElement | null>>({});
  useScrollNewRowIntoView(rows.length, rowRefs, rows[rows.length - 1]?.id);

  // Summary columns: name / description.
  const columns = useMemo(
    () => [
      rowColumn.display({
        id: "name",
        header: "Name",
        cell: ({ row }) => (
          <>
            <span className="truncate text-[15px] font-semibold">{row.original.field.name || "Untitled column"}</span>
            {row.original.field.role === "image" && (
              <span className="bg-muted text-muted-foreground ml-1.5 rounded-sm px-1.5 py-0.5 align-middle text-[11px] font-medium">
                image
              </span>
            )}
            <UnsavedBadge dirty={row.original.dirty} />
          </>
        ),
      }),
      rowColumn.display({
        id: "description",
        header: "Description",
        cell: ({ row }) => (
          <span className="text-muted-foreground truncate text-sm">{row.original.field.description || "—"}</span>
        ),
      }),
    ],
    [],
  );

  return (
    <div className="flex flex-col gap-2.5">
      {/* File-format + per-column behaviour explanation — reads like CataloguingFieldsTab's Part-1 context card. */}
      <InfoCard>
        <div className="flex items-center gap-2 text-sm font-semibold">
          <FileText className="size-4 text-primary" /><span>File Format &amp; Columns</span>
        </div>
        <div className="text-muted-foreground text-[13px] leading-relaxed">
          The artefact file must be a spreadsheet (<strong className="text-foreground">.xlsx</strong>) with a header row.
        </div>
        <div className="text-muted-foreground text-[13px] leading-relaxed">
          Every column configured here must resolve to a spreadsheet column when the file is parsed — by its Header Text matching the header row, or by the Column Letter set on it — even if some cells are empty. Only columns configured here appear in the source record panel and the export — unconfigured spreadsheet columns are ignored entirely. The AI receives every configured column when it examines each artefact, unless you turn a column&apos;s Include for AI toggle off.
        </div>
      </InfoCard>

      {/* Unified System Prompt (artefact analysis). Persona + observational
          guidance only — the XML reply contract lives solely in Rust's
          build_unified_prompt (visible in the Preview) so an edit here can
          never break response parsing. */}
      <InfoCard>
          <Field
            label="System Prompt"
            desc="The assistant's persona and judgement guidance only. The reply format is fixed and appended by the app (see the preview), so it cannot drift against edits here. Edit with care."
            action={
            <>
              <Button onClick={() => setPreviewOpen(true)} variant="secondary" size="sm" className="shrink-0">
                <Eye className="size-3" />
                <span>Preview Prompt</span>
              </Button>
              {state.promptEditing ? (
                <Button
                  onClick={() => { actions.updateArtefactAnalysisSystemPromptInstruction(_DEF_ARTEFACT_ANALYSIS_SYSTEM_PROMPT_INSTRUCTION); actions.setPromptEditing(false); }}
                  variant="ghost"
                  size="sm"
                  className="shrink-0"
                >
                  Reset to default
                </Button>
              ) : (
                <Button onClick={() => void actions.overridePrompt()} variant="secondary" size="sm" className="shrink-0">
                  Override
                </Button>
              )}
            </>
          }
        >
          <Textarea
            value={live.artefactAnalysisSystemPromptInstruction || ""}
            onChange={(e) => actions.updateArtefactAnalysisSystemPromptInstruction(e.target.value)}
            readOnly={!state.promptEditing}
            rows={5}
            className={cn("resize-y leading-relaxed", !state.promptEditing && "bg-muted/40 text-muted-foreground")}
          />
        </Field>
        <CardActions
          dirty={artefactAnalysisInstrDirty}
          status={state.artefactCardSaveStatus["artefact-analysis-instruction"] ?? null}
          onSave={() => { void actions.saveArtefactAnalysisSystemPromptInstruction(); actions.setPromptEditing(false); }}
          onDiscard={() => { void actions.discardArtefactAnalysisSystemPromptInstruction(); actions.setPromptEditing(false); }}
        />
      </InfoCard>

      <ExpandCollapseAll
        onExpandAll={() => actions.setAllExpanded("artefactFieldExpanded", live.artefactFields.map((f) => f.id), true)}
        onCollapseAll={() => actions.setAllExpanded("artefactFieldExpanded", live.artefactFields.map((f) => f.id), false)}
      />

      <Card className="gap-0 overflow-hidden p-0">
        <SortableList
          data={rows}
          columns={columns}
          grid="grid-cols-[48px_minmax(0,1fr)_minmax(0,1fr)]"
          getRowId={(row) => row.id}
          expandedIds={state.artefactFieldExpanded}
          onToggleRow={actions.toggleAF}
          onReorder={(ids) => void actions.reorderAF(ids)}
          rowRefs={rowRefs}
          renderEditor={(row) => (
            <ArtefactColumnEditor field={row.field} dirty={row.dirty} cardStatus={row.cardStatus} actions={actions} />
          )}
          empty={<EmptyState>No columns defined yet</EmptyState>}
        />
      </Card>

      <AddButton label="Add Column" onClick={actions.startAddAF} />

      <PromptPreviewSheet
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        build={buildArtefactAnalysisPreview}
        description={
          <>
            The exact message sent to your AI provider when it catalogues each artefact,
            including the persona and the app-fixed reply contract with the per-field XML
            enumeration. The artefact row&apos;s source values are produced at parse time, so the
            <span className="px-1 font-mono">&lt;artefact_file&gt;</span>
            record is shown as an empty placeholder; the extracted image is attached as a separate
            content block. Reflects your current (possibly unsaved) edits.
          </>
        }
      />
    </div>
  );
}

/** Everything one artefact-column card shows or does. Clicking anywhere on the
 *  row toggles its editor (mirrors CataloguingFieldsTab); the grip is drag-only. */
interface ArtefactColumnRow extends CardRow<ArtefactField> {}

const rowColumn = createRowColumnHelper<ArtefactColumnRow>();

/** The expanded body of an artefact-column card, inside the card-list's
 *  recessed panel. The image column (role "image") is purpose-locked: its
 *  header stays editable so it can match the sheet, but it cannot be deleted
 *  and its bytes always reach the AI. */
function ArtefactColumnEditor({ field: af, dirty, cardStatus, actions }: { field: ArtefactField; dirty: boolean; cardStatus: SaveState; actions: AppActions }) {
  const isImage = af.role === "image";
  return (
    <>
      {/* Identify By gates the two inputs below — draft-buffered like the
          Segmented toggles further down (updateAF coerces the string). On
          Column Letter, the field reads positionally and Header Text is
          hidden: the name is only the row's label. */}
      <Field
        label="Identify By"
        desc="Header Text matches this column against the uploaded spreadsheet's header row. Column Letter reads it positionally from that Excel column, regardless of the header text."
      >
        <Segmented
          value={af.useColumnLetter ? "letter" : "name"}
          onChange={(v) => actions.updateAF(af.id, "useColumnLetter", v === "letter" ? "true" : "false")}
          options={[
            { value: "name", label: "Header text" },
            { value: "letter", label: "Column letter" },
          ]}
        />
      </Field>
      {af.useColumnLetter ? (
        <FieldInput
          label="Column Letter"
          value={af.column}
          onChange={(e) => actions.updateAF(af.id, "column", e.target.value)}
          placeholder="e.g. C"
          desc="Excel column letter (A, B, … AA) this column is read from, regardless of the header text."
        />
      ) : (
        <FieldInput
          label="Header Text"
          value={af.name}
          onChange={(e) => actions.updateAF(af.id, "name", e.target.value)}
          desc="Must match a column header in the uploaded spreadsheet (case-insensitive; spaces and line breaks count as the same)."
        />
      )}
      <FieldInput
        label="Description"
        value={af.description}
        onChange={(e) => actions.updateAF(af.id, "description", e.target.value)}
        placeholder="What does this column contain?"
        desc="Internal note about this column, shown in the columns list — not sent to the AI."
        labelSuffix={<OptionalBadge />}
      />
      {/* AI inclusion — draft-buffered like Include in Export below (the
          Segmented emits "true"/"false" strings; updateAF coerces to a
          boolean on the draft). Off keeps the column export-only: its
          values never reach the model and its prompt instruction is
          omitted. The image column has no toggle: its bytes ride to the
          model on the row itself, always. */}
      {isImage ? (
        <Field label="Include for AI">
          {/* Pinned on: the image rides to the model on the row itself, so the
              toggle has no off state. Rendered as the usual (disabled) control
              with the reason on mouseover. */}
          <span title="Always on — the artefact image is always sent to the AI when it examines and validates each row.">
            <Segmented
              value="true"
              onChange={() => {}}
              disabled
              options={[
                { value: "true", label: "Yes" },
                { value: "false", label: "No" },
              ]}
            />
          </span>
        </Field>
      ) : (
        <Field
          label="Include for AI"
          desc="Send this column's values to the AI when it examines each artefact. Turn off to keep the column out of the AI's view — its values still appear in the source record panel, and in the export when Include in Export is on."
        >
          <Segmented
            value={af.includeForAI ? "true" : "false"}
            onChange={(v) => actions.updateAF(af.id, "includeForAI", v)}
            options={[
              { value: "true", label: "Yes" },
              { value: "false", label: "No" },
            ]}
          />
        </Field>
      )}
      {isImage ? (
        <FieldTextarea
          label="Prompt Instruction"
          value={af.prompt}
          onChange={(e) => actions.updateAF(af.id, "prompt", e.target.value)}
          placeholder="How should the AI describe the artefact?"
          desc="Guidance for the AI's internal description of the artefact (used when validating its term picks). Leave blank to fall back to the app's default wording."
          rows={2}
          className="resize-y leading-relaxed"
        />
      ) : (
        <FieldTextarea
          label="Prompt Instruction"
          value={af.prompt}
          onChange={(e) => actions.updateAF(af.id, "prompt", e.target.value)}
          placeholder="Teach the AI how to read this column's values (optional)"
          desc="Teach the AI how to read this column when cataloguing — e.g. what its values mean or how to use them. Leave blank to send the value with no field-specific guidance; the instruction is then omitted from the prompt. Only used when Include for AI is on."
          labelSuffix={<OptionalBadge />}
          rows={2}
          className="resize-y leading-relaxed"
        />
      )}
      {/* Export inclusion — draft-buffered like the fields above (the
          Segmented emits "true"/"false" strings; updateAF coerces to a
          boolean on the draft). An image column's bytes are embedded per
          row when this is on; other columns write their record value. */}
      <Field
        label="Include in Export"
        desc="Add this column as a leading column in the exported spreadsheet, before the catalogue fields. Image columns embed their bytes."
      >
        <Segmented
          value={af.includeInExport ? "true" : "false"}
          onChange={(v) => actions.updateAF(af.id, "includeInExport", v)}
          options={[
            { value: "true", label: "Yes" },
            { value: "false", label: "No" },
          ]}
        />
      </Field>
      {/* Per-card actions: Delete/Discard/Save target only this column.
          Delete buffers into the draft (flushed by the Apply banner) — and is
          absent on the image column, which cannot be deleted. */}
      <CardActions
        dirty={dirty}
        status={cardStatus}
        onSave={() => void actions.saveArtefactCard(af.id)}
        onDiscard={() => actions.discardArtefactCard(af.id)}
        onDelete={isImage ? undefined : () => void actions.removeAF(af.id)}
        deleteLabel="Delete Column"
      />
    </>
  );
}
