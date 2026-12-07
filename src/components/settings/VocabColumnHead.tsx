// The vocab file table's header cells: a real column shows its name, role
// picker and a hover-revealed remove button; a column being added shows the
// inline name draft. Roles are source-level (the union config), keyed by
// column name — see RolePicker.

import { useState } from "react";
import { X } from "lucide-react";

import type { AppActions } from "../../app/actions";
import type { VocabColumnRole, VocabSource } from "../../app/types";
import { columnNameError } from "../../lib/vocabFileContents";
import { DisabledReason } from "@/components/common/DisabledReason";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

function RolePicker({ header, source, actions }: { header: string; source: VocabSource; actions: AppActions }) {
  const role: VocabColumnRole = source.fields.find((f) => f.name === header)?.role ?? "off";
  return (
    <div className="flex items-center gap-1">
      <span className="truncate text-[11px] font-semibold" title={`${header} — column names identify roles; rename via re-upload`}>
        {header}
      </span>
      <Select value={role} onValueChange={(v) => actions.setVocabColumnRole(source.id, header, v as VocabColumnRole)}>
        <SelectTrigger className="text-muted-foreground h-6 w-auto gap-0.5 px-1.5 text-[11px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="off" className="text-[12px]">Unused</SelectItem>
          <SelectItem value="term" className="text-[12px]">Term</SelectItem>
          <SelectItem value="label" className="text-[12px]">Label</SelectItem>
          <SelectItem value="enrich" className="text-[12px]">Enrich</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

/** One real column's header. `removeReason` non-null disables the ✕ and names
 *  the blocker on hover (the wrapper receives it — a disabled button cannot). */
export function ColumnHead({
  header,
  source,
  actions,
  removeReason,
  onRemove,
}: {
  header: string;
  source: VocabSource;
  actions: AppActions;
  removeReason: string | null;
  onRemove: () => void;
}) {
  return (
    <div className="group/head flex items-center gap-1">
      <RolePicker header={header} source={source} actions={actions} />
      <DisabledReason reason={removeReason}>
        <Button
          onClick={onRemove}
          variant="ghostDestructive"
          size="icon-xs"
          disabled={!!removeReason}
          title={removeReason ? undefined : "Remove column"}
          className={cn(
            removeReason ? "" : "opacity-0 transition-opacity group-hover/head:opacity-100 focus-visible:opacity-100",
          )}
        >
          <X className="size-3" />
        </Button>
      </DisabledReason>
    </div>
  );
}

/** The header cell of a column being added: an inline name draft. Enter
 *  commits (a naming problem keeps the draft open with the reason), Escape
 *  discards, blur commits when valid and discards otherwise. */
export function DraftColumnHead({
  headers,
  onCommit,
  onDiscard,
}: {
  headers: string[];
  onCommit: (name: string) => void;
  onDiscard: () => void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const validate = (value: string) => columnNameError(headers, value);
  const commit = () => {
    const problem = validate(name);
    if (problem) {
      setError(problem);
      return;
    }
    onCommit(name.trim());
  };
  return (
    <div className="flex min-w-24 flex-col gap-0.5">
      <Input
        value={name}
        onChange={(e) => { setName(e.target.value); setError(null); }}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") onDiscard();
        }}
        onBlur={() => (validate(name) ? onDiscard() : commit())}
        placeholder="New column name"
        aria-label="New column name"
        aria-invalid={error ? true : undefined}
        autoFocus
        className="h-6 px-1.5 text-[11px]"
      />
      {error && <div className="text-destructive text-[11px] leading-tight">{error}</div>}
    </div>
  );
}
