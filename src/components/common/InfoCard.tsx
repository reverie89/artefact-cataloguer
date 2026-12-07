import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/** The app's prose/info card: the stock Card at the density the app actually
 *  uses — `gap-2 py-3.5 px-4`, the values every call site was overriding the
 *  shadcn defaults to reach. For surface cards holding prose, fields or
 *  grids; not the card-list shells (SortableList keeps its own `p-0` shell). */
export function InfoCard({ className, children }: { className?: string; children: ReactNode }) {
  return <Card className={cn("gap-2 py-3.5 px-4", className)}>{children}</Card>;
}
