import { Loader2, Check, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SaveState } from "./SaveActions.types";

/** Normalized status kind shared by every status indicator. Domains map their
 *  own state into this (e.g. save's "saving" and connection's "testing" both
 *  collapse to "busy"); the message wording stays domain-specific. */
export type StatusKind = "busy" | "ok" | "err" | null;

/**
 * Presentational status indicator: an inline label whose icon and color resolve
 * from a normalized state. Owns the one shared piece that SaveStatus and
 * ConnectionStatus map into (the icon dispatch + status→color mapping). Each
 * domain keeps its own state enum and message text.
 */
export function StatusIndicator({ state, message, className, title }: { state: StatusKind; message: string; className?: string; title?: string }) {
  return (
    <div
      title={title}
      className={cn(
        "inline-flex h-9 items-center gap-2 text-sm",
        state === "ok" && "text-success",
        state === "err" && "text-destructive",
        state === "busy" && "text-warning",
        !state && "text-muted-foreground invisible",
        className
      )}
      aria-hidden={!state}
    >
      {state === "busy" && <Loader2 className="size-3 animate-spin" />}
      {state === "ok" && <Check className="size-3" />}
      {state === "err" && <X className="size-3" />}
      <span>{message}</span>
    </div>
  );
}

export function SaveStatus({ status, className, errorMessage }: { status: SaveState; className?: string; errorMessage?: string }) {
  const message = status === "saving" ? "Saving..." : status === "ok" ? "Saved" : status === "err" ? (errorMessage || "Not saved") : "No status";
  return <StatusIndicator state={status === "saving" ? "busy" : status} message={message} className={className} />;
}
