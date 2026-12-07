// The vocabulary term picker beneath a catalogue field: a Radix Popover +
// cmdk Command (portal-based, like every Select/DropdownMenu in the app —
// the one overlay family this app's webkit renders without freezing; inline
// dropdown layers deadlock it, see the vocab-term-picker decision in
// docs/design/decisions.md).
// Presentation only: FieldControl owns the data — the bounded per-source term
// fetch, the AI-merge, and the resolved selection label.

import { Check, ChevronDown, ChevronUp, Plus, X } from "lucide-react";
import type { FieldSelection } from "../../app/types";
import { rowShade } from "../../lib/rowShade";
import { Badge } from "@/components/ui/badge";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn, formatPercent } from "@/lib/utils";

export interface VocabItem {
  value: string;
  /** Primary display text — the source's configured label column, or the
   *  bare term when unset. */
  label: string;
  /** The source's display name this candidate came from ("AI" for
   *  suggestions with no matching vocab term). */
  listName: string;
  aiSimilarity: number | null;
  /** The component group's phrase this suggestion came from, or `null` for
   *  rows without an AI suggestion — drives the per-kind row shading. */
  kind: string | null;
  selected: boolean;
  onPick: () => void;
}

interface VocabComboboxProps {
  /** Controlled popover state — FieldControl gates its per-source fetch on
   *  it, so the open flag lives there. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Controlled search text — owned by FieldControl, which feeds it to the
   *  debounced source fetch. */
  search: string;
  onSearchChange: (value: string) => void;
  /** Every candidate, AI matches already ordered first. */
  items: VocabItem[];
  /** Kind phrase → shade index (first-appearance order across the field's
   *  full suggestion list). */
  kindShades: Map<string, number>;
  loading: boolean;
  sel: FieldSelection | undefined;
  /** The selected value's resolved label (undefined → show the raw value). */
  selLabel?: string;
  hasSelection: boolean;
  /** False for single-pick fields: a pick closes the popover. */
  multi: boolean;
  onClear: () => void;
  onUseTyped: (value: string) => void;
}

/** Hue step between consecutive kinds: the golden angle maximizes hue
 *  separation, so shades never repeat for any practical component count. */
const KIND_HUE_STEP = 137.5;

/** "Highest similarity wins, similarity-less last" — the one comparator for
 *  AI-suggestion ordering (the review row's default pick and its kind-shade
 *  walk sort with it). `similarityOf` bridges the two field names in play
 *  (`suggestion.similarity`, `VocabItem.aiSimilarity`). */
export function bySimilarityDesc<T>(similarityOf: (x: T) => number | null): (a: T, b: T) => number {
  return (a, b) => (similarityOf(b) ?? -1) - (similarityOf(a) ?? -1);
}

function kindShade(shadeIndex: number): string {
  return `hsla(${(shadeIndex * KIND_HUE_STEP) % 360}, 65%, 55%, 0.16)`;
}

/** Display order for the picker's candidates: one block per component kind
 *  (the AI's component groups), blocks ranked by their group's best
 *  similarity — strongest component first, ties keep first-appearance order.
 *  Within a block, similarity descending; a kind's similarity-less rows sit
 *  last in it. Kind-less rows trail in two blocks: orphan AI matches by
 *  similarity, then plain terms by term ascending. Stable sort, so ties keep
 *  their fetch order. FieldControl applies this before the list reaches the
 *  component — the combobox renders candidates as given. */
export function orderVocabItems(items: VocabItem[]): VocabItem[] {
  const bestByKind = new Map<string, number>();
  for (const it of items) {
    if (it.kind == null || it.aiSimilarity == null) continue;
    const best = bestByKind.get(it.kind);
    if (best == null || it.aiSimilarity > best) bestByKind.set(it.kind, it.aiSimilarity);
  }
  const kindRank = new Map<string, number>();
  [...bestByKind.entries()]
    .sort(([, aBest], [, bBest]) => bBest - aBest)
    .forEach(([kind], i) => kindRank.set(kind, i));

  const rankOf = (it: VocabItem) => {
    if (it.kind != null) {
      const rank = kindRank.get(it.kind);
      if (rank != null) return rank;
    }
    return it.aiSimilarity != null ? bestByKind.size : bestByKind.size + 1;
  };

  return items.slice().sort((a, b) => {
    const rank = rankOf(a) - rankOf(b);
    if (rank !== 0) return rank;
    if (a.aiSimilarity != null && b.aiSimilarity != null) return b.aiSimilarity - a.aiSimilarity;
    if (a.aiSimilarity != null) return -1;
    if (b.aiSimilarity != null) return 1;
    return a.value.localeCompare(b.value);
  });
}

