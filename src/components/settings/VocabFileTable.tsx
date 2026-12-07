// Editable per-file vocabulary table: one staged file's rows in a TanStack
// core model rendered as a virtualized block/grid list whose header carries
// the column controls (per-column role pickers — Term / Label / Enrich / –,
// remove ✕, add +), with cell/row/column CRUD written through to the staged
// file (debounced, csv via the Rust csv writer / xlsx via ExcelJS; each
// write returns the parse rule's tallies, which the problem banner renders
// live), per-file enrichment guidance, and the "Enrich empty cells" LLM
// pass (fills ONLY empty Enrichment cells; the non-empty guarantee lives in
// Rust). Problem rows — duplicate terms, then no-term records — always
// compose first, and sync refuses while any file still shows them. One
// group per file, one group expanded at a time — the parent owns the
// open-file state.

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  Plus,
  Sparkles,
  X,
  XCircle,
} from "lucide-react";
import { flexRender } from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import ExcelJS from "exceljs";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import type { AppActions } from "../../app/actions";
import type { Provider, VocabSource, VocabSourceFile } from "../../app/types";
import { DEFAULT_ENRICHMENT_GUIDANCE, fmt } from "../../app/defaults";
import { enrichFields, termFieldName } from "../../app/vocabColumnRoles";
import {
  cancelVocabEnrich,
  enrichVocabFile,
  readVocabFile,
  registerPendingVocabWrite,
  writeVocabFileCsv,
  writeVocabFileXlsx,
  type VocabEnrichEvent,
  type VocabFileContents,
} from "../../lib/vocab";
import { Button } from "@/components/ui/button";
import { FieldTextarea } from "./FormControls";
import { useConfirmDelete } from "../../hooks/useConfirmDelete";
import { useRowTable } from "../../hooks/useRowTable";
import {
  deriveRowFlags,
  withAddedColumn,
  withAddedRow,
  withoutColumn,
  withoutRow,
  withUpdatedCell,
  type VocabFileEdit,
} from "../../lib/vocabFileContents";
import { ColumnHead, DraftColumnHead } from "./VocabColumnHead";
import { DisabledReason } from "@/components/common/DisabledReason";
import { rowShade } from "../../lib/rowShade";
import { cn } from "@/lib/utils";

/** Rows a group may hold and stay editable — write-through rewrites the
 *  whole staged file, so it must never run on partially-loaded data. The
 *  table body is virtualized (DOM stays bounded); this cap is the JS/IPC
 *  memory valve. */
const EDIT_ROW_CAP = 100_000;
/** Locale-fixed count formatting: the webview's default locale can lack
 *  grouping (it rendered 1030389), and the app UI is English. */
const countFmt = new Intl.NumberFormat("en-US");
/** Rows shown read-only when a file exceeds the cap — enough to see the
 *  shape of the data and assign column roles. Problem rows (duplicates,
 *  no-term) always compose first, so the sample leads with them. */
const SAMPLE_ROWS = 50;
/** Write-through debounce: batch burst edits into one file write. */
const WRITE_DEBOUNCE_MS = 600;
/** Fixed row height for the virtualizer — the rows are uniform (single-line
 *  inputs), so no per-row measurement is needed: an h-6 input + the cell's
 *  py-0.5 + the row's 1px border-b. */
const ROW_HEIGHT_ESTIMATE = 29;

type SaveState = "idle" | "pending" | "saving" | "saved" | "error";

const DUP_TITLE = "Cannot sync because duplicate terms found.";
const NO_TERM_TITLE = "Cannot sync because a term value is missing.";

/** Minimal RFC-4180 CSV serialization for Export-as (quote cells containing
 *  separator/quote/newline, double the quotes, CRLF line endings). */
