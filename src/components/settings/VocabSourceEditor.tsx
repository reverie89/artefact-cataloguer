import { useCallback, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Upload, XCircle } from "lucide-react";
import type { AppActions } from "../../app/actions";
import type { Provider, VocabSource } from "../../app/types";
import { embeddingModelStale, vocabSyncErrorHint } from "../../app/vocabSettings";
import { useDropZone } from "../../hooks/useDropZone";
import { CardActions } from "./CardActions";
import { FieldInput } from "./FormControls";
import { VocabFileTable } from "./VocabFileTable";
import { DisabledReason } from "@/components/common/DisabledReason";
import { AddButton } from "@/components/common/AddButton";
import { SectionLabel } from "@/components/common/SectionLabel";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn, formatPercent } from "@/lib/utils";
import type { SaveState } from "./SaveActions.types";

type SyncProgress = { rowsDone: number; rowsTotal: number; retryInSecs?: number; fileProgress?: Record<string, { rowsDone: number; rowsTotal: number }> };

/** Everything one vocabulary-source card shows or does. */
export interface VocabRow {
  id: string;
  vs: VocabSource;
  dirty: boolean;
  cardStatus: SaveState;
  cardError?: string;
  syncProgress?: SyncProgress;
  /** Why the Sync button is disabled (missing files / embedding provider), or
   *  null when sync can run. */
  syncBlockReason: string | null;
}

interface Props {
  row: VocabRow;
  /** Model of the currently-active embedding provider — drives the derived
   *  model-staleness state (badge + summary). */
  activeModel: string | null;
  /** The active chat provider — the per-file enrich pass talks to it. */
  chatProvider: Provider | null;
  /** The file whose group is open in this source, if any. */
  openFile: string | null;
  onToggleFile: (sourceId: string, filename: string) => void;
  actions: AppActions;
}

/** The expanded body of a vocabulary-source card, inside the card-list's
 *  recessed panel: its name, its files, the embedding summary and the sync
 *  controls. */
export function VocabSourceEditor({ row, activeModel, chatProvider, openFile, onToggleFile, actions }: Props) {
  const { id: sourceId, vs, dirty, cardStatus, cardError, syncProgress, syncBlockReason } = row;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const syncing = !!syncProgress;
  const hasFiles = vs.files.length > 0;
  // Stable toggle for the memoized VocabFileTable (identity, not inline arrow).
  const toggleFile = useCallback(
    (filename: string) => onToggleFile(sourceId, filename),
    [onToggleFile, sourceId],
  );

  const [isDropTarget, setIsDropTarget] = useState(false);
  const addFiles = useCallback((fl: FileList) => void actions.addFilesToSource(vs.id, fl), [actions, vs.id]);
  const { onDragOver, onDragLeave, onDrop } = useDropZone(setIsDropTarget, addFiles);

  return (
    <>
      <FieldInput
        label="Display Name"
        value={vs.name ?? ""}
        onChange={(e) => actions.updateVocabName(vs.id, e.target.value)}
        placeholder="Untitled source"
        desc="Shown wherever this source appears — the sources list and field configuration."
      />

      <div className="flex flex-col gap-1">
        <SectionLabel>Files</SectionLabel>
        <div className="text-muted-foreground text-[12px] leading-relaxed">
          Click a file to edit its rows. Pick each column's role in its header —{" "}
          <span className="text-foreground font-medium">Term</span> names the term (one per source),{" "}
          <span className="text-foreground font-medium">Label</span> is display-only,{" "}
          <span className="text-foreground font-medium">Enrich</span> feeds the embedding and gets its empty cells LLM-filled. Other columns stay unused.
          Nothing is assigned for you: a source syncs only once every file has its Term column.
        </div>
        <div
          onClick={hasFiles ? undefined : () => fileInputRef.current?.click()}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          className={cn(
            "rounded-md border border-dashed transition-colors",
            isDropTarget
              ? "bg-primary/5 border-primary"
              : // Click-to-browse and its hover tint are the empty state's
                // affordances; a populated area keeps only the drop target.
                hasFiles
                ? undefined
                : "cursor-pointer hover:bg-muted/50",
          )}
        >
          {vs.files.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1 py-4 text-center">
              <Upload className="text-muted-foreground size-3.5" />
              <div className="text-muted-foreground text-[13px]">
                Drop files here or <span className="text-primary">browse</span>. Accepted: .xlsx, .xls, .csv
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 p-1.5">
              {vs.files.map((f) => {
                const fp = syncing ? syncProgress?.fileProgress?.[f.filename] : undefined;
                return (
                  <VocabFileTable
                    key={f.filename}
                    sourceId={vs.id}
                    source={vs}
                    file={f}
                    expanded={openFile === f.filename}
                    onToggle={toggleFile}
                    fileProgress={fp}
                    chatProvider={chatProvider}
                    actions={actions}
                  />
                );
              })}
              <AddButton fit label="Add file(s) to this source" onClick={() => fileInputRef.current?.click()} />
            </div>
          )}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx,.xls,.csv"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) void actions.addFilesToSource(vs.id, e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      <div className="text-muted-foreground text-[12px] leading-relaxed">
        {embeddingSummary(vs, activeModel)}
      </div>

      {syncing && (
        <div className="flex flex-col gap-1">
          <div className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
            <div
              className="bg-primary h-full transition-all"
              style={{ width: syncProgress.rowsTotal ? formatPercent(syncProgress.rowsDone / syncProgress.rowsTotal) : "100%" }}
            />
          </div>
          <div className="text-muted-foreground text-[11px]">
            {syncProgress.retryInSecs
              ? `Rate limited — retrying in about ${syncProgress.retryInSecs}s (${syncProgress.rowsDone}/${syncProgress.rowsTotal} saved)…`
              : syncProgress.rowsTotal ? `Embedding ${syncProgress.rowsDone}/${syncProgress.rowsTotal}…` : "Diffing files…"}
          </div>
        </div>
      )}

      <div className="flex items-center gap-2">
        {syncing ? (
          <Button onClick={() => void actions.cancelVocabSync(vs.id)} variant="outline" size="sm">Cancel Sync</Button>
        ) : (
          <DisabledReason reason={syncBlockReason}>
            <Button
              onClick={() => void actions.syncVocabSource(vs.id)}
              variant="secondary"
              size="sm"
              disabled={!!syncBlockReason}
            >
              Sync now
            </Button>
          </DisabledReason>
        )}
        <Button
          onClick={() => void actions.flushVocabSource(vs.id)}
          variant="outline"
          size="sm"
          disabled={syncing || vs.embedding.status === "never"}
        >
          Flush embeddings
        </Button>
      </div>

      <CardActions
        dirty={dirty}
        status={cardStatus}
        errorMessage={cardError}
        onSave={() => void actions.saveVocabCard(vs.id)}
        onDiscard={() => void actions.discardVocabCard(vs.id)}
        onDelete={() => void actions.removeVocabSource(vs.id)}
        deleteLabel="Delete Source"
      />
    </>
  );
}

