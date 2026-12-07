import { useCallback, useMemo, useState } from "react";
import { createRowColumnHelper } from "../../hooks/useRowTable";
import { BookOpen } from "lucide-react";
import type { AppActions } from "../../app/actions";
import type { AppState } from "../../app/state";
import { displayName } from "../../app/styles";
import { activeEmbeddingProvider, activeProvider } from "../../lib/ai";
import { vocabSyncBlockReason } from "../../app/vocabSettings";
import { rowDirty } from "../../app/drafts";
import { FieldInput } from "./FormControls";
import { SectionLabel } from "@/components/common/SectionLabel";
import { AddButton } from "@/components/common/AddButton";
import { EmptyState } from "@/components/common/EmptyState";
import { InfoCard } from "@/components/common/InfoCard";
import { TabIntro } from "@/components/common/TabIntro";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { UnsavedBadge } from "./UnsavedBadge";
import { ExpandCollapseAll } from "@/components/common/ExpandCollapseAll";
import { SortableList } from "./SortableList";
import { EmbeddingStatusBadge, VocabSourceEditor, type VocabRow } from "./VocabSourceEditor";

interface Props {
  state: AppState;
  actions: AppActions;
}

const rowColumn = createRowColumnHelper<VocabRow>();

export function VocabTab({ state, actions }: Props) {
  const { settings } = state;

  // Only `name` is draft-buffered per card — files/fields/embedding have real
  // Rust-side disk effects and persist straight to settings (see addFilesToSource
  // etc. in actions.ts), so once a vocabDraft exists (created by *any* vocab
  // edit, not just a rename), it must not be read wholesale: that would freeze
  // every card's files/fields/embedding at whatever they were when the draft
  // was created, hiding later Add-file(s)/sync/flush results until the draft is
  // cleared (Save/Discard or a reload). Keep the draft's ordering and pending
  // name, but source every other field from settings.
  const live = state.vocabDraft
    ? {
        vocabSources: state.vocabDraft.vocabSources.map((v) => {
          const saved = settings.vocabSources.find((s) => s.id === v.id);
          return saved ? { ...saved, name: v.name } : v;
        }),
      }
    : { vocabSources: settings.vocabSources };

  const anySyncing = Object.keys(state.vocabSyncProgress).length > 0;
  // Derived model-staleness input: a source synced with another model than the
  // active provider shows Stale (see embeddingModelStale) — never persisted.
  const activeModel = activeEmbeddingProvider(settings)?.model ?? null;
  // The per-file "Enrich empty cells" button talks to the chat provider.
  const chatProvider = activeProvider(settings) ?? null;

  // One file group open at a time per source — bounds how much is loaded in
  // memory. Held here rather than in the card, so a source keeps its open
  // file across a collapse.
  const [openFile, setOpenFile] = useState<Record<string, string | null>>({});
  const toggleFile = useCallback((sourceId: string, filename: string) => {
    setOpenFile((cur) => ({ ...cur, [sourceId]: cur[sourceId] === filename ? null : filename }));
  }, []);

  const rows: VocabRow[] = live.vocabSources.map((vs) => {
    const saved = settings.vocabSources.find((s) => s.id === vs.id);
    return {
      id: vs.id,
      vs,
      // Only the Display Name is draft-buffered (files/sync persist straight
      // to disk), so that's all a row's dirtiness compares.
      dirty: rowDirty(!!state.vocabDraft, vs, saved, (a, b) => (a.name ?? "") !== (b.name ?? "")),
      cardStatus: state.vocabCardSaveStatus[vs.id] ?? null,
      cardError: state.vocabCardError[vs.id],
      syncProgress: state.vocabSyncProgress[vs.id],
      syncBlockReason: vocabSyncBlockReason(vs, !!settings.activeEmbeddingProvider),
    };
  });

  // Summary columns: name / status / delete.
  const columns = useMemo(
    () => [
      rowColumn.display({
        id: "name",
        header: "Name",
        cell: ({ row }) => {
          const files = row.original.vs.files.length;
          return (
            <>
              <BookOpen className="size-3.5 shrink-0" />
              <div className="min-w-0">
                <div className="truncate text-[15px] font-medium">{displayName(row.original.vs)}</div>
                <div className="text-muted-foreground truncate text-[11px]">
                  {`${files} file${files === 1 ? "" : "s"}`}
                </div>
              </div>
              <UnsavedBadge dirty={row.original.dirty} />
            </>
          );
        },
      }),
      rowColumn.display({
        id: "status",
        header: "Status",
        cell: ({ row }) => (
          <EmbeddingStatusBadge
            source={row.original.vs}
            progress={row.original.syncProgress}
            activeModel={activeModel}
          />
        ),
      }),
      rowColumn.display({
        id: "delete",
        header: "",
        cell: ({ row }) => (
          <Button
            onClick={(e) => { e.stopPropagation(); void actions.removeVocabSource(row.original.id); }}
            variant="ghostDestructive"
            size="icon"
            className="size-6"
            title="Delete"
          >
            <span className="text-[13px] leading-none">×</span>
          </Button>
        ),
      }),
    ],
    [activeModel, actions],
  );

  return (
    <div className="flex flex-col gap-2.5">
      <TabIntro>
        Manage the vocabulary sources fields can draw terms from. A source can hold multiple files; its terms are embedded
        into a local index (configure the embedding model in Settings → Model Providers) so cataloguing sends a short, relevant
        shortlist instead of the whole source. Click a row to rename, add files, or sync.
      </TabIntro>

      {/* Retrieval settings — top-level pipeline knobs (persist on change). */}
      <InfoCard>
        <SectionLabel>Retrieval settings</SectionLabel>
        <div className="grid grid-cols-2 gap-2.5">
          <FieldInput
            label="Initial net count"
            value={String(settings.vocabNetCount)}
            onChange={(e) => actions.setVocabNetCount(Number(e.target.value))}
            type="number"
            desc="Candidates the embedding search returns per field (1–100). Validation judges the whole net; fields can override this per field."
          />
          <FieldInput
            label="AI shortlist count"
            value={String(settings.vocabShortlistCount)}
            onChange={(e) => actions.setVocabShortlistCount(Number(e.target.value))}
            type="number"
            desc="Alternates per kind in the review dropdown (≤ net count)."
          />
        </div>
      </InfoCard>

      <div className="flex items-center justify-between gap-2">
        <ExpandCollapseAll
          onExpandAll={() => actions.setAllExpanded("settingsVocabExpanded", live.vocabSources.map((v) => v.id), true)}
          onCollapseAll={() => actions.setAllExpanded("settingsVocabExpanded", live.vocabSources.map((v) => v.id), false)}
        />
        <div className="flex items-center gap-2">
          <Button
            onClick={() => void actions.syncAllVocab()}
            variant="outline"
            size="sm"
            disabled={anySyncing || !settings.activeEmbeddingProvider || !live.vocabSources.some((v) => v.files.length > 0)}
            title={!settings.activeEmbeddingProvider ? "Add and activate an embedding provider in Settings → Model Providers first" : undefined}
            className="text-muted-foreground"
          >
            Sync all
          </Button>
          <Button
            onClick={() => void actions.flushAllVocab()}
            variant="outline"
            size="sm"
            disabled={anySyncing}
            className="text-muted-foreground"
          >
            Flush all embeddings
          </Button>
        </div>
      </div>

      <Card className="gap-0 overflow-hidden p-0">
        <SortableList
          data={rows}
          columns={columns}
          grid="grid-cols-[48px_minmax(0,1fr)_180px_50px]"
          getRowId={(row) => row.id}
          expandedIds={state.settingsVocabExpanded}
          onToggleRow={actions.toggleVocab}
          onReorder={(ids) => void actions.reorderVocab(ids)}
          renderEditor={(row) => (
            <VocabSourceEditor
              row={row}
              activeModel={activeModel}
              chatProvider={chatProvider}
              openFile={openFile[row.id] ?? null}
              onToggleFile={toggleFile}
              actions={actions}
            />
          )}
          empty={<EmptyState>No vocabulary sources yet</EmptyState>}
        />
      </Card>

      <AddButton label="Add vocabulary source" onClick={actions.startAddVocabSource} />
    </div>
  );
}
