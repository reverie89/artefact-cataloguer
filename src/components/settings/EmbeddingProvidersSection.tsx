import { useMemo, useRef, type ChangeEvent } from "react";
import { createRowColumnHelper } from "../../hooks/useRowTable";
import { AddButton } from "@/components/common/AddButton";
import { EmptyState } from "@/components/common/EmptyState";
import { TabIntro } from "@/components/common/TabIntro";
import type { AppActions } from "../../app/actions";
import { EMBEDDING_PROVIDER_AUTHORED_KEYS, embeddingProviderDraftEntry, embeddingProviderDraftFromSettings, type AppState, type EmbeddingProviderDraft } from "../../app/state";
import { fieldsDiffer, rowDirty } from "../../app/drafts";
import type { EmbeddingProvider } from "../../app/types";
import { EmbeddingProviderEditor } from "./EmbeddingProviderEditor";
import { StatusBadge, type TestStatus } from "./ProviderStatus";
import { UnsavedBadge } from "./UnsavedBadge";
import { SortableList } from "./SortableList";
import type { SaveState } from "./SaveActions.types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { useScrollNewRowIntoView } from "../../hooks/useScrollNewRowIntoView";

interface Props {
  state: AppState;
  actions: AppActions;
}

/** Everything one embedding-provider card shows or does. */
interface EmbeddingRow {
  id: string;
  entry: EmbeddingProviderDraft["providers"][number];
  isActive: boolean;
  dirty: boolean;
  testStatus: TestStatus;
  testError?: string;
  cardStatus: SaveState;
  cardError?: string;
  onRename: (e: ChangeEvent<HTMLInputElement>) => void;
  onSetActive: () => void;
}

const rowColumn = createRowColumnHelper<EmbeddingRow>();

/** True when a single draft entry differs from its persisted embedding
 *  provider — drives the per-row "unsaved" badge. Per-row twin of isTabDirty
 *  in drafts.ts; compares only the user-authored keys
 *  (EMBEDDING_PROVIDER_AUTHORED_KEYS), so Test Connection's machine-written
 *  fields never flag the row. */
function entryDiffers(e: EmbeddingProviderDraft["providers"][number], p: EmbeddingProvider): boolean {
  return fieldsDiffer(e, embeddingProviderDraftEntry(p), EMBEDDING_PROVIDER_AUTHORED_KEYS);
}

/** Embedding-model provider list, rendered as a second card-list within the
 *  same "modelProviders" tab, below the vision VisionProvidersSection.
 *  Structurally a near-copy of VisionProvidersSection.tsx — same
 *  draft/save/discard shape — since embeddings may run on a completely
 *  different vendor/endpoint than chat+vision. */
export function EmbeddingProvidersSection({ state, actions }: Props) {
  const { settings } = state;
  const live = state.embProviderDraft ?? embeddingProviderDraftFromSettings(settings);

  const rows: EmbeddingRow[] = live.providers.map((entry) => {
    const saved = settings.embeddingProviders.find((p) => p.id === entry.id);
    const transient = state.embProvStatus[entry.id]?.test ?? null;
    return {
      id: entry.id,
      entry,
      isActive: entry.id === live.activeProvider,
      dirty: rowDirty(!!state.embProviderDraft, entry, saved, entryDiffers),
      testStatus: transient ?? (entry.connStatus === "untested" ? null : entry.connStatus),
      testError: state.embProvStatus[entry.id]?.error,
      cardStatus: state.embProvCardSaveStatus[entry.id] ?? null,
      cardError: state.embProvCardError[entry.id],
      onRename: (e) => actions.setEmbProvF(entry.id, "name", e),
      onSetActive: () => void actions.setActiveEmbProv(entry.id),
    };
  });

  const cardRefs = useRef<Record<string, HTMLElement | null>>({});
  useScrollNewRowIntoView(rows.length, cardRefs, rows[rows.length - 1]?.id);

  // Cells read their callbacks from row data: `actions` is a new object every
  // render, and a column built from it would remount the name input per keystroke.
  // Summary columns: provider / model / status / active. Custom gateways have
  // no connection test, so their Status cell shows nothing.
  const columns = useMemo(
    () => [
      rowColumn.display({
        id: "provider",
        header: "Embedding Provider",
        cell: ({ row }) =>
          row.getIsExpanded() ? (
            <Input
              value={row.original.entry.name}
              onChange={row.original.onRename}
              onClick={(e) => e.stopPropagation()}
              placeholder="Provider name"
              aria-label="Provider name"
              className="h-7 min-w-0"
            />
          ) : (
            <>
              <span className="truncate text-[15px] font-semibold">{row.original.entry.name || "Untitled provider"}</span>
              <UnsavedBadge dirty={row.original.dirty} />
            </>
          ),
      }),
      rowColumn.display({
        id: "model",
        header: "Model",
        cell: ({ row }) => <span className="text-muted-foreground truncate text-sm">{row.original.entry.model || "—"}</span>,
      }),
      rowColumn.display({
        id: "status",
        header: "Status",
        cell: ({ row }) =>
          row.original.entry.apiFormat === "custom" ? (
            <span className="text-muted-foreground text-sm">—</span>
          ) : (
            <StatusBadge status={row.original.testStatus} error={row.original.testError} />
          ),
      }),
      rowColumn.display({
        id: "active",
        header: "Active",
        // Kept interactive via stopPropagation so the row doesn't toggle.
        // "Set Active" persists immediately to disk (no per-card Save needed).
        cell: ({ row }) => (
          <div onClick={(e) => e.stopPropagation()}>
            {row.original.isActive ? (
              <Badge variant="default" className="w-fit tracking-[0.04em]">Active</Badge>
            ) : (
              <Button
                onClick={row.original.onSetActive}
                variant="outline"
                size="sm"
              >
                Set Active
              </Button>
            )}
          </div>
        ),
      }),
    ],
    [],
  );

  return (
    <div className="flex flex-col gap-2.5">
      <TabIntro>
        Configure the models used to embed vocabulary terms and, at parse time, artefact descriptions and the artefact image
        for shortlisted retrieval. Embedding models MUST be multimodal (text + image) — the per-row pipeline embeds the
        artefact image unconditionally, so a text-only model hard-fails that row. Switching models marks vocabulary syncs
        stale — re-sync sources after changing the model. Embeddings can run on a different vendor than the vision provider
        above — e.g. a local multimodal model here alongside a hosted vision provider.
      </TabIntro>

      <Card className="gap-0 overflow-hidden p-0">
        <SortableList
          data={rows}
          columns={columns}
          grid="grid-cols-[48px_minmax(0,1fr)_minmax(0,1fr)_130px_118px]"
          getRowId={(row) => row.id}
          expandedIds={state.embProviderExpanded}
          onToggleRow={actions.toggleEmbProv}
          onReorder={(ids) => void actions.reorderEmbProv(ids)}
          rowRefs={cardRefs}
          renderEditor={(row) => (
            <EmbeddingProviderEditor
              entry={row.entry}
              testStatus={row.testStatus}
              testError={row.testError}
              showKey={state.showEmbProvKey}
              dirty={row.dirty}
              cardStatus={row.cardStatus}
              cardError={row.cardError}
              actions={actions}
            />
          )}
          empty={
            <EmptyState>
              No embedding providers configured. Vocabulary sources will fall back to full-list prompts until one is added.
            </EmptyState>
          }
        />
      </Card>

      <AddButton label="Add Embedding Provider" onClick={actions.startAddEmbProv} />
    </div>
  );
}
