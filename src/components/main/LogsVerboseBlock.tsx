// Expanded request/response envelope for one Logs Viewer row. Pure
// presentation over the captured `LogVerbose` payload — no state.

import { KeyValueTable, type KeyValueEntry } from "@/components/common/KeyValueTable";
import { cn, formatDuration } from "@/lib/utils";
import type { LogVerbose } from "../../lib/logs";

/** Pretty-print JSON-ish values without throwing. */
function safeStringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** One section's lines as a key→value table; values keep their line breaks. */
function DetailTable({ entries }: { entries: KeyValueEntry[] }) {
  return (
    <KeyValueTable density="compact" labelWidth="w-24" valueClassName="whitespace-pre-wrap" entries={entries} />
  );
}

/** Expanded HTTP/row envelope rendered beneath a clicked table row. */
export function LogsVerboseBlock({
  verbose,
  elapsedMs,
  label,
  detail,
}: {
  verbose: LogVerbose;
  elapsedMs?: number;
  label?: string;
  detail?: string;
}) {
  const hasStage = Boolean(label || detail);
  const hasRequest = Boolean(verbose.method || verbose.url || verbose.headers || verbose.body);
  const hasResponse = Boolean(
    verbose.status !== undefined || verbose.error || verbose.jobId || elapsedMs !== undefined
  );
  const hasDescription = Boolean(verbose.description);
  const hasRecord = Boolean(verbose.record && Object.keys(verbose.record).length);
  const hasMissing = Boolean(verbose.missingColumns && verbose.missingColumns.length);
  const hasDiscarded = Boolean(verbose.discardedColumns && Object.keys(verbose.discardedColumns).length);
  const entries = (record: Record<string, string>): KeyValueEntry[] =>
    Object.entries(record).map(([k, v]) => ({ key: k, label: k, value: v }));

  return (
    <div className="bg-background rounded-md border p-2.5 text-[11.5px] leading-relaxed">
      {hasStage && (
        <div className={cn((hasRequest || hasResponse || hasDescription || hasRecord || hasMissing || hasDiscarded) && "mb-2")}>
          <DetailTable
            entries={[
              ...(label ? [{ key: "stage", label: "stage", value: label }] : []),
              ...(detail ? [{ key: "detail", label: "detail", value: detail }] : []),
            ]}
          />
        </div>
      )}
      {hasRequest && (
        <div className={cn((hasResponse || hasDescription || hasRecord || hasMissing || hasDiscarded) && "mb-2")}>
          <div className="text-primary mb-1 font-semibold">Request</div>
          <DetailTable
            entries={[
              ...(verbose.method && verbose.url ? [{ key: "url", label: verbose.method, value: verbose.url }] : []),
              ...(verbose.headers ? [{ key: "headers", label: "headers", value: verbose.headers.map(([k, v]) => `${k}: ${v}`).join("\n") }] : []),
              ...(verbose.body !== undefined ? [{ key: "body", label: "body", value: safeStringify(verbose.body) }] : []),
            ]}
          />
        </div>
      )}
      {hasResponse && (
        <div className={cn((hasDescription || hasRecord || hasMissing || hasDiscarded) && "mb-2")}>
          <div className="text-primary mb-1 font-semibold">Response</div>
          <DetailTable
            entries={[
              ...(verbose.status !== undefined ? [{ key: "status", label: "status", value: verbose.status }] : []),
              ...(elapsedMs !== undefined ? [{ key: "elapsed", label: "elapsed", value: formatDuration(elapsedMs) }] : []),
              ...(verbose.jobId ? [{ key: "job_id", label: "job_id", value: verbose.jobId }] : []),
              ...(verbose.error ? [{ key: "error", label: "error", value: verbose.error }] : []),
            ]}
          />
        </div>
      )}
      {hasDescription && (
        <div className={cn((hasRecord || hasMissing || hasDiscarded) && "mb-2")}>
          <div className="text-primary mb-1 font-semibold">Model output</div>
          <DetailTable entries={[{ key: "text", label: "text", value: verbose.description }]} />
        </div>
      )}
      {hasRecord && (
        <div className={cn((hasMissing || hasDiscarded) && "mb-2")}>
          <div className="text-primary mb-1 font-semibold">Source fields</div>
          <DetailTable entries={entries(verbose.record!)} />
        </div>
      )}
      {hasMissing && (
        <div className={cn(hasDiscarded && "mb-2")}>
          <div className="text-destructive mb-1 font-semibold">Missing columns</div>
          <DetailTable entries={[{ key: "missing", label: "missing", value: verbose.missingColumns!.join(", ") }]} />
        </div>
      )}
      {hasDiscarded && (
        <div>
          <div className="text-warning mb-1 font-semibold">Discarded fields</div>
          <DetailTable entries={entries(verbose.discardedColumns!)} />
        </div>
      )}
    </div>
  );
}
