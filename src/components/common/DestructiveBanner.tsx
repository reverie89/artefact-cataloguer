import { AlertCircle, X } from "lucide-react";
import type { ReactNode } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The blocking, dismissible destructive notice: ui/alert's destructive
 *  variant (tinted red) with an icon and a dismiss button. One treatment for
 *  import failures and the queue/export warnings; `children` carries its own
 *  text structure and inherits the variant's destructive tint. */
export function DestructiveBanner({ children, onDismiss, dismissLabel, className }: {
  children: ReactNode;
  onDismiss: () => void;
  /** Accessible name for the dismiss button (e.g. "Dismiss <file name>"). */
  dismissLabel: string;
  className?: string;
}) {
  return (
    <Alert
      variant="destructive"
      className={cn(
        "bg-destructive/10 border-destructive/20 items-start rounded-md py-2.5 [&>svg]:mt-0.5 [&>svg]:size-3 [&>svg]:translate-y-0",
        className,
      )}
    >
      <AlertCircle />
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <div className="min-w-0 flex-1">{children}</div>
        {/* Dismiss must not reach the surface behind the banner (the dropzone
            opens the file picker) — the stopPropagation belongs here. */}
        <Button
          variant="ghostDestructive"
          size="icon"
          onClick={(e) => { e.stopPropagation(); onDismiss(); }}
          aria-label={dismissLabel}
          className="-mt-1 -mr-1 size-6"
        >
          <X className="size-3" />
        </Button>
      </div>
    </Alert>
  );
}
