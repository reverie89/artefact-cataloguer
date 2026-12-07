// Wraps a disabled control so its "why" stays hoverable. The shadcn Button
// turns pointer events off while disabled, so a `title` on the button itself
// can never show; hover falls through to this wrapper, which carries the
// reason instead.

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export function DisabledReason({
  reason,
  children,
  className,
}: {
  reason?: string | null;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span title={reason ?? undefined} className={cn("inline-flex", className)}>
      {children}
    </span>
  );
}