function embeddingSummary(vs: VocabSource, activeModel: string | null): string {
  const e = vs.embedding;
  switch (e.status) {
    case "never": return "Never embedded — add files and Sync to enable shortlisted retrieval.";
    case "stale": return `Stale — ${e.model ? `last embedded with ${e.model}, ` : ""}files or fields changed since. Sync to update.`;
    case "syncing": return "Syncing…";
    case "error": return e.lastError ? `Sync failed: ${vocabSyncErrorHint(e.lastError)} Details are in Logs.` : "Sync failed.";
    case "synced":
      // Derived staleness: synced, but with a different model than the active
      // provider — its vectors live in the old model's space. Distinct copy
      // from content-stale so the user knows why.
      if (embeddingModelStale(e, activeModel)) {
        return `Stale — last embedded with ${e.model}, but the active embedding model is ${activeModel}. Re-sync to re-embed.`;
      }
      return `Embedded with ${e.model} · ${e.rowsEmbedded ?? 0} terms · synced ${e.lastSyncedAt?.slice(0, 10) ?? ""}`;
  }
}

export function EmbeddingStatusBadge({ source, progress, activeModel }: { source: VocabSource; progress?: { rowsDone: number; rowsTotal: number }; activeModel: string | null }) {
  if (progress) {
    return <Badge variant="secondary" className="w-fit gap-1 tracking-[0.04em]"><Loader2 className="size-2.5 animate-spin" />Syncing{progress.rowsTotal ? ` ${formatPercent(progress.rowsDone / progress.rowsTotal)}` : "…"}</Badge>;
  }
  if (source.embedding.status === "synced") {
    if (embeddingModelStale(source.embedding, activeModel)) {
      return <Badge variant="secondary" className="w-fit gap-1 text-warning tracking-[0.04em]"><AlertTriangle className="size-2.5" />Stale</Badge>;
    }
    return <Badge variant="default" className="w-fit gap-1 tracking-[0.04em]"><CheckCircle2 className="size-2.5" />Up to date</Badge>;
  }
  switch (source.embedding.status) {
    // Stranded "syncing" (a lost completion write) only shows before the
    // startup reconciliation lands it; render the live-sync spinner so the
    // badge never contradicts the summary's "Syncing…".
    case "syncing": return <Badge variant="secondary" className="w-fit gap-1 tracking-[0.04em]"><Loader2 className="size-2.5 animate-spin" />Syncing…</Badge>;
    case "stale": return <Badge variant="secondary" className="w-fit gap-1 text-warning tracking-[0.04em]"><AlertTriangle className="size-2.5" />Stale</Badge>;
    case "error": return <Badge variant="destructive" className="w-fit gap-1 tracking-[0.04em]"><XCircle className="size-2.5" />Error</Badge>;
    default: return <Badge variant="secondary" className="w-fit tracking-[0.04em]">Never embedded</Badge>;
  }
}
