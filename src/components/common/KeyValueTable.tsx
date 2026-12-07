import type { ReactNode } from "react";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { useRowTable, createRowColumnHelper } from "../../hooks/useRowTable";
import { rowShade } from "../../lib/rowShade";
import { cn } from "@/lib/utils";

export interface KeyValueEntry {
  /** Stable row identity. */
  key: string;
  label: ReactNode;
  value: ReactNode;
  /** Rendered right after the label (e.g. a badge). */
  labelSuffix?: ReactNode;
}

interface KeyValueTableProps {
  entries: KeyValueEntry[];
  /** Width class for the label column (default `w-32`); the value takes the
   *  rest. Pass `valueWidth` instead for a name with a note pinned right. */
  labelWidth?: string;
  /** Width class for the value column; the labels then take the remaining room. */
  valueWidth?: string;
  /** Extra classes on every label cell — its typography, or `truncate` when the column is resizable. */
  labelClassName?: string;
  /** Extra classes on every value cell (e.g. `break-all`). */
  valueClassName?: string;
  /** Vertical padding per row: `normal` for reading, `compact` inside dense detail blocks. */
  density?: "normal" | "compact";
  /** A hairline between rows. */
  bordered?: boolean;
}

const columnHelper = createRowColumnHelper<KeyValueEntry>();
const KEY_VALUE_COLUMNS = [columnHelper.display({ id: "label" }), columnHelper.display({ id: "value" })];

/** A headerless key→value block: a label column, a value column, a stripe on
 *  every second row. Labels truncate and name themselves on hover; text size
 *  and colour inherit from the surrounding block. The rows are not
 *  interactive, so they take no hover tint. */
export function KeyValueTable({
  entries,
  labelWidth = "w-32",
  valueWidth,
  labelClassName,
  valueClassName,
  density = "normal",
  bordered = false,
}: KeyValueTableProps) {
  const table = useRowTable({ data: entries, columns: KEY_VALUE_COLUMNS, getRowId: (entry) => entry.key });
  const padding = density === "compact" ? "py-0.5" : "py-1";
  return (
    <Table className="w-full table-fixed">
      <TableBody>
        {table.getRowModel().rows.map((row) => {
          const entry = row.original;
          return (
            <TableRow
              key={row.id}
              data-slot="key-value-row"
              className={cn("hover:bg-transparent", rowShade(row.index), !bordered && "border-0")}
            >
              <TableCell
                className={cn(
                  "text-muted-foreground gap-1.5 overflow-hidden pr-2 pl-0 align-top whitespace-nowrap",
                  padding,
                  // A sized value column leaves the labels the remaining room.
                  valueWidth ? undefined : labelWidth,
                  labelClassName,
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate" title={typeof entry.label === "string" ? entry.label : undefined}>
                    {entry.label}
                  </span>
                  {entry.labelSuffix}
                </span>
              </TableCell>
              <TableCell
                className={cn(
                  "text-foreground align-top whitespace-normal [overflow-wrap:anywhere] [word-break:break-word]",
                  padding,
                  "px-0",
                  valueWidth,
                  valueClassName,
                )}
              >
                {entry.value}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
