import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The one empty-state treatment (the empty-states decision): plain muted
 *  centered text that says what is missing. */
export function EmptyState({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("text-muted-foreground p-5 text-center text-[15px]", className)}>{children}</div>;
}
