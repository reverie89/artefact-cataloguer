// One provider call's request/response card for the Pipeline tab — chat
// completions and embeddings alike. Pure presentation over `CallCardData` —
// sections mirror the wire: method/endpoint/status → headers → request
// params → turns → response. The model that answered is labeled on the
// response only ("via <model>"), so a router substitution reads as a
// difference between the params line and the response label.

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { KeyValueTable } from "@/components/common/KeyValueTable";
import { SectionLabel } from "@/components/common/SectionLabel";
import { cn, formatDuration } from "@/lib/utils";
import { parseRequestBody, isCallInFlight, type CallCardData } from "../../lib/pipelineFlow";

export function CallCard({ card, liveMs }: { card: CallCardData; liveMs?: number }) {
  const [headersOpen, setHeadersOpen] = useState(false);
  const inFlight = isCallInFlight(card);
  const bodyView = parseRequestBody(card.body);

  return (
    <div className="bg-background rounded-md border p-2.5 text-[11.5px] leading-relaxed">
      {/* Title row: only cards whose node header doesn't already carry their
          call number (the retrieval node's two embed cards). */}
      {card.title && (
        <div className="text-foreground mb-1 text-[11.5px] font-semibold">{card.title}</div>
      )}
      {/* Header: method badge · endpoint · status · duration (or live stopwatch) */}
      <div className="flex min-w-0 items-center gap-1.5">
        <Badge variant="secondary" className="shrink-0 text-[10px] font-semibold uppercase">
          {card.method ?? "POST"}
        </Badge>
        <span className="text-foreground min-w-0 truncate">{card.endpoint}</span>
        {inFlight ? (
          <span className="text-warning ml-auto shrink-0 tabular-nums">
            ⟳ {liveMs != null ? formatDuration(liveMs) : "…"}
          </span>
        ) : (
          <span className="text-muted-foreground ml-auto shrink-0 tabular-nums">
            {card.httpStatus != null ? `${card.httpStatus} · ` : ""}
            {card.elapsedMs != null ? formatDuration(card.elapsedMs) : "—"}
          </span>
        )}
      </div>

      {/* Headers: collapsed count by default, masked values as received */}
      {card.headers && card.headers.length > 0 && (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={() => setHeadersOpen((v) => !v)}
            className="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center gap-0.5"
          >
            {headersOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            {card.headers.length} headers
          </button>
          {headersOpen && (
            <div className="animate-in fade-in slide-in-from-top-1 mt-1 pl-4">
              <KeyValueTable
                density="compact"
                labelWidth="w-36"
                valueClassName="break-all"
                entries={card.headers.map(([k, v], i) => ({ key: `${i}:${k}`, label: k, value: v }))}
              />
            </div>
          )}
        </div>
      )}

      {bodyView ? (
        <>
          {/* Request params: the requested model + sampling config, one line */}
          {bodyView.params.length > 0 && (
            <div className="text-muted-foreground mt-1.5 truncate">
              {bodyView.params.map(([k, v]) => `${k} ${v}`).join(" · ")}
            </div>
          )}
          {/* Turns: exactly what was sent; the image chip rides its message */}
          {bodyView.turns.map((t, i) => (
            <div key={i} className="mt-1.5">
              <SectionLabel compact>
                Turn {i + 1} · {t.role}
              </SectionLabel>
              {t.text && <div className="text-foreground max-h-24 overflow-y-auto whitespace-pre-wrap break-words">{t.text}</div>}
              {t.image && (
                <span className="bg-secondary text-secondary-foreground mt-0.5 inline-block rounded px-1.5 py-0.5 text-[10px]">{t.image}</span>
              )}
            </div>
          ))}
        </>
      ) : (
        /* Unknown body shape (custom templates, multipart): raw dump. */
        card.body !== undefined && (
          <pre className="text-muted-foreground mt-1.5 max-h-32 overflow-y-auto whitespace-pre-wrap break-all">{safeJson(card.body)}</pre>
        )
      )}

      {/* Response: the answering model lives here, never on the header row */}
      {(card.output || card.error) && (
        <div className="mt-1.5">
          <div className={cn("font-semibold", card.fail ? "text-destructive" : "text-primary")}>
            {card.fail ? "Response · failed" : card.respondedModel ? `Response · via ${card.respondedModel}` : "Response"}
          </div>
          {card.error && <div className="text-destructive max-h-32 overflow-y-auto whitespace-pre-wrap break-words">{card.error}</div>}
          {card.output && (
            <div className="text-foreground max-h-40 overflow-y-auto whitespace-pre-wrap break-words">{card.output}</div>
          )}
        </div>
      )}
    </div>
  );
}

function safeJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
