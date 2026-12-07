import { ChevronDown, ChevronRight, GripVertical } from "lucide-react";
import { type RowTableRow } from "../../hooks/useRowTable";
import type { ReactNode } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { flexRender, type RowData } from "@tanstack/react-table";
import { TableBody, TableCell, TableRow } from "@/components/ui/table";
import { rowShade } from "../../lib/rowShade";
import { cn } from "@/lib/utils";

/**
 * Horizontal room for the cell at `index` among `count` columns: the list's
 * outer padding (px-3.5) at both ends and the column gap (pr-2.5) between
 * columns. Shared by the header and the body so the columns line up.
 */
export function columnPadding(index: number, count: number): string {
  return cn(index === 0 && "pl-3.5", index === count - 1 ? "pr-3.5" : "pr-2.5");
}

interface Props<T extends RowData> {
  row: RowTableRow<T>;
  /** The list's grid-template-columns class, shared by the header and every
   *  summary row so their columns line up. */
  grid: string;
  /** Row click — toggles the editor. The grip is drag-only and stops propagation. */
  onToggle: () => void;
  /** Receives the row's DOM node (scroll-new-row-into-view). */
  registerNode?: (node: HTMLElement | null) => void;
  /** The row's expanded body, inside the shared recessed panel. */
  renderEditor: (item: T) => ReactNode;
}

/** One card of a settings card-list: a summary row — grip, chevron + label,
 *  the remaining cells — and, when the row is expanded, its editor in the
 *  recessed panel beneath. Both sit in one section that moves as a unit with
 *  the drag. The section's markup is the table parts but its layout is
 *  block/grid — a transform cleared from a real table section leaves it
 *  unpainted in WebKitGTK until hovered, so the drag transform must land on a
 *  block box (see the design-system decision log). The stripe is the summary
 *  row's alone: the panel keeps its own tint. Owns everything the card-lists
 *  share: the useSortable wiring, the drag transform/transition/opacity
 *  inline styles (the sanctioned runtime-computed exception), and the
 *  GripVertical handle — drag from the grip; clicking anywhere else on the
 *  row toggles. */
export function SortableRow<T extends RowData>({ row, grid, onToggle, registerNode, renderEditor }: Props<T>) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: row.id });
  const expanded = row.getIsExpanded();
  const cells = row.getVisibleCells();
  const [grip, label, ...rest] = cells;
  const count = cells.length;

  return (
    <TableBody
      ref={(node) => { setNodeRef(node); registerNode?.(node); }}
      className="border-border/60 block border-b"
      style={{
        transform: CSS.Transform.toString(transform) || undefined,
        transition,
        opacity: isDragging ? 0.4 : 1,
      }}
    >
      <TableRow onClick={onToggle} className={cn("grid items-center border-b-0 cursor-pointer", grid, rowShade(row.index))}>
        <TableCell className={cn("block min-w-0 py-2", columnPadding(0, count), grip.column.columnDef.meta?.className)}>
          <span
            className={cn("text-muted-foreground flex items-center", isDragging ? "cursor-grabbing" : "cursor-grab")}
            onClick={(e) => e.stopPropagation()}
            {...attributes}
            {...listeners}
          >
            <GripVertical className="size-3.5" />
          </span>
        </TableCell>
        <TableCell className={cn("block min-w-0 py-2", columnPadding(1, count), label.column.columnDef.meta?.className)}>
          <span className="flex min-w-0 items-center gap-2">
            {expanded ? <ChevronDown className="text-muted-foreground size-3" /> : <ChevronRight className="text-muted-foreground size-3" />}
            <span className="min-w-0">{flexRender(label.column.columnDef.cell, label.getContext())}</span>
          </span>
        </TableCell>
        {rest.map((cell, index) => (
          <TableCell
            key={cell.id}
            className={cn("block min-w-0 py-2", columnPadding(index + 2, count), cell.column.columnDef.meta?.className)}
          >
            {flexRender(cell.column.columnDef.cell, cell.getContext())}
          </TableCell>
        ))}
      </TableRow>
      {expanded && (
        <TableRow className="block border-b-0 hover:bg-transparent">
          {/* whitespace-normal: the shadcn cell default is whitespace-nowrap,
              and it inherits into every prose line of the expanded editor —
              clipping against the Card's overflow-hidden instead of wrapping. */}
          <TableCell colSpan={count} className="border-border/60 block bg-muted/30 whitespace-normal border-t p-0">
            <div className="animate-in fade-in slide-in-from-top-1 flex flex-col gap-2.5 px-3.5 pt-2.5 pb-3.5 duration-100">
              {renderEditor(row.original)}
            </div>
          </TableCell>
        </TableRow>
      )}
    </TableBody>
  );
}
