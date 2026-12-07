// The Logs drawer's Events tab: the streaming transcript as one table. The
// stream is split into sections (lib/logs `buildLogSections`), one record's
// stages under a collapsible header, general events inline; rows with a
// `verbose` envelope expand on click into the request/response detail
// (LogsVerboseBlock).

import { Fragment, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { flexRender } from "@tanstack/react-table";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useRowTable, RowTableRow, createRowColumnHelper } from "../../hooks/useRowTable";
import { buildLogSections, type LogEvent, type LogSection, type LogStatus } from "../../lib/logs";
import { rowShade } from "../../lib/rowShade";
import { cn, formatDuration } from "@/lib/utils";
import { rowLabel } from "../../app/actions";
import { LogsVerboseBlock } from "./LogsVerboseBlock";

export const STATUS_LABEL: Record<LogStatus, string> = {
  ok: "ok",
  busy: "busy",
  fail: "fail",
};

export const STATUS_DOT_CLASS: Record<LogStatus, string> = {
  ok: "bg-success",
  busy: "bg-warning",
  fail: "bg-destructive",
};

export function LogsEventsTable({ events }: { events: LogEvent[] }) {
  // Which events show their request/response detail, keyed by event id.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const sections = useMemo(() => buildLogSections(events), [events]);
  // An event's position within its own section: stripes restart under every
  // group header, so each block of a record reads on its own.
  const ordinalById = useMemo(() => {
    const ordinals = new Map<number, number>();
    for (const section of sections) section.events.forEach((e, i) => ordinals.set(e.id, i));
    return ordinals;
  }, [sections]);
  const ordinal = useMemo(
    () => eventColumn.columns([eventColumn.accessor((e) => ordinalById.get(e.id) ?? 0, { id: "ordinal" })]),
    [ordinalById],
  );
  const table = useRowTable({
    data: events,
    columns: [...EVENT_COLUMNS, ...ordinal],
    getRowId: (e) => String(e.id),
    state: { expanded, columnVisibility: { ordinal: false } },
    onExpandedChange: (updater) =>
      setExpanded((current) => {
        const next = typeof updater === "function" ? updater(current) : updater;
        return next === true ? current : next;
      }),
    getRowCanExpand: (row) => Boolean(row.original.verbose),
  });

  return (
    // The stock wrapper scrolls on its own, which would make it the sticky
    // header's scroll parent — the pane around this table is.
    <Table containerClassName="overflow-visible" className="w-full table-fixed border-collapse text-[12.5px]">
      <TableHeader className="sticky top-0 z-[1]">
        {table.getHeaderGroups().map((headerGroup) => (
          <TableRow key={headerGroup.id} className="bg-card hover:bg-card">
            {headerGroup.headers.map((header) => (
              <TableHead
                key={header.id}
                size="compact"
                className={cn(
                  "text-muted-foreground text-[10.5px] font-semibold uppercase tracking-[0.06em]",
                  header.column.columnDef.meta?.className,
                )}
              >
                {flexRender(header.column.columnDef.header, header.getContext())}
              </TableHead>
            ))}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {sections.map((section) => {
          const grouped = section.rowId !== undefined;
          const collapsed = grouped && !!collapsedGroups[section.rowId!];
          return (
            <Fragment key={grouped ? section.rowId : "general"}>
              {grouped && (
                <GroupHeaderRow
                  section={section}
                  collapsed={!!collapsed}
                  onToggle={(key) => setCollapsedGroups((m) => ({ ...m, [key]: !m[key] }))}
                />
              )}
              {!collapsed &&
                section.events.map((e) => {
                  const row = table.getRow(String(e.id));
                  return (
                    <Fragment key={e.id}>
                      <EventRow row={row} />
                      {row.getIsExpanded() && <VerboseRow row={row} />}
                    </Fragment>
                  );
                })}
            </Fragment>
          );
        })}
      </TableBody>
    </Table>
  );
}

/** One collapsible group header for a record's section: label derived from the
 *  group's first captured source record (via the shared `rowLabel` authority)
 *  so the name survives row deletion and edits. A shade deeper than the row
 *  stripe, so a header never reads as one more shaded row. */
function GroupHeaderRow({
  section,
  collapsed,
  onToggle,
}: {
  section: LogSection;
  collapsed: boolean;
  onToggle: (key: string) => void;
}) {
  const record = section.events.find((e) => e.verbose?.record)?.verbose?.record;
  const label = record ? rowLabel({ record }) : "Row";
  return (
    <TableRow
      onClick={() => onToggle(section.rowId!)}
      className="bg-muted/70 hover:bg-muted/70 border-border/60 cursor-pointer"
    >
      <TableCell colSpan={4} className="p-2 pl-2.5">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {collapsed ? (
            <ChevronRight className="text-muted-foreground size-3 shrink-0" />
          ) : (
            <ChevronDown className="text-muted-foreground size-3 shrink-0" />
          )}
          <span className="text-foreground truncate text-[12px] font-medium">{label}</span>
          <span className="text-muted-foreground shrink-0 text-[11px]">
            · {section.events.length} {section.events.length === 1 ? "event" : "events"}
          </span>
        </span>
      </TableCell>
    </TableRow>
  );
}

/** One stream event as a table row; rows with a `verbose` envelope expand into
 *  the detail sub-row beneath them. The open tint wins over the stripe. */
function EventRow({ row }: { row: RowTableRow<LogEvent> }) {
  const hasVerbose = Boolean(row.original.verbose);
  const isOpen = row.getIsExpanded();
  return (
    <TableRow
      onClick={hasVerbose ? row.getToggleExpandedHandler() : undefined}
      className={cn(
        "border-border/60",
        hasVerbose && "cursor-pointer",
        rowShade(Number(row.getValue("ordinal"))),
        isOpen && "bg-primary/10",
      )}
    >
      {row.getVisibleCells().map((cell) => (
        <TableCell key={cell.id} className={cell.column.columnDef.meta?.className}>
          {flexRender(cell.column.columnDef.cell, cell.getContext())}
        </TableCell>
      ))}
    </TableRow>
  );
}

/** The request/response detail beneath an expanded event. A panel of its
 *  own tint, so it never reads as part of the stripe. */
function VerboseRow({ row }: { row: RowTableRow<LogEvent> }) {
  const verbose = row.original.verbose!;
  return (
    <TableRow className="bg-muted/40 hover:bg-muted/40">
      <TableCell colSpan={row.getVisibleCells().length} className="border-border p-2.5">
        <LogsVerboseBlock
          verbose={verbose}
          elapsedMs={row.original.elapsedMs}
          label={row.original.label}
          detail={row.original.detail}
        />
      </TableCell>
    </TableRow>
  );
}

const eventColumn = createRowColumnHelper<LogEvent>();

/** An event's visible columns. `meta.className` lands on both the header and
 *  the body cell, so a column's width and alignment are stated once. */
const EVENT_COLUMNS = eventColumn.columns([
  eventColumn.accessor("ts", {
    header: "Time",
    meta: { className: "text-muted-foreground w-[100px] whitespace-nowrap" },
    cell: (info) => <span className="text-[11px]">{info.getValue()}</span>,
  }),
  eventColumn.accessor("label", {
    header: "Stage",
    meta: { className: "overflow-hidden text-foreground" },
    cell: ({ row, getValue }) => (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {row.original.verbose &&
          (row.getIsExpanded() ? (
            <ChevronDown className="text-muted-foreground size-3" />
          ) : (
            <ChevronRight className="text-muted-foreground size-3" />
          ))}
        <span className="truncate">
          {getValue()}
          {row.original.detail && (
            <span className="text-muted-foreground mt-px block truncate text-[11px]">
              {row.original.detail}
            </span>
          )}
        </span>
      </span>
    ),
  }),
  eventColumn.accessor("elapsedMs", {
    header: "Dur",
    meta: { className: "text-muted-foreground w-12 text-right whitespace-nowrap" },
    cell: (info) => <span className="text-[11px]">{formatDuration(info.getValue())}</span>,
  }),
  eventColumn.accessor("status", {
    header: "Status",
    meta: { className: "w-[60px] whitespace-nowrap" },
    cell: (info) => (
      <span className="inline-flex items-center gap-1.5">
        <span className={cn("size-2 rounded-full", STATUS_DOT_CLASS[info.getValue()])} />
        <span className="text-muted-foreground text-[11px]">{STATUS_LABEL[info.getValue()]}</span>
      </span>
    ),
  }),
]);
