import { Ban, Download, Package, RotateCcw, Search, SearchX, SlidersHorizontal, Zap } from "lucide-react";
import type { AppActions } from "../../app/actions";
import type { AppState } from "../../app/state";
import type { ArtefactRow } from "../../app/types";
import { recordValueFor } from "../../lib/spreadsheet";
import { ResultGroup } from "./ResultGroup";
import { ExpandCollapseAll } from "@/components/common/ExpandCollapseAll";
import { SectionLabel } from "@/components/common/SectionLabel";
import { DestructiveBanner } from "@/components/common/DestructiveBanner";
import { useConfirmingTarget } from "../../hooks/useConfirmingTarget";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

interface Props {
  state: AppState;
  actions: AppActions;
  convertFileSrc: (path: string) => string;
}

export function ResultsPanel({ state, actions, convertFileSrc }: Props) {
  const { settings } = state;
  const q = state.resultsSearch.toLowerCase();
  // Retryable = rows that never reached `done`: AI failures plus rows the user
  // stopped (a stop leaves them cancelled; Retry sends them back to the queue).
  const failedCount = state.results.filter((r) => r.status === "error" || r.status === "cancelled").length;
  const readyCount = state.results.filter((r) => r.status === "ready").length;
  const queuedCount = state.results.filter((r) => r.status === "queued").length;
  // Rows waiting for the drainer: `ready` is the normal Start target; a stray
  // `queued` row can only exist between queueing and the drainer's pickup.
  const startableCount = readyCount + queuedCount;
  const matches = (r: ArtefactRow) => {
    if (state.resultsFilter !== "all" && r.status !== state.resultsFilter) return false;
    if (!q) return true;
    // Search the user-selected columns only: AF columns read from the parsed
    // `record` (case-insensitive header lookup, mirroring the parser/export),
    // catalogue fields read from the manual selection or the first AI
    // suggestion. Both are scoped by the picker — nothing is searched that the
    // user hasn't opted into.
    const record = r.record ?? {};
    const afHit = settings.artefactFields
      .filter((f) => state.searchColsAf.includes(f.id))
      .some((f) => recordValueFor(record, f.name).toLowerCase().includes(q));
    const catHit = settings.fields
      .filter((f) => state.searchColsCat.includes(f.id))
      .some((f) => {
        const sel = state.fieldSelections[`${r.uid}_${f.id}`];
        const ai = state.aiResults[r.uid]?.[f.name]?.[0]?.value || "";
        return (sel?.value || ai).toLowerCase().includes(q);
      });
    return afHit || catHit;
  };

  // Rows grouped by source file, in import order (rows of one import are
  // contiguous in `results`, so consecutive-run grouping is exact). Filtering
  // applies within groups; a group nothing matches disappears from the list.
  const groups: { fileId: string; sourceName: string; rows: ArtefactRow[] }[] = [];
  for (const r of state.results) {
    if (!matches(r)) continue;
    const last = groups[groups.length - 1];
    if (last && last.fileId === r.fileId) last.rows.push(r);
    else groups.push({ fileId: r.fileId, sourceName: r.sourceName, rows: [r] });
  }
  const visibleCount = groups.reduce((n, g) => n + g.rows.length, 0);
  // Expand all/Collapse all scope: the rows the user can currently see (the
  // SET_ALL_EXPANDED reducer replaces the map, so hidden rows lose expansion —
  // same semantics as the settings tabs).
  const visibleUids = groups.flatMap((g) => g.rows.map((r) => r.uid));

  // fileId whose delete-all confirmation is currently open: the whole group
  // tints so the target stays identifiable behind the dialog. deleteFileRows
  // resolves exactly when the dialog closes (either answer).
  const { confirming: confirmingDeleteFileId, run: runDeleteGroup } = useConfirmingTarget<string>();
  const handleDeleteGroup = (fileId: string) => runDeleteGroup(fileId, () => actions.deleteFileRows(fileId));

  const afAll = settings.artefactFields.length > 0 && state.searchColsAf.length === settings.artefactFields.length;
  const catAll = settings.fields.length > 0 && state.searchColsCat.length === settings.fields.length;
  // The search/filter/export row + the S/N|Status column header only mean
  // something when there are result rows. Gated on the source list (not the
  // filtered one) so the row stays visible when a query hides every row —
  // the user still needs to clear the search.
  const hasResults = state.results.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {/* Sticky header — only when there are result rows to act on. */}
      {hasResults && (
      <div className="bg-card border-b sticky top-0 z-10 flex shrink-0 items-center gap-2 px-5 py-2">
        <SectionLabel compact>Results</SectionLabel>
        <Badge variant="secondary" className="text-[13px]">{visibleCount}</Badge>
        {/* Column picker — multi-select across AF and catalogue columns, scoped
            to the search box. The trigger shows a count of active columns so
            the scope is visible without opening the popover. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="gap-1.5">
              <SlidersHorizontal className="size-3" />
              <span>Columns</span>
              <Badge variant="secondary" className="text-[12px]">{state.searchColsAf.length + state.searchColsCat.length}</Badge>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <ColumnGroup
              label="Artefact File"
              all={afAll}
              onAll={(next) => actions.setSearchColsAf(next ? settings.artefactFields.map((f) => f.id) : [])}
              empty="No columns configured"
              untitled="Untitled column"
              fields={settings.artefactFields}
              checked={state.searchColsAf}
              onToggle={actions.toggleSearchColAf}
            />
            <DropdownMenuSeparator />
            <ColumnGroup
              label="Catalogue Fields"
              all={catAll}
              onAll={(next) => actions.setSearchColsCat(next ? settings.fields.map((f) => f.id) : [])}
              empty="No fields configured"
              untitled="Untitled field"
              fields={settings.fields}
              checked={state.searchColsCat}
              onToggle={actions.toggleSearchColCat}
            />
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="bg-input focus-within:ring-ring/20 relative flex min-w-0 flex-1 items-center overflow-hidden rounded-md">
          <Search className="text-muted-foreground absolute left-2.5 size-3.5" />
          <Input
            value={state.resultsSearch}
            onChange={actions.setSearch}
            placeholder="Search artefacts…"
            className="border-0 bg-transparent pl-8 shadow-none focus-visible:ring-0"
          />
        </div>
        <Select value={state.resultsFilter} onValueChange={actions.setFilter}>
          <SelectTrigger className="text-muted-foreground h-8 w-auto gap-1 text-[13px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            <SelectItem value="ready">Ready</SelectItem>
            <SelectItem value="done">Done</SelectItem>
            <SelectItem value="processing">Processing</SelectItem>
            <SelectItem value="queued">Queued</SelectItem>
            <SelectItem value="error">Error</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
          </SelectContent>
        </Select>
        <ExpandCollapseAll
          onExpandAll={() => actions.setAllExpanded("expandedRows", visibleUids, true)}
          onCollapseAll={() => actions.setAllExpanded("expandedRows", visibleUids, false)}
        />
        {/* Persistent transport pair — disabled rather than hidden, so the
            controls never shift and the dimmed state itself reads the queue
            (Start dimmed: nothing waiting; Stop dimmed: nothing running). The
            pulse marks a fresh import: work waiting, queue still empty. */}
        <Button
          onClick={() => void actions.startQueue()}
          disabled={startableCount === 0}
          size="sm"
          className={cn(!state.queueRunning && readyCount > 0 && "animate-pulse")}
        >
          <Zap className="size-3" />
          <span>Start</span>
        </Button>
        <Button onClick={() => void actions.stopQueue()} disabled={!state.queueRunning} variant="outline" size="sm">
          <Ban className="size-3" />
          <span>Stop</span>
        </Button>
        {failedCount > 0 && (
          <Button onClick={actions.retryFailed} variant="secondary" size="sm">
            <RotateCcw className="size-3" />
            <span>Retry</span>
            <Badge variant="secondary" className="text-[12px]">{failedCount}</Badge>
          </Button>
        )}
        <Button onClick={() => void actions.exportResults()} variant="secondary" size="sm">
          <Download className="size-3" />
          <span>Export</span>
        </Button>
      </div>
      )}
      {/* Run/export feedback lives here, next to the controls that trigger it:
          queue pre-flight failures (Start) and blocked exports (Export). */}
      {hasResults && state.parseError && (
        <DestructiveBanner onDismiss={actions.dismissParseError} dismissLabel="Dismiss" className="mx-5 my-2">
          {state.parseError}
        </DestructiveBanner>
      )}
      {hasResults && state.exportWarning && (
        <DestructiveBanner onDismiss={actions.dismissExportWarning} dismissLabel="Dismiss" className="mx-5 my-2">
          {state.exportWarning}
        </DestructiveBanner>
      )}
      {/* Column header — table chrome for the rows above; hidden alongside it. */}
      {hasResults && (
      <div className="bg-muted/70 border-border/60 grid grid-cols-[80px_1fr] shrink-0 border-b px-5 py-1.5">
        {["S/N", "Status"].map((h) => (
          <SectionLabel key={h}>{h}</SectionLabel>
        ))}
      </div>
      )}

      {!hasResults ? (
        <div className="text-muted-foreground flex flex-col items-center justify-center gap-3 px-5 py-20 text-center">
          <Package className="size-7" />
          <div className="text-base leading-relaxed">
            Import an artefact file above —<br />its records will appear here, grouped by file
          </div>
        </div>
      ) : visibleCount === 0 ? (
        <div className="text-muted-foreground flex flex-col items-center justify-center gap-3 px-5 py-20 text-center">
          <SearchX className="size-7" />
          <div className="text-base leading-relaxed">
            {state.searchColsAf.length + state.searchColsCat.length === 0
              ? <>No matches — <strong className="text-muted-foreground font-medium">select at least one column</strong><br />to search, or clear your search</>
              : <>No matches — try a different search or filter</>}
          </div>
        </div>
      ) : (
        groups.map((g) => (
          <ResultGroup
            key={g.fileId}
            group={g}
            state={state}
            actions={actions}
            convertFileSrc={convertFileSrc}
            confirmingDelete={confirmingDeleteFileId === g.fileId}
            onDelete={() => void handleDeleteGroup(g.fileId)}
          />
        ))
      )}
    </div>
  );
}

