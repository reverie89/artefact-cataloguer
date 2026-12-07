import type { ChangeEvent, ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** Shared segmented control — the canonical "mutually-exclusive buttons" toggle
 *  for a small fixed set of options (Open-ended/Controlled, Yes/No). A single
 *  visual vocabulary for every binary/ternary field toggle, no per-tab cruft. */
interface SegmentedProps {
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  /** Renders non-interactive (locked-value cards, e.g. the image column's
   *  pinned Include for AI); pair with a `title` on the wrapper for the why. */
  disabled?: boolean;
}

export function Segmented({ options, value, onChange, disabled = false }: SegmentedProps) {
  return (
    <div className={cn("bg-muted inline-flex w-fit rounded-md border p-0.5", disabled && "opacity-60")}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-sm px-2.5 py-1 text-sm transition-colors",
            o.value === value
              ? "bg-primary text-primary-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
            disabled && "cursor-not-allowed hover:text-muted-foreground"
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Generic labeled field wrapper. The single home for the
 *  `<div><label/><control/><hint/></div>` pattern that every form field shares,
 *  so the label/spacing/hint placement is identical wherever a field is reused.
 *  `action` renders a top-right affordance beside the label (e.g. the Preview /
 *  Override buttons on the prose cards) — keeping the field's own header markup
 *  here rather than hand-rolling it per card. `labelSuffix` renders immediately
 *  after the label text itself (e.g. an "Optional" chip) — unlike `action`, it
 *  stays visually attached to the label instead of floating to the far right.
 *  The control pins to the field box's bottom, so side-by-side fields keep
 *  their controls aligned regardless of how many lines their `desc` wraps to. */
interface FieldProps {
  label: string;
  labelSuffix?: ReactNode;
  hint?: ReactNode;
  desc?: ReactNode;
  action?: ReactNode;
  className?: string;
  children?: ReactNode;
}

export function Field({ label, labelSuffix, hint, desc, action, className, children }: FieldProps) {
  const labelRow = (
    <div className="flex items-center gap-1.5">
      <Label className="text-muted-foreground text-xs uppercase tracking-[0.08em]">{label}</Label>
      {labelSuffix}
    </div>
  );
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      {action ? (
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-col gap-1">
            {labelRow}
            {desc && <div className="text-muted-foreground text-xs leading-snug">{desc}</div>}
          </div>
          {action}
        </div>
      ) : (
        <>
          {labelRow}
          {desc && <div className="text-muted-foreground text-xs leading-snug">{desc}</div>}
        </>
      )}
      <div className="mt-auto flex flex-col gap-1">{children}</div>
      {hint && <div className="text-muted-foreground mt-1 text-xs">{hint}</div>}
    </div>
  );
}

/** Labeled text `<input>` wrapper. */
interface FieldInputProps {
  label: string;
  value: string;
  onChange: (e: ChangeEvent<HTMLInputElement>) => void;
  placeholder?: string;
  type?: string;
  disabled?: boolean;
  hint?: ReactNode;
  desc?: ReactNode;
  /** Chip/tag rendered immediately next to the label (e.g. "Optional"). */
  labelSuffix?: ReactNode;
  /** Top-right affordance beside the label row (e.g. a button). */
  action?: ReactNode;
  className?: string;
}

export function FieldInput({ label, value, onChange, placeholder, type, disabled, hint, desc, labelSuffix, action, className }: FieldInputProps) {
  return (
    <Field label={label} labelSuffix={labelSuffix} hint={hint} desc={desc} action={action}>
      <Input
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        type={type}
        disabled={disabled}
        className={className}
      />
    </Field>
  );
}

/** Labeled `<textarea>` wrapper. */
interface FieldTextareaProps {
  label: string;
  value: string;
  onChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  /** Blur-save style persistence (e.g. persist the trimmed value on blur). */
  onBlur?: () => void;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  readOnly?: boolean;
  hint?: ReactNode;
  desc?: ReactNode;
  labelSuffix?: ReactNode;
  /** Top-right affordance beside the label row (e.g. a template picker). */
  action?: ReactNode;
  className?: string;
}

export function FieldTextarea({ label, value, onChange, onBlur, placeholder, rows, disabled, readOnly, hint, desc, labelSuffix, action, className }: FieldTextareaProps) {
  return (
    <Field label={label} labelSuffix={labelSuffix} hint={hint} desc={desc} action={action}>
      <Textarea
        value={value}
        onChange={onChange}
        onBlur={onBlur}
        placeholder={placeholder}
        rows={rows}
        disabled={disabled}
        readOnly={readOnly}
        className={className}
      />
    </Field>
  );
}

/** Labeled `<select>` wrapper. Uses the shadcn Select (Radix-powered). Pass
 *  `placeholder` for the leading "Select a model…" affordance and `children`
 *  (FieldSelectOption) for the options. `hint` renders a line under the select. */
interface FieldSelectProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  hint?: ReactNode;
  desc?: ReactNode;
  children: ReactNode;
}

export function FieldSelect({ label, value, onChange, placeholder, disabled, ariaLabel, hint, desc, children }: FieldSelectProps) {
  return (
    <Field label={label} hint={hint} desc={desc}>
      <Select value={value || undefined} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger aria-label={ariaLabel} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>{children}</SelectContent>
      </Select>
    </Field>
  );
}

/** Option for FieldSelect. */
export function FieldSelectOption({ value, children }: { value: string; children: ReactNode }) {
  return <SelectItem value={value}>{children}</SelectItem>;
}

/** Label-less compact select for a `Field`'s `action` slot. It states its
 *  purpose through `ariaLabel` and a visible `placeholder`, so the label row
 *  it sits in stays the field's own. */
interface FieldActionSelectProps {
  ariaLabel: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  /** Names the effect on hover; the trigger has no room for a description line. */
  title?: string;
  children: ReactNode;
}

export function FieldActionSelect({ ariaLabel, placeholder, value, onChange, title, children }: FieldActionSelectProps) {
  return (
    <Select value={value || undefined} onValueChange={onChange}>
      <SelectTrigger aria-label={ariaLabel} title={title} size="sm">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>{children}</SelectContent>
    </Select>
  );
}

/** The "Optional" chip for a field's `labelSuffix` — one look everywhere. */
export function OptionalBadge() {
  return <Badge variant="secondary" className="text-[10px] font-normal tracking-[0.04em]">Optional</Badge>;
}

/** The optional per-provider requests-per-minute cap, shared by the vision and
 *  embedding editors. Empty = no cap. */
export function RequestsPerMinuteField({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  return (
    <FieldInput
      label="Max requests per minute"
      labelSuffix={<OptionalBadge />}
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, ""))}
      placeholder="No limit"
      desc="Spaces this provider's calls so they stay under its rate limit. Calls the provider still rejects with HTTP 429 are retried after a wait; leave empty to send as fast as possible."
    />
  );
}
