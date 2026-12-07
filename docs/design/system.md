# Design system

The app's visual language is **shadcn/ui (new-york style) + Tailwind CSS v4 + Radix**, with the **indigo** base color and **no customization**. This is the single source of truth for tokens, primitives and their rules; `AGENTS.md` carries the hard bans and points here. A divergence from a convention is a declared decision in [`decisions.md`](decisions.md), never drift.

## Inventory

- **Tokens:** `src/styles/globals.css` (indigo OKLCH, light `:root` + dark `.dark`)
- **Primitives:** `src/components/ui/*` (shadcn-generated)
- **Common composites:** `src/components/common/*` (generic, domain-free composites like `ConfirmDialog`, `ImageLightbox`, `KeyValueTable`)
- **Form wrappers:** `src/components/settings/FormControls.tsx` (`Field`, `FieldInput`, `FieldTextarea`, `FieldSelect`, `FieldActionSelect`, `Segmented`)
- **Tables:** the shadcn `table` parts, created through `src/hooks/useRowTable.ts`; stripes via `src/lib/rowShade.ts`
- **Entry:** `src/main.tsx` imports `globals.css` once

## 1. Tokens (indigo, no customization)

All colours are OKLCH values resolved through Tailwind semantic classes. Do not hardcode hex/`rgb()` in components.

| Tailwind class | Token | Role |
|---|---|---|
| `bg-background` / `text-foreground` | `--background` / `--foreground` | App background / primary text |
| `bg-card` / `text-card-foreground` | `--card` / `--card-foreground` | Cards, panels, top bar |
| `bg-popover` / `text-popover-foreground` | `--popover` / `--popover-foreground` | Select/dropdown/menu surfaces |
| `bg-primary` / `text-primary-foreground` | `--primary` / `--primary-foreground` | Primary action, active state, brand |
| `bg-secondary` / `text-secondary-foreground` | `--secondary` / `--secondary-foreground` | Secondary surfaces/badges |
| `bg-muted` / `text-muted-foreground` | `--muted` / `--muted-foreground` | Recessed surfaces, secondary text |
| `bg-accent` / `text-accent-foreground` | `--accent` / `--accent-foreground` | Hover/active backgrounds |
| `bg-destructive` | `--destructive` | Destructive actions, errors |
| `bg-warning` / `text-warning` | `--warning` | Warning, busy/stale/unsaved cues (amber) |
| `bg-success` / `text-success` | `--success` | Success, ok/done cues (emerald) |
| `border-border` | `--border` | Borders/dividers |
| `bg-input` / `ring-ring` | `--input` / `--ring` | Input fills, focus ring |

**Layout tokens:** `--radius: 0.625rem` (with `--radius-sm/md/lg/xl` derived), `--split-h: 180px` (upload panel height). Dark theme applies via the `.dark` class on `<html>`, toggled from `state.darkMode` — no JS theme branching. Spacing stays on Tailwind's 0.5-step scale (0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5 …): fractional 0.25 steps and off-scale gutters were normalized out, so new spacing picks the nearest 0.5 step, and card interiors use the `px-4` gutter.

**Fonts:** Tailwind's default `--font-sans` system stack only. No web fonts, no serif/display face, no icon library beyond `lucide-react`.

## 2. Primitive catalog

### shadcn primitives (`src/components/ui/`)
`button`, `card`, `input`, `label`, `textarea`, `select`, `badge`, `separator`, `tabs`, `dialog`, `sheet`, `dropdown-menu`, `alert`, `checkbox`, `table`, `popover`, `command`.