function toCsvString(rows: string[][]): string {
  return rows
    .map((row) =>
      row
        .map((cell) =>
          /[",\r\n]/.test(cell) ? `"${cell.replaceAll("\"", "\"\"")}"` : cell,
        )
        .join(","),
    )
    .join("\r\n");
}

async function buildXlsxBytes(headers: string[], rows: string[][]): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Vocabulary");
  if (headers.length > 0) ws.addRow(headers);
  for (const row of rows) ws.addRow(row);
  const buffer = await wb.xlsx.writeBuffer();
  return new Uint8Array(buffer as ArrayBuffer);
}

export interface VocabFileTableProps {
  sourceId: string;
  source: VocabSource;
  file: VocabSourceFile;
  expanded: boolean;
  /** Toggle this file's group — carries the filename so the parent can hold
   *  one stable callback (keeps the memo comparison trivial). */
  onToggle: (filename: string) => void;
  /** This file's slice of the source-wide sync progress, when syncing. */
  fileProgress?: { rowsDone: number; rowsTotal: number };
  /** The active chat provider, or null — gates the enrich pass. */
  chatProvider: Provider | null;
  actions: AppActions;
}

function VocabFileTableBase({ sourceId, source, file, expanded, onToggle, fileProgress, chatProvider, actions }: VocabFileTableProps) {
  const [contents, setContents] = useState<VocabFileContents | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [enrich, setEnrich] = useState<{ running: boolean; done: number; total: number } | null>(null);
  const [guidanceDraft, setGuidanceDraft] = useState(file.enrichmentGuidance ?? DEFAULT_ENRICHMENT_GUIDANCE);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const writeSeqRef = useRef(0);
  const pendingRowsRef = useRef<VocabFileEdit | null>(null);
  const confirm = useConfirmDelete();

  const isLegacyXls = file.filename.toLowerCase().endsWith(".xls");
  // Over-cap is about rows the editor can act on — usable rows (what sync
  // embeds), not raw padded records.
  const overCap = !!contents && contents.usableRecords > EDIT_ROW_CAP;
  const editable = !!contents && !isLegacyXls && !overCap && !enrich?.running;
  // Problem records (duplicate terms, no term value) block sync; the banner
  // counts them live from each write's Rust-computed tallies.
  const problems = !!contents && (contents.skippedRecords > 0 || contents.duplicateRecords > 0);

  // Load once per expansion; `reloadKey` forces a re-read after the Term role
  // changes (duplicates, empty-term skips and row order all hinge on it — the
  // view must follow). A re-expand after external changes also re-reads.
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    setLoadError(null);
    readVocabFile(sourceId, file.filename, termFieldName(source), EDIT_ROW_CAP + 1)
      .then((c) => {
        if (!cancelled) setContents(c);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(String((e as Error)?.message || e));
      });
    return () => {
      cancelled = true;
    };
    // `source` is read at effect time for the term column only; a role pick
    // re-reads via the flush below, not on every config change.
  }, [expanded, sourceId, file.filename, reloadKey]);

  // A Term role change re-reads the file — but only after any pending
  // debounced write lands, so the re-read can never surface pre-edit data.
  const termName = termFieldName(source);
  const prevTermRef = useRef(termName);
  useEffect(() => {
    if (prevTermRef.current === termName) return;
    prevTermRef.current = termName;
    let live = true;
    void (async () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      const pending = pendingRowsRef.current;
      pendingRowsRef.current = null;
      if (pending) await trackedWriteRef.current(pending);
      if (live) setReloadKey((k) => k + 1);
    })();
    return () => {
      live = false;
    };
  }, [termName]);

  // Write-through: whole-file rewrite, debounced and last-writer-wins per
  // group (one component instance per file, so the timer serializes bursts).
  // Takes the full edit slice — headers ride along so a structural column
  // edit lands on disk in the same write, not a render-time snapshot later.
  // The response carries the parse rule's tallies computed Rust-side over
  // the exact payload written — the banner's live counts, one authority.
  const writeNow = useCallback(
    async ({ headers, rows }: VocabFileEdit) => {
      const seq = ++writeSeqRef.current;
      setSaveState("saving");
      try {
        const cells = rows.map((r) => r.cells);
        // A headerless file round-trips as data-only; a headed file writes
        // its (read-only) header row back first.
        const payload = headers.length > 0 ? [headers, ...cells] : cells;
        const termColumn = termFieldName(source);
        const counts = file.filename.toLowerCase().endsWith(".csv")
          ? await writeVocabFileCsv(sourceId, file.filename, payload, termColumn)
          : await writeVocabFileXlsx(
              sourceId,
              file.filename,
              await buildXlsxBytes(headers, cells),
              payload,
              termColumn,
            );
        if (seq === writeSeqRef.current) {
          actions.vocabFileWritten(sourceId, file.filename, counts.sizeBytes);
          setContents((prev) =>
            prev
              ? {
                  ...prev,
                  totalRecords: counts.totalRecords,
                  usableRecords: counts.usableRecords,
                  skippedRecords: counts.skippedRecords,
                  duplicateRecords: counts.duplicateRecords,
                }
              : prev,
          );
          setSaveState("saved");
        }
      } catch {
        if (seq === writeSeqRef.current) setSaveState("error");
      }
    },
    [sourceId, file.filename, source, actions],
  );

  // Every editor write registers itself until it lands, so a sync started
  // mid-debounce flushes pending writes before reading the staged bytes
  // (see flushPendingVocabWrites in lib/vocab.ts).
  const trackedWrite = useCallback(
    (edit: VocabFileEdit) => {
      const write = writeNow(edit);
      registerPendingVocabWrite(`${sourceId}:${file.filename}`, write);
      return write;
    },
    [writeNow, sourceId, file.filename],
  );

  const scheduleWrite = useCallback(
    (next: VocabFileEdit) => {
      pendingRowsRef.current = next;
      setSaveState("pending");
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        const pending = pendingRowsRef.current;
        pendingRowsRef.current = null;
        if (pending) void trackedWrite(pending);
      }, WRITE_DEBOUNCE_MS);
    },
    [trackedWrite],
  );

  // Collapse/unmount must not drop a pending debounced write — flush it now.
  // (trackedWrite is stable per contents; the ref read keeps the effect cheap.)
  const trackedWriteRef = useRef(trackedWrite);
  trackedWriteRef.current = trackedWrite;
  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      const pending = pendingRowsRef.current;
      pendingRowsRef.current = null;
      if (pending) void trackedWriteRef.current(pending);
    },
    [],
  );

  const updateCell = useCallback(
    (rowIndex: number, colIndex: number, value: string) => {
      setContents((prev) => {
        if (!prev) return prev;
        const next = withUpdatedCell(prev, rowIndex, colIndex, value);
        scheduleWrite(next);
        return next;
      });
    },
    [scheduleWrite],
  );

  const addRow = useCallback(() => {
    setContents((prev) => {
      if (!prev) return prev;
      const next = withAddedRow(prev);
      scheduleWrite(next);
      return next;
    });
  }, [scheduleWrite]);

  const deleteRow = useCallback(
    (rowIndex: number) => {
      setContents((prev) => {
        if (!prev) return prev;
        const next = withoutRow(prev, rowIndex);
        scheduleWrite(next);
        return next;
      });
    },
    [scheduleWrite],
  );

  // Guarded delete: a row leaves the staged file at the next write, so the
  // destructive action confirms first (matches every other delete in the app).
  const handleDeleteRow = useCallback(
    async (rowIndex: number) => {
      const term = contents?.rows[rowIndex]?.cells[0] ?? "";
      const ok = await confirm.confirmDelete({
        title: "Delete row?",
        message: `"${term || "row " + (rowIndex + 1)}" will be removed from this file at the next save.`,
        confirmLabel: "Delete",
      });
      if (ok) deleteRow(rowIndex);
    },
    [confirm, deleteRow, contents],
  );

  // Column add: a draft column lives in the table's header (see DraftColumnHead).
  // Nothing enters `contents` — or disk — until the draft commits a valid name.
  const [addColumnOpen, setAddColumnOpen] = useState(false);
  const commitColumnDraft = useCallback(
    (name: string) => {
      setAddColumnOpen(false);
      setContents((prev) => {
        if (!prev) return prev;
        const next = withAddedColumn(prev, name);
        scheduleWrite(next);
        return next;
      });
    },
    [scheduleWrite],
  );

  // Column remove: confirmed like every destructive action in the app; the
  // column leaves the file (headers + each row's cell) at the next write.
  const removeColumn = useCallback(
    async (colIndex: number, header: string) => {
      const ok = await confirm.confirmDelete({
        title: "Remove column?",
        message: `"${header}" and its cells leave this file at the next save.`,
        confirmLabel: "Remove",
      });
      if (!ok) return;
      setContents((prev) => {
        if (!prev) return prev;
        const next = withoutColumn(prev, colIndex);
        scheduleWrite(next);
        return next;
      });
    },
    [confirm, scheduleWrite],
  );

  const exportAs = useCallback(async () => {
    let rows = contents?.rows.map((r) => r.cells);
    let headers = contents?.headers ?? [];
    if (!rows) {
      try {
        const c = await readVocabFile(sourceId, file.filename, null);
        rows = c.rows.map((r) => r.cells);
        headers = c.headers;
      } catch (e) {
        setLoadError(String((e as Error)?.message || e));
        return;
      }
    }
    const stem = file.filename.replace(/\.[^.]+$/, "") || "vocabulary";
    const target = await save({
      defaultPath: `${stem}${isLegacyXls ? ".xlsx" : ".csv"}`,
      filters: [
        { name: "CSV", extensions: ["csv"] },
        { name: "Excel workbook", extensions: ["xlsx"] },
      ],
    });
    if (!target) return;
    if (target.toLowerCase().endsWith(".xlsx")) {
      await writeFile(target, await buildXlsxBytes(headers, rows));
    } else {
      await writeFile(target, new TextEncoder().encode(toCsvString(headers.length > 0 ? [headers, ...rows] : rows)));
    }
  }, [contents, sourceId, file.filename]);

  // A file counts as term-ful only when the source's Term column is among
  // ITS headers — a sibling file's column doesn't count (sync refuses this
  // file, and enrichment is gated below).
  const hasTermColumn = !!termName && !!contents && contents.headers.includes(termName);
  const targets = enrichFields(source).map((f) => f.name);
  const rows = contents?.rows ?? [];
  // Live problem flags, derived from the held rows (never the read-time
  // snapshot) — so a tint clears the moment the fix that earned it lands.
  const termIndex = contents && termName ? contents.headers.indexOf(termName) : -1;
  const rowFlags = useMemo(() => deriveRowFlags(rows, termIndex), [rows, termIndex]);
  // Over-cap files render a read-only sample composed by Rust (duplicates
  // surfaced first) — enough to pick roles and spot problems; sync still
  // reads every record from disk.
  const tableRows = overCap ? rows.slice(0, SAMPLE_ROWS) : rows;
  // Enrich targets resolved against THIS file's headers (a sibling file may
  // carry columns this one doesn't) — targets the file lacks are simply not
  // fillable here.
  const targetIndexes = contents
    ? targets.map((t) => contents.headers.indexOf(t)).filter((i) => i >= 0)
    : [];
  const hasEmptyTargets =
    !overCap &&
    targetIndexes.length > 0 &&
    rows.some((r) => targetIndexes.some((i) => !(r.cells[i] ?? "").trim()));
  // One reason chain decides the enrich button: the first blocker wins, and
  // the same string is the disabled state's hover text.
  const enrichBlockReason = !chatProvider
    ? "Add and activate an AI provider in Settings → Model Providers first"
    : !contents
      ? "Still loading…"
      : !hasTermColumn
        ? termName
          ? `"${termName}" is not among this file's columns — assign Term to one of them first`
          : "Assign the Term role to a column first"
        : overCap
          ? "This file is too large to enrich in-app"
          : targetIndexes.length === 0
            ? "Assign at least one column the Enrich role first"
            : !hasEmptyTargets
              ? "No empty Enrichment cells to fill"
              : null;

  const runEnrich = useCallback(async () => {
    if (!contents || !chatProvider || !termName || !hasTermColumn) return;
    const enrichKey = `${sourceId}:${file.filename}`;
    const onProgress = (ev: VocabEnrichEvent) => {
      setEnrich({ running: ev.status === "enriching", done: ev.rowsDone, total: ev.rowsTotal });
    };
    setEnrich({ running: true, done: 0, total: 0 });
    try {
      // Only targets this file's headers actually resolve — Rust hard-errors
      // on unknown target names rather than silently skipping them.
      const fileTargets = targetIndexes.map((i) => contents.headers[i]);
      const result = await enrichVocabFile(
        enrichKey,
        chatProvider,
        file.enrichmentGuidance ?? DEFAULT_ENRICHMENT_GUIDANCE,
        termName,
        fileTargets,
        contents.headers,
        contents.rows.map((r) => r.cells),
        onProgress,
      );
      // result.rows mirrors contents.rows 1:1 (all rows, input order) with
      // only empty target cells filled — keep each row's dup flag.
      const mergedRows = contents.rows.map((r, i) => ({ ...r, cells: result.rows[i] ?? r.cells }));
      const next = { ...contents, rows: mergedRows };
      setContents(next);
      await trackedWrite(next);
      if (result.warnings.length > 0) {
        console.warn("[artefact] enrich warnings:", result.warnings);
      }
    } catch (e) {
      const message = String((e as Error)?.message || e);
      if (!message.includes("__ac_vocab_enrich_cancelled__")) {
        console.error("[artefact] enrich failed:", message);
      }
    } finally {
      setEnrich(null);
    }
  }, [contents, chatProvider, termName, hasTermColumn, targetIndexes, sourceId, file.filename, file.enrichmentGuidance, trackedWrite]);

  // Guidance is settings metadata — persist on blur, nothing to save/cancel.
  const saveGuidance = useCallback(() => {
    actions.setVocabFileGuidance(sourceId, file.filename, guidanceDraft.trim());
  }, [actions, sourceId, file.filename, guidanceDraft]);

  // A file without a header row gets synthetic display columns — they are
  // never written back and carry no role picker (roles key off real names).
  // Memoized on `contents` so the columns array (and the table's row model)
  // keeps a stable identity between renders.
  const { synthetic, displayHeaders } = useMemo(() => {
    const isSynthetic = !!contents && contents.headers.length === 0 && contents.rows.length > 0;
    const headers = isSynthetic
      ? (contents?.rows[0]?.cells ?? []).map((_, i) => `Column ${i + 1}`)
      : (contents?.headers ?? []);
    return { synthetic: isSynthetic, displayHeaders: headers };
  }, [contents]);

  // Core model only in practice: no sorting/paging, so row.index IS the data
  // index, which is the cell editor and the row/column deletes mutate by.
  const columns = useMemo(
    () =>
      displayHeaders.map((header, colIndex) => ({
        id: `col${colIndex}`,
        // Cells render directly from row data below; the header def carries
        // the role picker + remove control (real headers only).
        header: () =>
          synthetic ? (
            <span className="text-muted-foreground text-[11px]" title="No header row — roles need named columns">
              {header}
            </span>
          ) : (
            <ColumnHead
              header={header}
              source={source}
              actions={actions}
              removeReason={
                !editable
                  ? "Read-only here — columns cannot change"
                  : (source.fields.find((f) => f.name === header)?.role ?? "off") === "term"
                    ? "This is the Term column — assign Term to another column first"
                    : displayHeaders.length <= 1
                      ? "A file keeps at least one column"
                      : null
              }
              onRemove={() => void removeColumn(colIndex, header)}
            />
          ),
      })),
    [displayHeaders, synthetic, source, actions, editable, removeColumn],
  );
  const table = useRowTable({ data: tableRows, columns });
  // While the column draft is open, every row and the empty state carry one
  // placeholder cell so the table's geometry stays whole.
  const draftColumn = editable && !synthetic && addColumnOpen;
  // The body's shared column template — one gutter for the row controls,
  // one track per column, one for the add-column control. Runtime-computed
  // from the column count (the sanctioned inline-style case).
  const gridCols = useMemo(
    () =>
      [
        "2rem",
        ...displayHeaders.map(() => "minmax(6rem, 1fr)"),
        ...(editable && !synthetic ? ["2.5rem"] : []),
      ].join(" "),
    [displayHeaders, editable, synthetic],
  );
  // Only the visible window mounts: the body is virtualized, so a
  // 100k-row file renders like a 50-row one.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT_ESTIMATE,
    overscan: 12,
  });

  const saveIndicator: ReactNode =
    saveState === "pending" || saveState === "saving" ? (
      <span className="text-muted-foreground inline-flex items-center gap-1 text-[11px]">
        <Loader2 className="size-2.5 animate-spin" />
        {saveState === "pending" ? "Pending save…" : "Saving…"}
      </span>
    ) : saveState === "saved" ? (
      <span className="text-muted-foreground inline-flex items-center gap-1 text-[11px]">
        <Check className="size-2.5" /> Saved
      </span>
    ) : saveState === "error" ? (
      <span className="text-destructive inline-flex items-center gap-1 text-[11px]">
        <XCircle className="size-2.5" /> Save failed
      </span>
    ) : null;

  return (
    <div className="flex flex-col gap-1.5">
      {/* Group header: identity, live counts, save indicator, file actions. */}
      <div
        onClick={() => onToggle(file.filename)}
        className={cn(
          "bg-card flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-[13px]",
          expanded && "border-primary/30 bg-primary/5",
        )}
      >
        {expanded ? <ChevronDown className="text-muted-foreground size-3.5 shrink-0" /> : <ChevronRight className="text-muted-foreground size-3.5 shrink-0" />}
        <span className="min-w-0 flex-1 truncate">{file.filename}</span>
        <span className="text-muted-foreground shrink-0 text-[11px]">
          {fileProgress && <>Embedding {fileProgress.rowsDone}/{fileProgress.rowsTotal} · </>}
          {fmt(file.sizeBytes)}
          {fmtRowCounts(file, contents?.duplicateRecords ?? 0)}
          {" "}· added {file.addedDate}
        </span>
        {saveIndicator}
        <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
          <Button onClick={() => void exportAs()} variant="ghost" size="icon-xs" className="text-muted-foreground" title="Export — save this table as .csv or .xlsx">
            <Download className="size-3" />
          </Button>
          <Button onClick={() => void actions.removeFileFromSource(sourceId, file.filename)} variant="ghostDestructive" size="icon-xs" title="Remove">
            <X className="size-3" />
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="flex flex-col gap-2 pl-4">
          {isLegacyXls && (
            <div className="text-muted-foreground text-[12px]">
              Legacy .xls is read-only here — use Export as .xlsx, then re-upload to edit.
            </div>
          )}
          {contents && overCap && (
            <div className={cn("text-[12px]", problems ? "text-warning" : "text-muted-foreground")}>
              Showing the first {countFmt.format(Math.min(SAMPLE_ROWS, contents.rows.length))} of{" "}
              {countFmt.format(contents.totalRecords)} records.
              {contents.duplicateRecords > 0 && (
                <> Cannot sync because {countFmt.format(contents.duplicateRecords)} duplicate terms found.</>
              )}
              {contents.skippedRecords > 0 && (
                <> Cannot sync because {countFmt.format(contents.skippedRecords)} rows have no term value.</>
              )}
            </div>
          )}
          {contents && !overCap && problems && (
            <div className="text-warning text-[12px]">
              {contents.duplicateRecords > 0 && (
                <>Cannot sync because {countFmt.format(contents.duplicateRecords)} duplicate terms found. </>
              )}
              {contents.skippedRecords > 0 && (
                <>Cannot sync because {countFmt.format(contents.skippedRecords)} rows have no term value.</>
              )}
            </div>
          )}
          {contents && !hasTermColumn && (
            <div className="text-warning text-[12px]">
              {termName
                ? `"${termName}" — this source's Term column — is not among this file's columns. Assign the Term role to one of its columns to include it in sync and enrichment.`
                : "No column carries the Term role yet — pick it from a column's header menu; sync stays blocked until you do."}
            </div>
          )}

          {/* Enrichment guidance — always visible; persists on blur. */}
          <FieldTextarea
            label="Enrichment guidance"
            desc="Instructions the enrichment pass follows when filling this file's empty Enrichment cells. Non-empty cells are never touched."
            value={guidanceDraft}
            onChange={(e) => setGuidanceDraft(e.target.value)}
            onBlur={saveGuidance}
            rows={3}
            className="resize-y leading-relaxed"
          />
          {/* One reason chain decides the enrich button's disabled state and
              its hover text — the wrapper carries it, since a disabled
              button cannot. */}
          <div className="flex items-center justify-end gap-2">
            {enrich?.running ? (
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground inline-flex items-center gap-1 text-[12px]">
                  <Loader2 className="size-3 animate-spin" />
                  Enriching {enrich.done}/{enrich.total}…
                </span>
                <Button onClick={() => void cancelVocabEnrich(`${sourceId}:${file.filename}`)} variant="outline" size="sm">
                  Cancel
                </Button>
              </div>
            ) : (
              <DisabledReason reason={enrichBlockReason}>
                <Button onClick={() => void runEnrich()} size="sm" disabled={!!enrichBlockReason}>
                  <Sparkles className="size-3" />
                  <span>Run enrichment</span>
                </Button>
              </DisabledReason>
            )}
          </div>

          {/* The editable table — or, beyond the row cap, its read-only
              sample (problem rows first, composed by Rust). The body is a
              virtualized block/grid list, not a real <table>: only the
              visible window mounts, and block boxes keep transforms
              paintable in WebKitGTK (see the design-system decision log). */}
          {contents && (
            <div className="overflow-hidden rounded-md border">
              <div ref={scrollRef} className="max-h-96 overflow-y-auto">
                <div className="bg-muted sticky top-0 z-10 grid items-center" style={{ gridTemplateColumns: gridCols }}>
                  <div className="border-border/60 w-8 border-b px-1 py-1" />
                  {table.getHeaderGroups()[0]?.headers.map((h) => (
                    <div key={h.id} className="border-border/60 border-b px-1.5 py-1 font-medium">
                      {flexRender(h.column.columnDef.header, h.getContext())}
                    </div>
                  ))}
                  {editable && !synthetic && (
                    <div className="border-border/60 w-10 border-b px-1 py-1">
                      {addColumnOpen ? (
                        <DraftColumnHead
                          headers={contents.headers}
                          onCommit={commitColumnDraft}
                          onDiscard={() => setAddColumnOpen(false)}
                        />
                      ) : (
                        <div className="flex justify-center">
                          <Button
                            onClick={() => setAddColumnOpen(true)}
                            variant="ghost"
                            size="icon-xs"
                            className="text-muted-foreground"
                            title="Add column"
                          >
                            <Plus className="size-3" />
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div className="relative w-full" style={{ height: rowVirtualizer.getTotalSize() }}>
                  {tableRows.length === 0 && (
                    <div className="text-muted-foreground px-2.5 py-4 text-center text-[13px]">
                      No rows — add one below, then sync to embed it.
                    </div>
                  )}
                  {rowVirtualizer.getVirtualItems().map((vi) => {
                    const row = table.getRowModel().rows[vi.index];
                    if (!row) return null;
                    const flag = rowFlags[vi.index] ?? "";
                    return (
                      <div
                        key={row.id}
                        data-index={vi.index}
                        title={flag === "dup" ? DUP_TITLE : flag === "no-term" ? NO_TERM_TITLE : undefined}
                        className={cn(
                          "border-border/60 group absolute top-0 left-0 grid w-full items-center border-b",
                          // Problem tints say which rows block sync — they win over the stripe.
                          rowShade(row.index),
                          flag !== "" && "bg-warning/10 hover:bg-warning/15",
                        )}
                        style={{ gridTemplateColumns: gridCols, transform: `translateY(${vi.start}px)` }}
                      >
                        <div className="px-1 py-0.5 text-center">
                          {editable ? (
                            <Button
                              onClick={() => void handleDeleteRow(row.index)}
                              variant="ghostDestructive"
                              size="icon-xs"
                              title="Delete row"
                              className="mx-auto opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                            >
                              <X className="size-3" />
                            </Button>
                          ) : flag === "" ? null : (
                            <AlertTriangle className="text-warning mx-auto size-3" />
                          )}
                        </div>
                        {row.getVisibleCells().map((cell, j) => (
                          <div key={cell.id} className="px-1 py-0.5">
                            <input
                              value={row.original.cells[j] ?? ""}
                              readOnly={!editable}
                              onChange={(e) => updateCell(row.index, j, e.target.value)}
                              className="focus:bg-background h-6 w-full rounded border-0 bg-transparent px-1.5 py-0 outline-none focus:ring-1"
                            />
                          </div>
                        ))}
                        {draftColumn && <div className="px-1 py-0.5" />}
                      </div>
                    );
                  })}
                </div>
              </div>
              {editable && (
                <div className="border-border/60 border-t px-1 py-1">
                  <Button onClick={addRow} variant="outline" size="sm" className="text-muted-foreground w-full border-dashed">
                    <Plus className="size-3" />
                    <span>Add row</span>
                  </Button>
                </div>
              )}
            </div>
          )}
          {/* The file read owns this slot: its error, or its in-progress
              state while the table it feeds is still loading. */}
          {loadError && (
            <div className="text-destructive text-[12px]">Could not read the file: {loadError}</div>
          )}
          {!contents && !loadError && (
            <div className="text-muted-foreground inline-flex items-center justify-center gap-1.5 py-6 text-[12px]">
              <Loader2 className="size-3 animate-spin" />
              Loading rows…
            </div>
          )}
        </div>
      )}

      {/* The delete-confirm overlay this component's guards resolve through. */}
      {confirm.dialog}
    </div>
  );
}

/** Memoized: unrelated app renders (sync ticks, log events, settings writes)
 *  must not re-render a file group. `actions` is deliberately excluded from
 *  the comparison — its methods are stable useCallbacks, so ignoring its
 *  identity never risks a stale closure. */
export const VocabFileTable = memo(
  VocabFileTableBase,
  (prev, next) =>
    prev.sourceId === next.sourceId &&
    prev.source === next.source &&
    prev.file === next.file &&
    prev.expanded === next.expanded &&
    prev.onToggle === next.onToggle &&
    prev.chatProvider === next.chatProvider &&
    prev.fileProgress === next.fileProgress,
);

/** " · N rows", plus " · M duplicate rows" when the file editor's last read
 *  found repeats. Sync refuses problem rows, so every parsed row of a
 *  successful sync is in the index — one count is the whole truth. */
function fmtRowCounts(f: VocabSourceFile, duplicates: number): string {
  if (f.rowCountLast === undefined) return "";
  const rows = countFmt.format(f.rowCountLast);
  const dup = duplicates > 0 ? ` · ${countFmt.format(duplicates)} duplicate rows` : "";
  return ` · ${rows} rows${dup}`;
}
