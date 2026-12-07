import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ComponentProps } from "react";

import { orderVocabItems, VocabCombobox, type VocabItem } from "./VocabCombobox";
import { ROW_SHADE } from "../../lib/rowShade";

function item(value: string, extra: Partial<VocabItem> = {}): VocabItem {
  return {
    value,
    label: value,
    listName: "Getty AAT",
    aiSimilarity: null,
    kind: null,
    selected: false,
    onPick: vi.fn(),
    ...extra,
  };
}

/** Stateful shell so open/search behave like the real (controlled) picker. */
function Harness(overrides: Partial<ComponentProps<typeof VocabCombobox>> = {}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  return (
    <VocabCombobox
      open={open}
      onOpenChange={setOpen}
      search={search}
      onSearchChange={setSearch}
      items={[]}
      kindShades={new Map()}
      loading={false}
      sel={undefined}
      hasSelection={false}
      multi={true}
      onClear={() => {}}
      onUseTyped={() => {}}
      {...overrides}
    />
  );
}

function openPicker(items: VocabItem[] = [], overrides: Partial<ComponentProps<typeof VocabCombobox>> = {}) {
  render(<Harness items={items} {...overrides} />);
  fireEvent.click(screen.getByRole("button"));
  return screen.getByRole("dialog");
}

const itemTexts = () =>
  screen.queryAllByRole("option").map((el) => el.textContent);

afterEach(cleanup);

describe("orderVocabItems", () => {
  it("keeps each component kind's rows together, groups strongest-first, plain terms last", () => {
    const out = orderVocabItems([
      item("white", { aiSimilarity: 0.56, kind: "white group" }),
      item("black", { aiSimilarity: 0.54, kind: "green group" }),
      item("green", { aiSimilarity: 0.51, kind: "purple group" }),
      item("orange", { aiSimilarity: 0.46, kind: "yellow group" }),
      item("black-and-white", { aiSimilarity: 0.4, kind: "white group" }),
      item("yellow", { aiSimilarity: 0.36, kind: "white group" }),
      item("colorless", { aiSimilarity: 0.26, kind: "white group" }),
      item("teal", { aiSimilarity: 0.3 }), // orphan AI match — no component phrase
      item("plaster", { aiSimilarity: 0.2 }), // orphan AI match
      item("ash"), // plain term
      item("bone"), // plain term
    ]);
    expect(out.map((it) => it.value)).toEqual([
      // The white group outranks the others (best 0.56); its members stay
      // together in similarity order instead of scattering by global %.
      "white",
      "black-and-white",
      "yellow",
      "colorless",
      "black", // green group (best 0.54)
      "green", // purple group (best 0.51)
      "orange", // yellow group (best 0.46)
      "teal", // orphan AI matches, similarity desc
      "plaster",
      "ash", // plain terms, value asc
      "bone",
    ]);
  });

  it("orders kind-less AI matches by similarity, then plain terms by term, ties stable", () => {
    const out = orderVocabItems([
      item("oak"),
      item("bronze", { aiSimilarity: 0.81 }),
      item("ash"),
      item("silver", { aiSimilarity: 0.92 }),
      // A tie keeps its insertion order (stable sort).
      item("aardvark", { aiSimilarity: 0.92 }),
    ]);
    expect(out.map((it) => it.value)).toEqual(["silver", "aardvark", "bronze", "ash", "oak"]);
  });
});

describe("VocabCombobox", () => {
  it("lists the candidates as given, with source badges but none for AI rows", () => {
    openPicker([item("clay", { listName: "AI", aiSimilarity: 0.8 }), item("oak")]);
    expect(itemTexts()).toEqual(["clay80% match", "oakGetty AAT"]);
  });

  it("single-pick closes the popover after the pick", () => {
    const clay = item("clay");
    openPicker([clay], { multi: false });
    fireEvent.click(screen.getByText("clay"));
    expect(clay.onPick).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("multi-pick keeps the popover open", () => {
    const clay = item("clay");
    openPicker([clay]);
    fireEvent.click(screen.getByText("clay"));
    expect(clay.onPick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("filters server-side: the search text is controlled, not locally filtered", () => {
    openPicker([item("clay")]);
    const input = screen.getByPlaceholderText("Search…");
    fireEvent.change(input, { target: { value: "cl" } });
    // shouldFilter is off — items render as fetched even when they don't
    // contain the query (the next debounced fetch narrows the list).
    expect(input).toHaveValue("cl");
    expect(screen.getByText("clay")).toBeInTheDocument();
  });

  it("offers the typed value when nothing matches exactly", () => {
    const onUseTyped = vi.fn();
    openPicker([item("clay")], { onUseTyped, multi: false });
    fireEvent.change(screen.getByPlaceholderText("Search…"), { target: { value: "bronz" } });
    fireEvent.click(screen.getByText('Use "bronz"'));
    expect(onUseTyped).toHaveBeenCalledWith("bronz");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows the busy line while loading and the empty state when idle with no matches", () => {
    openPicker([], { loading: true });
    expect(screen.getByText("Searching…")).toBeInTheDocument();
    expect(screen.queryByText("No results")).not.toBeInTheDocument();

    cleanup();
    openPicker([]);
    expect(screen.getByText("No results")).toBeInTheDocument();
  });

  it("carries a kind's shade on the row and stripes the rest", () => {
    openPicker([item("bronze", { kind: "material" }), item("oak")], {
      kindShades: new Map([["material", 2]]),
    });
    const rows = screen.getAllByRole("option");
    const probe = document.createElement("div");
    probe.style.backgroundColor = `hsla(${(2 * 137.5) % 360}, 65%, 55%, 0.16)`;
    expect(rows[0].style.backgroundColor).toBe(probe.style.backgroundColor);
    expect(rows[0]).toHaveAttribute("title", "material");
    expect(rows[1]).toHaveClass(ROW_SHADE);
  });

  it("offers clear-selection only when something is selected", () => {
    const onClear = vi.fn();
    openPicker([item("clay")], { hasSelection: true, onClear });
    fireEvent.click(screen.getByText("Clear selection"));
    expect(onClear).toHaveBeenCalledTimes(1);

    cleanup();
    openPicker([item("clay")]);
    expect(screen.queryByText("Clear selection")).not.toBeInTheDocument();
  });
});
