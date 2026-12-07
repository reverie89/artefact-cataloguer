import { useMemo, useRef, type ChangeEvent } from "react";
import { createRowColumnHelper } from "../../hooks/useRowTable";
import { AddButton } from "@/components/common/AddButton";
import { EmptyState } from "@/components/common/EmptyState";
import { TabIntro } from "@/components/common/TabIntro";
import type { AppActions } from "../../app/actions";
import { providerDraftEntry, providerDraftFromSettings, PROVIDER_AUTHORED_KEYS, type AppState, type ProviderDraft } from "../../app/state";
import { fieldsDiffer, rowDirty } from "../../app/drafts";
import type { Provider } from "../../app/types";
import { VisionProviderEditor } from "./VisionProviderEditor";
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

/** Everything one vision-provider card shows or does. */
interface VisionRow {
  id: string;
  entry: ProviderDraft["providers"][number];
  isActive: boolean;
  dirty: boolean;
  testStatus: TestStatus;
  testError?: string;
  cardStatus: SaveState;
  cardError?: string;
  onRename: (e: ChangeEvent<HTMLInputElement>) => void;
  onSetActive: () => void;
}

const rowColumn = createRowColumnHelper<VisionRow>();

/** True when a single draft entry differs from its persisted provider — drives
 *  the per-row "unsaved" badge. Per-row twin of isTabDirty in drafts.ts;
 *  compares only the user-authored keys (PROVIDER_AUTHORED_KEYS), so Test
 *  Connection's machine-written fields never flag the row. */
function entryDiffers(e: ProviderDraft["providers"][number], p: Provider): boolean {
  return fieldsDiffer(e, providerDraftEntry(p), PROVIDER_AUTHORED_KEYS);
}

export function VisionProvidersSection({ state, actions }: Props) {
  const { settings } = state;
  // Render from the unified draft when there are pending edits, else settings.
  const live = state.providerDraft ?? providerDraftFromSettings(settings);

  const rows: VisionRow[] = live.providers.map((entry) => {
    const saved = settings.providers.find((p) => p.id === entry.id);
    // A row is "unsaved" when it's newly added (no persisted match) or its
    // draft entry differs from the persisted provider. ("Set Active" persists
    // immediately, so it doesn't contribute to per-card dirtiness.)
    // Resolve the Status shown in the row: the transient Test Connection
    // outcome wins (it carries the live "testing" + just-run result that
    // hasn't been Saved yet); when there's no transient entry, fall back to
    // the draft's persisted connStatus so the last verified result survives
    // a restart. "untested" maps to null ("Not tested").
    const transient = state.provStatus[entry.id]?.test ?? null;
    return {
      id: entry.id,
      entry,
      isActive: entry.id === live.activeProvider,
      dirty: rowDirty(!!state.providerDraft, entry, saved, entryDiffers),
      testStatus: transient ?? (entry.connStatus === "untested" ? null : entry.connStatus),
      testError: state.provStatus[entry.id]?.error,
      cardStatus: state.provCardSaveStatus[entry.id] ?? null,
      cardError: state.provCardError[entry.id],
      onRename: (e) => actions.setProvF(entry.id, "name", e),
      onSetActive: () => void actions.setActiveProv(entry.id),
    };
  });

  // Per-row DOM refs so a newly-added row can be scrolled into view,
  // anchoring its editor within the scroll pane.
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});
  useScrollNewRowIntoView(rows.length, cardRefs, rows[rows.length - 1]?.id);

  // Cells read their callbacks from row data: `actions` is a new object every
  // render, and a column built from it would remount the name input per keystroke.
  // Summary columns: provider / model / status / active. Custom providers
  // have no connection test to report.
  const columns = useMemo(
    () => [
      rowColumn.display({
        id: "provider",
        header: "Vision Provider",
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
        Configure the vision providers that power artefact analysis and validation. Add at least one provider to run the catalogue; click a row to edit its credentials and model.
      </TabIntro>

      <Card className="gap-0 overflow-hidden p-0">
        <SortableList
          data={rows}
          columns={columns}
          grid="grid-cols-[48px_minmax(0,1fr)_minmax(0,1fr)_130px_118px]"
          getRowId={(row) => row.id}
          expandedIds={state.providerExpanded}
          onToggleRow={actions.toggleProv}
          onReorder={(ids) => void actions.reorderProv(ids)}
          rowRefs={cardRefs}
          renderEditor={(row) => (
            <VisionProviderEditor
              entry={row.entry}
              testStatus={row.testStatus}
              testError={row.testError}
              showKey={state.showProvKey}
              dirty={row.dirty}
              cardStatus={row.cardStatus}
              cardError={row.cardError}
              actions={actions}
            />
          )}
          empty={
            <EmptyState>
              No vision providers configured. Add one below to enable cataloguing.
            </EmptyState>
          }
        />
      </Card>

      <AddButton label="Add Provider" onClick={actions.startAddProv} />
    </div>
  );
}
