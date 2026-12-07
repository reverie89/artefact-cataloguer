import { FileSpreadsheet, Trash2 } from "lucide-react";
import type { AppActions } from "../../app/actions";
import type { AppState } from "../../app/state";
import type { ArtefactRow } from "../../app/types";
import { useRowTable, createRowColumnHelper } from "../../hooks/useRowTable";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { ResultRow } from "./ResultRow";

interface Props {
  group: { fileId: string; sourceName: string; rows: ArtefactRow[] };
  state: AppState;
  actions: AppActions;
  convertFileSrc: (path: string) => string;
  /** True while this file's delete-all confirmation is open — the whole group tints. */
  confirmingDelete: boolean;
  onDelete: () => void;
}

const resultColumn = createRowColumnHelper<ArtefactRow>();
/** The strip's two cells, S/N and Status. `ResultRow` draws them itself; the
 *  model exists so each row knows its place in the group (the stripe). */
const RESULT_COLUMNS = [resultColumn.display({ id: "sn" }), resultColumn.display({ id: "status" })];

/** Group pill label: a bare count until processing starts, `n/m … OK` while
    partly done, plain `m … OK` once every visible record is done. */
function recordsPill(total: number, done: number): string {
  const n = `${total} record${total === 1 ? "" : "s"}`;
  if (done === 0) return n;
  return done === total ? `${n} OK` : `${done}/${n} OK`;
}

/** One source file's block in the results list: its header, then its records.
 *  The rows are a table model so each one knows its position in the group. */
export function ResultGroup({ group, state, actions, convertFileSrc, confirmingDelete, onDelete }: Props) {
  // Tallies track the visible (filtered) rows, like the count itself.
  const done = group.rows.filter((r) => r.status === "done").length;
  const errors = group.rows.filter((r) => r.status === "error").length;
  const cancelled = group.rows.filter((r) => r.status === "cancelled").length;
  const table = useRowTable({ data: group.rows, columns: RESULT_COLUMNS, getRowId: (row) => row.uid });

  return (
    <div className={cn(confirmingDelete && "bg-destructive/10")}>
      <div className="bg-muted/70 border-border/60 flex shrink-0 items-center gap-2 border-b px-5 py-1.5">
        <FileSpreadsheet className="text-primary size-3.5 shrink-0" />
        <span className="text-muted-foreground min-w-0 truncate text-[13px] font-medium">{group.sourceName}</span>
        <Badge variant="secondary" className="text-[11px]">{recordsPill(group.rows.length, done)}</Badge>
        {errors > 0 && (
          <Badge variant="destructive" className="text-[11px]">{errors} error{errors === 1 ? "" : "s"}</Badge>
        )}
        {cancelled > 0 && (
          <Badge variant="outline" className="text-[11px]">{cancelled} cancelled</Badge>
        )}
        <span className="flex-1" />
        <Button
          onClick={onDelete}
          variant="ghostDestructive"
          size="icon-sm"
          aria-label={`Delete all records from ${group.sourceName}`}
          className={cn(confirmingDelete && "text-destructive")}
        >
          <Trash2 className="size-3" />
        </Button>
      </div>
      {table.getRowModel().rows.map((row) => (
        <ResultRow key={row.id} row={row.original} index={row.index + 1} state={state} actions={actions} convertFileSrc={convertFileSrc} />
      ))}
    </div>
  );
}