Key usage:
- **Button** — variants `default|secondary|outline|ghost|ghostDestructive|destructive|link`; sizes `xs|sm|default|lg|icon|icon-xs|icon-sm|icon-lg`. Prefer `size="sm"` in dense rows. The default height (`h-9`) is the single control standard; no per-use height overrides. `ghostDestructive` is the delete-tint row control (muted, destructive on hover).
- **Card** — `Card` + `CardHeader`/`CardTitle`/`CardDescription`/`CardContent`/`CardFooter`. Use for any surface card.
- **Dialog** — centered modal (`ConfirmDialog`). Backdrop + Esc dismiss supported.
- **Sheet** — right-anchored slide-out (`LogsViewer`, `PromptPreviewSheet`).
- **Tabs** — settings tab strip (`SettingsScreen`).
- **Select** — Radix-powered dropdown (replaces native `<select>`; `onValueChange(value)` not an event).
- **Popover + Command** — portal-based combobox (`VocabCombobox`); the overlay family webkit2gtk renders without freezing (see the vocab-term-picker decision).
- **Table** — `Table`/`TableHeader`/`TableBody`/`TableRow`/`TableHead`/`TableCell`. `TableHead` sizes `default|compact`. `Table` takes `containerClassName` for its scrolling wrapper. Shading a row is `rowShade`'s or a state tint's job; `TableRow` adds only the hover tint.

### App form wrappers (`src/components/settings/FormControls.tsx`)
The single home for labeled form fields. **Reuse these wherever a form appears** so the form UI is identical across tabs.

- **`Field({ label, desc?, hint?, children })`** — generic labeled wrapper. `desc` renders above the control (a description); `hint` renders below (a derived value, e.g. the resolved endpoint). The control pins to the field box's bottom, so side-by-side fields keep their controls aligned regardless of how many lines their `desc` wraps to.
- **`FieldInput({ label, value, onChange, placeholder?, type?, disabled?, hint?, desc? })`** — labeled `<Input>`.
- **`FieldTextarea({ label, value, onChange, rows?, readOnly?, hint?, desc? })`** — labeled `<Textarea>`.
- **`FieldSelect({ label, value, onChange, placeholder?, disabled?, hint?, desc? })` + `FieldSelectOption`** — labeled `<Select>`. Note `onChange` receives a **string** (`onValueChange`), not an event.
- **`FieldActionSelect({ ariaLabel, placeholder, value, onChange, title? })`** — label-less compact `<Select>` for a `Field`'s `action` slot.
- **`Segmented({ options, value, onChange })`** — mutually-exclusive toggle (e.g. Yes/No, Open/Controlled).

### App composite components
- **`SectionLabel`** (`common/SectionLabel.tsx`) — the section-heading look for every heading that is neither a form label (`Field`'s) nor table chrome (`TableHead`'s): small muted caps, `compact` for the dense results/logs surfaces. One home so size/tracking/weight can't drift per file.
- **`InfoCard`** (`common/InfoCard.tsx`) — the prose/info card: the stock Card at the app's density (`gap-2 py-3.5 px-4`), the values every call site was overriding the shadcn defaults to reach. Not for card-list shells (SortableList keeps its own `p-0` shell).
- **`DestructiveBanner`** (`common/DestructiveBanner.tsx`) — the blocking, dismissible destructive notice on `ui/alert` destructive: import failures and the queue/export warnings.
- **`EmptyState`** (`common/EmptyState.tsx`) — the empty-states decision as a component: plain muted centered text.
- **`TabIntro`** (`common/TabIntro.tsx`) — the intro paragraph atop every settings tab.
- **`AddButton`** (`common/AddButton.tsx`) — the dashed "Add …" row after card lists (full-width) and inline editors (`fit`).
- **`CardActions`** — per-card `[status][Delete][Discard][Save]` row. Gates Save/Discard on `dirty` (kept in-layout via `invisible`).
- **`PendingChangesBar`** — tab-level `[count][status][Discard all][Apply]` banner for structural changes.
- **`StatusIndicator` / `SaveStatus`** (`SaveActions.tsx`) — shared status dispatch (busy→spinner, ok→check, err→x). Domains map their state into `StatusKind`.
- **`StatusBadge` / `ConnectionStatus`** (`ProviderStatus.tsx`) — provider Test Connection outcome as a compact row badge / inline indicator (with learned `dimensions`), shared by both provider sections.
- **`SortableList` / `SortableRow`** (`settings/`) — the settings card-lists on the shared table shell: the list owns the table model, the header row and the DndContext/drop-guard wiring; each card is one `TableBody` holding a striped summary row and, when expanded, its editor in the recessed panel beneath. The markup is the table parts but the layout is block/grid, with the list's column template declared once (the `grid` prop); the drag transform lands on a block box because WebKitGTK won't repaint a cleared table section (the drag-sortable decision).
- **`KeyValueTable`** (`common/KeyValueTable.tsx`) — headerless key→value block over the same table parts (the key→value decision).
- **`CustomRequestFields`** (`settings/CustomRequestFields.tsx`) — `CustomAuthHeaderField` (Bearer or a typed header) and `JsonTemplateField` (a JSON body with a baseline-template picker, placed `above` or `beside` its label); the custom-provider request fields of the vision and embedding cards.

