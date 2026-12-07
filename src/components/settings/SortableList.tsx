import { useCallback, type ReactNode, type RefObject } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { flexRender, type RowData } from "@tanstack/react-table";
import { Table, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useRowTable, createRowColumnHelper, type RowTableColumns } from "../../hooks/useRowTable";
import { cn } from "@/lib/utils";
import { columnPadding, SortableRow } from "./SortableRow";

interface Props<T extends RowData> {
  /** Rows in display order. */
  data: T[];
  /** The summary columns after the grip; the first is the row's label. */
  columns: RowTableColumns<T>;
  /** The grid-template-columns class for the header and every summary row —
   *  the grip track first, then one track per column (fixed widths as plain
   *  px, flexible ones `minmax(0,1fr)` so cells can truncate). */
  grid: string;
  getRowId: (item: T) => string;
  /** Which rows show their editor, keyed by row id. */
  expandedIds: Record<string, boolean>;
  onToggleRow: (id: string) => void;
  /** Called with the full id list in the new order after a drop. */
  onReorder: (ids: string[]) => void;
  /** The row's expanded body, inside the shared recessed panel. */
  renderEditor: (item: T) => ReactNode;
  /** Shown under the header when there are no rows. */
  empty?: ReactNode;
  /** Receives each row's DOM node, keyed by id (scroll-new-row-into-view). */
  rowRefs?: RefObject<Record<string, HTMLElement | null>>;
}

/** Vertical drag-to-reorder card-list shared by the settings tabs (Fields,
 *  Artefact File, Vocab, Providers): a header row from the columns, one
 *  striped card per row, each with its editor beneath when expanded. Owns the
 *  table model, the DndContext/sensors wiring and the drop→reorder guard; the
 *  cards themselves are the shared SortableRow shell. The markup is the table
 *  parts but the layout is block/grid — a transform cleared from a real table
 *  section leaves it unpainted in WebKitGTK until hovered, so the drag
 *  transform must land on a block box. DndContext sits outside the <Table>
 *  because it renders dnd-kit's hidden accessibility <div>, which is illegal
 *  inside a <table>. The 5px PointerSensor activation distance keeps a normal
 *  row click a click, not a drag. */
export function SortableList<T extends RowData>({
  data,
  columns,
  grid,
  getRowId,
  expandedIds,
  onToggleRow,
  onReorder,
  renderEditor,
  empty,
  rowRefs,
}: Props<T>) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const columnHelper = createRowColumnHelper<T>();
  const table = useRowTable({
    data,
    columns: [columnHelper.display({ id: "grip", header: "" }), ...columns],
    getRowId,
    state: { expanded: expandedIds },
    getRowCanExpand: () => true,
  });
  const rows = table.getRowModel().rows;
  const ids = rows.map((row) => row.id);

  const onDragEnd = useCallback(
    (e: DragEndEvent) => {
      const { active, over } = e;
      if (!over || active.id === over.id) return;
      const from = ids.indexOf(active.id as string);
      const to = ids.indexOf(over.id as string);
      if (from === -1 || to === -1) return;
      onReorder(arrayMove(ids, from, to));
    },
    [ids, onReorder]
  );

  const headerGroup = table.getHeaderGroups()[0];
  const headerCount = headerGroup?.headers.length ?? 0;

  return (
    <>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <Table className="block w-full">
          <TableHeader className="block">
            <TableRow className={cn("grid items-center bg-muted/30 hover:bg-muted/30", grid)}>
              {headerGroup?.headers.map((header, index) => (
                <TableHead
                  key={header.id}
                  size="compact"
                  className={cn(
                    // Block layout has no vertical-align: the head centers its
                    // own text (align-middle is inert here).
                    "flex min-w-0 items-center",
                    "text-muted-foreground font-normal text-xs uppercase tracking-[0.1em]",
                    columnPadding(index, headerCount),
                    header.column.columnDef.meta?.className,
                  )}
                >
                  {flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <SortableContext items={ids} strategy={verticalListSortingStrategy}>
            {rows.map((row) => (
              <SortableRow
                key={row.id}
                row={row}
                grid={grid}
                onToggle={() => onToggleRow(row.id)}
                registerNode={rowRefs ? (node) => { rowRefs.current[row.id] = node; } : undefined}
                renderEditor={renderEditor}
              />
            ))}
          </SortableContext>
        </Table>
      </DndContext>
      {data.length === 0 && empty}
    </>
  );
}
