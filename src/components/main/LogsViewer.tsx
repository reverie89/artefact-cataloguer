// Right-side slide-out drawer with two tabs. **Pipeline** — an animated
// vertical flow chart for the viewed record (lib/pipelineFlow derives the
// nodes; PipelineFlow renders them). **Events** — the original streaming
// transcript as one table (LogsEventsTable). Built on the shadcn Sheet
// (Radix), so Esc + backdrop dismiss, focus trapping, and scroll locking are
// handled by the primitive.

import { useLayoutEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { clearLogs, useLogEvents, type LogStatus } from "../../lib/logs";
import type { ArtefactRow, Settings } from "../../app/types";
import { LogsEventsTable, STATUS_DOT_CLASS, STATUS_LABEL } from "./LogsEventsTable";
import { PipelineFlow } from "./PipelineFlow";

interface Props {
  open: boolean;
  onClose: () => void;
  rows: ArtefactRow[];
  catalogueProgress: Record<string, { step: number; total: number; stage: string; stages: string[] }>;
  settings: Settings;
  queueRunning: boolean;
}

export function LogsViewer({ open, onClose, rows, catalogueProgress, settings, queueRunning }: Props) {
  const events = useLogEvents();
  const [tab, setTab] = useState<"pipeline" | "events">("pipeline");
  const [autoScroll, setAutoScroll] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);

  // Keep the latest row in view when pinned to the bottom. The null-guard
  // covers the Events pane being unmounted while the Pipeline tab is up.
  useLayoutEffect(() => {
    if (!open || tab !== "events" || !autoScroll || !atBottomRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [events, open, autoScroll, tab]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    atBottomRef.current = bottom;
    if (bottom !== autoScroll) setAutoScroll(bottom);
  };

  const errorCount = events.filter((e) => e.status === "fail").length;

  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full gap-0 p-0 sm:max-w-[460px]">
        {/* Header: stream-wide counters; per-tab controls live in the tabs */}
        <SheetHeader className="bg-card border-b flex-row items-center gap-2.5 px-4 py-3">
          <SheetTitle className="text-[15px] font-semibold">Logs Viewer</SheetTitle>
          <Badge variant="secondary" className="text-[11px]">
            {events.length} {events.length === 1 ? "event" : "events"}
          </Badge>
          {errorCount > 0 && (
            <Badge variant="destructive" className="text-[11px]">
              {errorCount} {errorCount === 1 ? "error" : "errors"}
            </Badge>
          )}
        </SheetHeader>

        <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)} className="min-h-0 flex-1 gap-0">
          <div className="border-b px-4 py-2">
            <TabsList>
              <TabsTrigger value="pipeline">Pipeline</TabsTrigger>
              <TabsTrigger value="events">Events</TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="pipeline" className="min-h-0 flex-1 overflow-y-auto">
            <PipelineFlow rows={rows} catalogueProgress={catalogueProgress} events={events} settings={settings} queueRunning={queueRunning} />
          </TabsContent>

          <TabsContent value="events" className="flex min-h-0 flex-1 flex-col">
            {/* Events-only controls: autoscroll + clear */}
            <div className="border-border/60 flex items-center gap-2 border-b px-4 py-1.5">
              <div className="flex-1" />
              <label className="text-muted-foreground flex cursor-pointer select-none items-center gap-1.5 text-xs">
                <Checkbox checked={autoScroll} onCheckedChange={(v) => setAutoScroll(v === true)} />
                Autoscroll
              </label>
              <Button
                variant="ghost"
                size="icon"
                onClick={clearLogs}
                disabled={events.length === 0}
                title="Clear logs"
                className="size-7"
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
            <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
              {events.length === 0 ? (
                <div className="text-muted-foreground px-5 py-10 text-center text-[13px] leading-relaxed">
                  No activity yet.
                  <br />
                  Upload a file and run a catalogue to stream live progress here.
                </div>
              ) : (
                <LogsEventsTable events={events} />
              )}
            </div>

            {/* Footer: legend */}
            <div className="text-muted-foreground border-border flex items-center gap-3.5 border-t p-2 px-4 text-[11px]">
              {(["ok", "busy", "fail"] as LogStatus[]).map((s) => (
                <span key={s} className="inline-flex items-center gap-1.5">
                  <span className={cn("size-2 rounded-full", STATUS_DOT_CLASS[s])} />
                  {STATUS_LABEL[s]}
                </span>
              ))}
              <div className="flex-1" />
              <span>Click a row for request/response detail</span>
            </div>
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}
