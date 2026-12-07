import {
  columnVisibilityFeature,
  createColumnHelper,
  createExpandedRowModel,
  metaHelper,
  rowExpandingFeature,
  tableFeatures,
  useTable,
  type Row,
  type RowData,
  type TableOptions,
} from "@tanstack/react-table";

/** Extra per-column data any table may set: the classes its header and body
 *  cells share (a width, an alignment). */
interface RowTableColumnMeta {
  className?: string;
}

/** The feature set every row table registers: expansion (a row's editor or
 *  detail) and column visibility (hidden helper columns). No table sorts,
 *  filters or pages, so none registers those. */
const rowTableFeatures = tableFeatures({
  rowExpandingFeature,
  columnVisibilityFeature,
  expandedRowModel: createExpandedRowModel(),
  columnMeta: metaHelper<RowTableColumnMeta>(),
});

type RowTableFeatures = typeof rowTableFeatures;

/** A row of any `useRowTable` table. */
export type RowTableRow<TData extends RowData> = Row<RowTableFeatures, TData>;

type RowTableOptions<TData extends RowData> = Omit<TableOptions<RowTableFeatures, TData>, "features">;

/** The column list a `useRowTable` table takes. */
export type RowTableColumns<TData extends RowData> = RowTableOptions<TData>["columns"];

/** Column helper typed to the shared feature set. */
export function createRowColumnHelper<TData extends RowData>() {
  return createColumnHelper<RowTableFeatures, TData>();
}

/**
 * The one place a row table's instance is created. Every table in the app —
 * lists, key→value blocks, dropdowns — goes through it, so they all carry
 * the same features and differ only in their data, columns and state.
 */
export function useRowTable<TData extends RowData>(options: RowTableOptions<TData>) {
  return useTable({ ...options, features: rowTableFeatures });
}
