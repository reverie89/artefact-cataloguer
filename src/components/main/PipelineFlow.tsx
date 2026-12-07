// The Logs drawer's Pipeline tab: an animated vertical flow chart for one
// record — the viewed record auto-follows the live job (shimmer on the
// in-flight node, a live stopwatch per in-flight call) and a pagination row
// browses any record's frozen history. Node states and call cards derive
// purely in lib/pipelineFlow; this file owns only presentation + view state.

import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleSlash,
  Loader2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KeyValueTable } from "@/components/common/KeyValueTable";
import { cn, formatDuration } from "@/lib/utils";
import { localWallClockMs, type LogEvent } from "../../lib/logs";
import {
  deriveFlowChart,
  isCallInFlight,
  liveElapsed,
  pickRecordUid,
  type CallCardData,
  type FlowNode,
  type FlowNodeState,
} from "../../lib/pipelineFlow";
import type { ArtefactRow, Settings } from "../../app/types";
import { CallCard } from "./CallCard";

interface Props {
  rows: ArtefactRow[];
  catalogueProgress: Record<string, { step: number; total: number; stage: string; stages: string[] }>;
  events: LogEvent[];
  settings: Settings;
  queueRunning: boolean;
}

const STATE_ICON: Record<FlowNodeState, typeof Check> = {
  done: Check,
  active: Loader2,
  fail: X,
  idle: Circle,
  skipped: CircleSlash,
  cancelled: Circle,
};

const STATE_ICON_CLASS: Record<FlowNodeState, string> = {
  done: "text-success",
  active: "text-warning animate-spin",
  fail: "text-destructive",
  idle: "text-muted-foreground/40",
  skipped: "text-muted-foreground/50",
  cancelled: "text-muted-foreground/60",
};

/** Whether a node's detail shows: the user's explicit choice once they have
 *  toggled the node (`touched`), otherwise the auto rule — open while the
 *  node is in progress, closed once it leaves that state. */
export function isEffectivelyOpen(node: FlowNode, expanded: Record<string, boolean>, touched: Record<string, boolean>): boolean {
  return touched[node.id] ? !!expanded[node.id] : node.state === "active";
}

