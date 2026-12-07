import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The section-heading look shared by every heading that is neither a form
 *  field's label (`Field`'s) nor table chrome (`TableHead`'s): small muted
 *  caps, one home so size/tracking/weight can't drift per file. `compact` is
 *  the dense variant the results/logs surfaces use inside their cards. */
export function SectionLabel({ children, className, compact = false }: { children: ReactNode; className?: string; compact?: boolean }) {
  return (
    <div className={cn("text-muted-foreground uppercase", compact ? "text-[11px] font-semibold tracking-[0.12em]" : "text-xs tracking-[0.08em]", className)}>
      {children}
    </div>
  );
}
