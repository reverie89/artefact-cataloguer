import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The dashed "Add …" row that follows every card list (full-width, default
 *  size) or sits inline in an editor (`fit`: small, content-width). */
export function AddButton({ label, onClick, fit = false }: { label: string; onClick: () => void; fit?: boolean }) {
  return (
    <Button onClick={onClick} variant="outline" size={fit ? "sm" : "default"} className={cn("text-muted-foreground border-dashed", fit ? "w-fit" : "w-full")}>
      <Plus className="size-3" />
      <span>{label}</span>
    </Button>
  );
}
