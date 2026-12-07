/** The tint every second table row carries, app-wide. */
export const ROW_SHADE = "bg-muted/50";

/**
 * The class for the row at `ordinal` among the rows it alternates with:
 * shaded on every odd 0-based ordinal — the first row is left plain and
 * every second row after it is shaded (a plain row also keeps a tinted
 * header or group heading from running straight into a shaded one).
 * `ordinal` is the row's position among its siblings (`row.index`), or its
 * position under its own group header where stripes restart.
 */
export function rowShade(ordinal: number): string {
  return ordinal % 2 === 1 ? ROW_SHADE : "";
}