export function VocabCombobox({ open, onOpenChange, search, onSearchChange, items, kindShades, loading, sel, selLabel, hasSelection, multi, onClear, onUseTyped }: VocabComboboxProps) {
  const trimmed = search.trim();
  const hasExact = items.some((it) => it.value.toLowerCase() === trimmed.toLowerCase());
  const showUseTyped = trimmed.length > 0 && !hasExact;
  const selBadge = sel
    ? sel.values.length > 1
      ? `${sel.values.length} selected`
      : sel.source === "ai"
        ? sel.similarity
          ? `${formatPercent(sel.similarity)} match`
          : "AI"
        : sel.source === "manual"
          ? "Custom"
          : sel.listName || "Vocab"
    : "";

  const pick = (it: VocabItem) => {
    it.onPick();
    // Single-pick fields replace the selection — there is nothing else to
    // pick, so the popover closes (the toggle reducer no longer does it).
    if (!multi) onOpenChange(false);
  };

  return (
    <div onClick={(e) => e.stopPropagation()} className="flex flex-col">
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              "bg-input hover:border-primary/40 flex items-center gap-2 rounded-md border px-2.5 py-1.75 text-left transition-colors",
              sel && "bg-primary/10 border-primary/30",
            )}
          >
            {selLabel ? (
              <span className="text-primary flex flex-1 min-w-0 items-center gap-1.5 text-sm">
                <span className="truncate">{selLabel}</span>
              </span>
            ) : (
              <span className={cn("flex-1 truncate text-sm", sel ? "text-primary" : "text-muted-foreground")}>
                {sel ? sel.value : "Select or search…"}
              </span>
            )}
            {sel && (
              <span className="bg-primary/10 text-primary ml-1 shrink-0 rounded-sm px-1.5 py-px text-[11px] whitespace-nowrap">{selBadge}</span>
            )}
            {open ? <ChevronUp className="size-3 text-primary" /> : <ChevronDown className="text-muted-foreground size-3" />}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={4} className="w-(--radix-popover-trigger-width) min-w-72 p-1">
          <Command shouldFilter={false}>
            {/* The source tables are the filter: FieldControl re-queries them
                (debounced) as this changes, so cmdk's own fuzzy filter stays
                off — items render exactly as fetched, AI matches first. */}
            <CommandInput value={search} onValueChange={onSearchChange} placeholder="Search…" />
            <CommandList>
              {loading && items.length === 0 && (
                <div className="text-muted-foreground flex items-center justify-center gap-1.5 px-2.5 py-3 text-sm italic">
                  <span>Searching…</span>
                </div>
              )}
              {items.map((it, i) => {
                // Kind tint (generated at runtime — the sanctioned
                // data-driven-tint inline-style case, system.md §4.5): a
                // kind's pick and alternates share one shade; it covers both
                // the selected background and the stripe. The tooltip names
                // the group.
                const shadeIndex = it.kind != null ? kindShades.get(it.kind) : undefined;
                const shade = shadeIndex != null ? kindShade(shadeIndex) : undefined;
                return (
                  <CommandItem
                    key={it.value.toLowerCase()}
                    value={it.value}
                    onSelect={() => pick(it)}
                    title={it.kind ?? undefined}
                    style={shade != null ? { backgroundColor: shade } : undefined}
                    className={cn(
                      "border-border/60 cursor-pointer",
                      // The stripe follows the list as displayed, not as stored.
                      rowShade(i),
                      shade == null && it.selected && "bg-primary/5",
                    )}
                  >
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      {it.selected && <Check className="text-primary size-3" />}
                    </span>
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
                      <span className="truncate">{it.label}</span>
                      {it.listName !== "AI" && (
                        <Badge variant="secondary" className="shrink-0 text-[10px] font-normal tracking-[0.04em]">{it.listName}</Badge>
                      )}
                    </span>
                    {it.aiSimilarity != null && (
                      <>
                        <div className="bg-border h-0.5 w-9 shrink-0 overflow-hidden rounded-full">
                          <div className="bg-primary h-full rounded-full" style={{ width: formatPercent(it.aiSimilarity) }} />
                        </div>
                        <span className="text-muted-foreground w-17 shrink-0 text-right text-[11px]">{formatPercent(it.aiSimilarity)} match</span>
                      </>
                    )}
                  </CommandItem>
                );
              })}
              {showUseTyped && (
                <CommandItem
                  value={"use-typed-" + trimmed}
                  onSelect={() => {
                    onUseTyped(trimmed);
                    if (!multi) onOpenChange(false);
                  }}
                  className="border-border/60 text-primary border-t border-b"
                >
                  <Plus className="size-3" /><span>Use &quot;{trimmed}&quot;</span>
                </CommandItem>
              )}
              {items.length === 0 && !showUseTyped && !loading && (
                <CommandEmpty>No results</CommandEmpty>
              )}
            </CommandList>
            {hasSelection && (
              <button
                type="button"
                onClick={onClear}
                className="border-border/60 text-muted-foreground flex cursor-pointer items-center gap-1 border-t px-2.5 py-1.5 text-left text-[13px] hover:bg-accent"
              >
                <X className="size-2.5" /><span>Clear selection</span>
              </button>
            )}
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}