## 3. Adding / extending

- **New control needed:** `npx shadcn@latest add <name>` from `app/`. Only add when genuinely reused (YAGNI).
- **New variant of an existing control:** add it to the shadcn primitive's `cva` variants, not as an ad-hoc `className` override at a call site.
- **New layout pattern that repeats:** extract a small composite component (like `FieldInput`), not a utility-class layer. Do not add Tailwind plugin presets or a second design system.

## 4. Inline styles — the only sanctioned exceptions

Inline `style={{}}` is allowed **only** for values computed at runtime:

1. dnd-kit drag `transform`/`transition`/`opacity` (`SortableRow`, the settings card-lists).
2. Data-driven widths/percentages (e.g. confidence-bar fill `width: ai.pct`, the vocab sync-progress fill).
3. App root `zoom: state.zoom`.
4. Data-driven status-dot `background` (the `_ST` hex strings in `app/defaults.ts` — a runtime value that cannot reference a Tailwind class from JS).
5. Generated data-driven tints — the vocab kind shade's golden-angle `hsla()` (`VocabCombobox`): kind phrases are unbounded data, so the tint can't be a token or a fixed class list.
6. Virtualized-grid geometry — the vocab file editor's virtualizer computes the spacer `height` and each row's `translateY` offset, and each list's `gridTemplateColumns` template string is runtime data.
7. Splitter-handle positions derived from the runtime CSS vars (`ResultRow`'s column/image-pane handles: `left: calc(… var(--src-label-w) / var(--img-pane-w) …)`).

Everything else is a Tailwind class or a shadcn primitive. A repeated inline value is a missing primitive: promote it into `components/ui/` or a `Field*` wrapper instead of copying it.

## 5. Testing Radix overlays (jsdom note)

Radix locks `pointer-events: none` on `<body>` while an overlay is open, which `@testing-library/user-event` correctly enforces. To test backdrop dismissal under jsdom, use `userEvent.setup({ pointerEventsCheck: 0 })` and click the overlay element directly (`document.querySelector('[data-slot="dialog-overlay"]')` / `'[data-slot="sheet-overlay"]'`). This skips only the jsdom pointer-events limitation, not the behavior under test.

## 6. Rules

- **One intent per primitive.** Each primitive and its variants express one job (`Button`: default/secondary/outline/ghost/destructive/link; `Badge`: default/secondary/destructive/outline); pick the right one instead of overloading a component.
- **One styling path.** `globals.css` is loaded once in `main.tsx`; no second component library, CSS-in-JS or hand-written CSS layer.
- **Icon-only controls state their action on hover** (`title`, the `TopBar` idiom), worded as the effect. A control whose visible text already states its action gets no tooltip.
- **Mainstream first.** Start from WCAG, WAI-ARIA and shadcn/Radix behaviour; diverge only as a declared entry in [`decisions.md`](decisions.md). User-facing text follows [`language.md`](language.md).
- **Similar surfaces converge.** When two surfaces look similar, flag it for a decision: standardize into one primitive/variant, or keep it as a named edge case in `decisions.md`. Undocumented drift is the failure mode.
