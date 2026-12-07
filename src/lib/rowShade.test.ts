import { describe, expect, it } from "vitest";

import { ROW_SHADE, rowShade } from "./rowShade";

describe("rowShade", () => {
  it("leaves the first row plain and shades every second row after it", () => {
    expect([0, 1, 2, 3, 4].map(rowShade)).toEqual(["", ROW_SHADE, "", ROW_SHADE, ""]);
  });

  it("is the shade the results list has always used", () => {
    expect(ROW_SHADE).toBe("bg-muted/50");
  });

  it("takes a per-group ordinal, so the count restarts under each header", () => {
    // Callers pass the row's position within its own group.
    expect([0, 1, 2].map(rowShade)).toEqual(["", ROW_SHADE, ""]);
    expect([0, 1, 2].map(rowShade)).toEqual(["", ROW_SHADE, ""]);
  });
});