/** One column-picker group: its label row with the All/Clear toggle, then the
 *  checkbox items (or the empty line). The Artefact File and Catalogue Fields
 *  pickers are the same UI over different column lists — one component so the
 *  two can't drift. */
function ColumnGroup({ label, all, onAll, empty, untitled, fields, checked, onToggle }: {
  label: string;
  all: boolean;
  onAll: (next: boolean) => void;
  empty: string;
  untitled: string;
  fields: { id: string; name: string }[];
  checked: string[];
  onToggle: (id: string) => void;
}) {
  return (
    <>
      <DropdownMenuLabel className="flex items-center justify-between">
        <span>{label}</span>
        <button
          type="button"
          onClick={() => onAll(!all)}
          className="text-primary hover:text-primary/80 text-[11px] font-medium normal-case tracking-normal"
        >
          {all ? "Clear" : "All"}
        </button>
      </DropdownMenuLabel>
      {fields.length === 0 ? (
        <div className="text-muted-foreground px-2 py-1 text-[13px] italic">{empty}</div>
      ) : fields.map((f) => (
        <DropdownMenuCheckboxItem
          key={f.id}
          checked={checked.includes(f.id)}
          onCheckedChange={() => onToggle(f.id)}
          onSelect={(e) => e.preventDefault()}
        >
          {f.name || untitled}
        </DropdownMenuCheckboxItem>
      ))}
    </>
  );
}
