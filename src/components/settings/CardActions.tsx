import { Loader2, Save, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SaveState } from "./SaveActions.types";
import { SaveStatus } from "./SaveActions";

interface CardActionsProps {
  /** Whether this card has unsaved edits. Gates the Save/Discard buttons'
   *  enabled state — they stay visible so the row's geometry never shifts. */
  dirty: boolean;
  onDiscard: () => void;
  onSave: () => void;
  /** Persist status shown at the far left of the action row. */
  status: SaveState;
  /** Per-card delete. When provided, a destructive "Delete" button renders in
   *  the action row (left of Discard). Omit on cards with no delete affordance
   *  (e.g. the System Instructions / Output Contract prose cards). The
   *  underlying delete action runs its own confirm dialog. */
  onDelete?: () => void;
  /** Delete button label. */
  deleteLabel?: string;
  /** Specific reason shown in place of the generic "Not saved" when the card's
   *  Save failed (e.g. "Needs a name"). Omit to keep the default wording. */
  errorMessage?: string;
}

/**
 * Per-card action row for the deferred-save settings cards: a right-flush
 * cluster of `[status][Delete][Discard][Save]`. Lives inside each card's body
 * (a provider card, an expanded field/column row, a vocab inline editor, or a
 * prose card) so Save/Discard/Delete operate on that single card.
 *
 * Save/Discard disable (rather than disappear) on a clean card: the action
 * row's geometry never shifts, and a saved card has no invisible reserved
 * gap where clicks land on nothing.
 */
export function CardActions({ dirty, onDiscard, onSave, status, onDelete, deleteLabel = "Delete", errorMessage }: CardActionsProps) {
  const saving = status === "saving";
  return (
    <div className="flex items-center gap-2">
      <SaveStatus status={status} className="ml-auto" errorMessage={errorMessage} />
      {onDelete && (
        <Button onClick={onDelete} disabled={saving} variant="destructive" size="sm">
          <Trash2 className="size-3" />
          <span>{deleteLabel}</span>
        </Button>
      )}
      <Button
        onClick={onDiscard}
        disabled={!dirty || saving}
        variant="ghost"
        size="sm"
      >
        Discard
      </Button>
      <Button
        onClick={onSave}
        disabled={!dirty || saving}
        className="min-w-28"
        size="sm"
      >
        {saving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
        <span>{saving ? "Saving..." : "Save"}</span>
      </Button>
    </div>
  );
}