export function PipelineFlow({ rows, catalogueProgress, events, settings, queueRunning }: Props) {
  // View state: `viewedUid` pins the browsed record; unset = follow the live
  // one. There is no re-attach control — navigating back to the processing
  // record shows it live. `expanded`/`touched` back the auto-expand rule in
  // `isEffectivelyOpen`.
  const [viewedUid, setViewedUid] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [jump, setJump] = useState("");
  const [now, setNow] = useState(localWallClockMs);

  const liveUid = useMemo(() => pickRecordUid(rows, catalogueProgress, events), [rows, catalogueProgress, events]);
  // Nothing has run yet (no events): show the newest record rather than an
  // empty chart.
  const fallbackUid = rows.length > 0 ? rows[rows.length - 1].uid : undefined;
  const uid = viewedUid ?? liveUid ?? fallbackUid;
  const chart = useMemo(
    () => deriveFlowChart({ rows, catalogueProgress, events, settings, queueRunning, uid }),
    [rows, catalogueProgress, events, settings, queueRunning, uid]
  );

  const hasActive = chart.nodes.some((n) => n.state === "active");
  useEffect(() => {
    if (!hasActive) return;
    setNow(localWallClockMs());
    const t = setInterval(() => setNow(localWallClockMs()), 1000);
    return () => clearInterval(t);
  }, [hasActive]);

  const failedRecords = rows.map((r, i) => ({ n: i + 1, failed: r.status === "error" })).filter((x) => x.failed);

  const goTo = (k: number) => {
    const target = rows[k - 1];
    if (!target) return;
    setViewedUid(target.uid);
  };
  const applyJump = () => {
    const k = Math.min(Math.max(parseInt(jump, 10) || 0, 1), rows.length);
    if (k) goTo(k);
    setJump("");
  };

  const stamp = `${chart.recordIndex}/${chart.recordCount} · ${chart.rowLabel ?? ""} · ${chart.sourceName ?? ""}`;

  if (rows.length === 0 && events.length === 0) {
    return (
      <div className="text-muted-foreground px-5 py-10 text-center text-[13px] leading-relaxed">
        No pipeline activity yet.
        <br />
        Upload a spreadsheet and run a catalogue to see the flow here.
      </div>
    );
  }

  return (
    <div className="px-4 py-3">
      {/* Pagination row */}
      <div className="mb-3 flex items-center gap-1.5 text-[12px]">
        <Button variant="outline" size="icon-sm" disabled={chart.recordIndex <= 1} onClick={() => goTo(chart.recordIndex - 1)} title="Previous record">
          <ChevronLeft className="size-3.5" />
        </Button>
        <span className="tabular-nums" title={failedRecords.length ? `Failed: ${failedRecords.map((f) => `#${f.n}`).join(", ")}` : undefined}>
          {chart.recordIndex}
          {chart.failed ? "*" : ""} / {chart.recordCount}
        </span>
        <Button variant="outline" size="icon-sm" disabled={chart.recordIndex >= chart.recordCount} onClick={() => goTo(chart.recordIndex + 1)} title="Next record">
          <ChevronRight className="size-3.5" />
        </Button>
        <Input
          value={jump}
          onChange={(e) => setJump(e.target.value.replace(/\D/g, ""))}
          onKeyDown={(e) => e.key === "Enter" && applyJump()}
          onBlur={applyJump}
          placeholder="#"
          className="h-7 w-14 text-[12px]"
          title="Jump to record number"
        />
        {failedRecords.length > 0 && (
          <span className="text-muted-foreground inline-flex items-center gap-1">
            Failed:
            {failedRecords.map((f) => (
              <button
                key={f.n}
                type="button"
                onClick={() => goTo(f.n)}
                title={`Show record #${f.n}`}
                className={cn("text-destructive cursor-pointer hover:underline", chart.recordIndex === f.n && "font-semibold")}
              >
                #{f.n}
              </button>
            ))}
          </span>
        )}
        <div className="flex-1" />
      </div>

      {/* Node list; gap doubles as the connectors' reach so the rail is continuous */}
      <div className="flex flex-col gap-2.5">
        {chart.nodes.map((node, i) => (
          <FlowNodeRow
            key={node.id}
            node={node}
            stampText={node.stamp ? stamp : undefined}
            now={now}
            hasConnector={i > 0}
            open={isEffectivelyOpen(node, expanded, touched)}
            onToggle={() => {
              setTouched((m) => ({ ...m, [node.id]: true }));
              setExpanded((m) => ({ ...m, [node.id]: !isEffectivelyOpen(node, expanded, touched) }));
            }}
            drained={node.id === "complete" && node.state === "done" && !rows.some((r) => r.status === "ready" || r.status === "queued")}
          />
        ))}
      </div>

      <div className="text-muted-foreground mt-3 text-[11px]">Open a call for the full request/response</div>
    </div>
  );
}

function FlowNodeRow({
  node,
  stampText,
  now,
  hasConnector,
  open,
  onToggle,
  drained,
}: {
  node: FlowNode;
  stampText?: string;
  now: number;
  hasConnector: boolean;
  open: boolean;
  onToggle: () => void;
  drained: boolean;
}) {
  const Icon = STATE_ICON[node.state];
  const hasDetail = Boolean(
    node.callCards?.length || node.fieldDispositions?.length || node.receipt || node.warnings?.length || node.fileBreakdown?.length || node.retrievalSteps?.length
  );
  const liveCard = node.callCards?.find((c) => isCallInFlight(c) && c.busyTs);
  const liveMs = liveCard?.busyTs ? liveElapsed(now, liveCard.busyTs) : undefined;
  const doneCard = node.callCards?.find((c) => !isCallInFlight(c));

  return (
    <div className="relative pl-7">
      {/* Incoming connector; tinted + shimmering while this node runs. It
          reaches up across the list gap so the rail stays continuous. */}
      {hasConnector && (
        <div className={cn("absolute -top-2.5 bottom-1/2 left-[11px] w-px", node.state === "active" ? "bg-primary/40" : "bg-border")} />
      )}
      {/* State icon on the rail */}
      <div className="absolute top-1/2 left-1 -translate-y-1/2">
        <Icon className={cn("size-5", STATE_ICON_CLASS[node.state])} />
      </div>

      <div
        className={cn(
          "relative overflow-hidden rounded-md",
          node.state === "active" && "bg-primary/5",
          hasDetail && "hover:bg-muted/40 cursor-pointer",
          drained && "ring-1 ring-success/40 border border-success/40 animate-in fade-in"
        )}
        onClick={hasDetail ? onToggle : undefined}
      >
        {/* Shimmer sweep over the in-flight node (the sanctioned keyframe) */}
        {node.state === "active" && (
          <div className="animate-shimmer pointer-events-none absolute inset-0 bg-gradient-to-r from-transparent via-primary/15 to-transparent bg-[length:200%_100%]" />
        )}
        <div className="relative px-2 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {/* The full title rides as a tooltip: duration/stamp squeeze the
                running node's title into ellipsis, and hover reveals it. */}
            <span className="text-foreground min-w-0 truncate text-[12.5px] font-medium" title={node.title}>
              {node.title}
            </span>
            <span className="ml-auto shrink-0 text-[11px] tabular-nums">
              {/* When the node is open the cards carry their own timings —
                  the header would only duplicate them (and a node-level
                  stopwatch can't tell the retrieval node's two calls apart). */}
              {!open && liveCard && liveMs != null ? (
                <span className="text-warning">⟳ {formatDuration(liveMs)}</span>
              ) : !open && doneCard?.elapsedMs != null ? (
                <span className={node.state === "fail" ? "text-destructive" : "text-muted-foreground"}>{formatDuration(doneCard.elapsedMs)}</span>
              ) : null}
              {stampText && <span className="text-muted-foreground ml-1.5">{stampText}</span>}
            </span>
            {hasDetail &&
              (open ? (
                <ChevronDown className="text-muted-foreground size-3.5 shrink-0" />
              ) : (
                <ChevronRight className="text-muted-foreground size-3.5 shrink-0" />
              ))}
          </div>

          {/* Plain-language purpose of the node, as a visible subtitle. */}
          <div className="text-muted-foreground truncate text-[11px]">{node.tooltip}</div>
          {node.contextLine && <div className="text-muted-foreground truncate text-[11px]">{node.contextLine}</div>}
          {node.subLine && <div className="text-muted-foreground truncate text-[11px]">{node.subLine}</div>}

          {/* Detail lives inside the clickable row but stops propagation, so
              interacting with a call card doesn't collapse the node. */}
          {open && hasDetail && (
            <div className="animate-in fade-in slide-in-from-top-1 mt-1.5 space-y-1.5" onClick={(e) => e.stopPropagation()}>
              {node.callCards?.map((card: CallCardData) => (
                <CallCard key={card.jobId} card={card} liveMs={liveMs} />
              ))}
              {node.fieldDispositions && (
                <div className="bg-background rounded-md border p-2.5">
                  <KeyValueTable
                    density="compact"
                    labelClassName="text-foreground"
                    valueWidth="w-24"
                    valueClassName="text-right"
                    entries={node.fieldDispositions.map((d) => ({
                      key: d.name,
                      label: d.name,
                      value: d.kind === "vocab" ? (
                        <span className="bg-secondary text-secondary-foreground rounded px-1.5 py-0.5 text-[10px]">forwarded</span>
                      ) : (
                        <span className="text-muted-foreground border-border rounded border px-1.5 py-0.5 text-[10px]">held</span>
                      ),
                    }))}
                  />
                  <div className="text-muted-foreground mt-1 text-[10.5px]">values appear on completion, at the last node</div>
                </div>
              )}
              {node.warnings && node.warnings.length > 0 && (
                <div className="bg-background rounded-md border p-2.5">
                  <div className="text-warning mb-1 font-semibold">Gating notes</div>
                  {node.warnings.map((w, i) => (
                    <div key={i} className="text-foreground whitespace-pre-wrap break-words text-[11.5px]">
                      {w}
                    </div>
                  ))}
                </div>
              )}
              {node.fileBreakdown && (
                <div className="bg-background rounded-md border p-2.5">
                  <KeyValueTable
                    density="compact"
                    labelClassName="text-foreground"
                    valueWidth="w-44"
                    valueClassName="text-muted-foreground text-right tabular-nums"
                    entries={node.fileBreakdown.map((f) => ({
                      key: f.file,
                      label: f.file,
                      value: <>{f.records} records{f.discarded > 0 ? ` · ${f.discarded} discarded` : ""}</>,
                    }))}
                  />
                </div>
              )}
              {node.retrievalSteps && (
                <div className="bg-background rounded-md border p-2.5">
                  <div className="text-muted-foreground mb-1 font-semibold">Stage sub-steps</div>
                  {node.retrievalSteps.map((s, i) => (
                    <div key={i} className="text-foreground py-0.5 text-[11.5px]">
                      {s}
                    </div>
                  ))}
                  {node.matchedFields && (
                    <div className="mt-1.5 border-t pt-1.5">
                      <KeyValueTable
                        density="compact"
                        entries={node.matchedFields.map((f) => ({ key: f.name, label: f.name, value: f.value }))}
                      />
                    </div>
                  )}
                </div>
              )}
              {node.receipt && (
                <div className="bg-background rounded-md border p-2.5">
                  <div className="text-primary mb-1 font-semibold">Populated fields</div>
                  <KeyValueTable
                    density="compact"
                    entries={Object.entries(node.receipt).map(([k, v]) => ({ key: k, label: k, value: v }))}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
