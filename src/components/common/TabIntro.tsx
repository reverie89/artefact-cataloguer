import type { ReactNode } from "react";

/** The intro paragraph at the top of every settings tab — one home for the
 *  tab scaffold's heading style. */
export function TabIntro({ children }: { children: ReactNode }) {
  return <div className="text-muted-foreground px-0.5 pb-1.5 text-sm leading-relaxed">{children}</div>;
}
