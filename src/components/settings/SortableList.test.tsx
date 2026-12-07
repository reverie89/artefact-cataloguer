import { afterEach, describe, expect, it, vi } from "vitest";
import { createRowColumnHelper } from "../../hooks/useRowTable";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { SortableList } from "./SortableList";
import { ROW_SHADE } from "../../lib/rowShade";

interface Item {
  id: string;
  name: string;
}

const itemColumn = createRowColumnHelper<Item>();
const grid = "grid-cols-[48px_minmax(0,1fr)_130px]";
const columns = [
  itemColumn.display({ id: "name", header: "Name", cell: ({ row }) => <span className="truncate">{row.original.name}</span> }),
  itemColumn.display({
    id: "kind",
    header: "Kind",
    cell: () => <Badge>fixed</Badge>,
  }),
];

function Badge({ children }: { children: React.ReactNode }) {
  return <span className="w-fit rounded">{children}</span>;
}

const items: Item[] = [{ id: "a", name: "Alpha" }, { id: "b", name: "Bravo" }];

function renderList(options: { data?: Item[]; expandedIds?: Record<string, boolean>; rowRefs?: { current: Record<string, HTMLElement | null> } } = {}) {
  const onToggleRow = vi.fn();
  const onReorder = vi.fn();
  render(
    <SortableList
      data={options.data ?? items}
      columns={columns}
      grid={grid}
      getRowId={(item) => item.id}
      expandedIds={options.expandedIds ?? { a: true }}
      onToggleRow={onToggleRow}
      onReorder={onReorder}
      rowRefs={options.rowRefs}
      renderEditor={(item) => <input aria-label={`Editor ${item.name}`} />}
      empty={<div>No rows yet</div>}
    />,
  );
  return { onToggleRow, onReorder };
}

const cards = () => Array.from(screen.getByRole("table").querySelectorAll<HTMLTableSectionElement>("tbody"));

afterEach(cleanup);

describe("SortableList", () => {
  it("renders its header from the columns, after the grip column", () => {
    renderList();
    const heads = Array.from(screen.getByRole("table").querySelectorAll("th"));
    expect(heads.map((th) => th.textContent)).toEqual(["", "Name", "Kind"]);
  });

  it("lays out block/grid: the template on the header and every summary row, the drag node a block box", () => {
    renderList();
    const table = screen.getByRole("table");
    expect(table).toHaveClass("block");
    const headerRow = table.querySelector("thead tr")!;
    expect(headerRow).toHaveClass("grid", grid);
    for (const th of table.querySelectorAll("thead th")) {
      expect(th).toHaveClass("flex", "items-center"); // no vertical-align in block layout
    }
    for (const body of cards()) {
      expect(body).toHaveClass("block"); // the drag transform lands on a block box
      expect(body.rows[0]).toHaveClass("grid", grid);
      expect(body.rows[0]).not.toHaveClass("border-b"); // the card's divider is the section's
      for (const tr of body.rows) for (const cell of tr.cells) expect(cell).toHaveClass("block");
    }
  });

  it("stripes every second summary row and leaves the editor panel untinted by it", () => {
    renderList();
    const summaryRows = cards().map((body) => body.rows[0]);
    expect(summaryRows[0]).not.toHaveClass(ROW_SHADE);
    expect(summaryRows[1]).toHaveClass(ROW_SHADE);
    // The expanded card's editor is a second row in the same section.
    expect(cards()[0].rows).toHaveLength(2);
    expect(cards()[0].rows[1]).not.toHaveClass(ROW_SHADE);
    expect(cards()[0].rows[1].cells[0]).toHaveClass("bg-muted/30");
    expect(cards()[0].rows[1].cells[0]).toHaveAttribute("colspan", "3");
    expect(cards()[1].rows).toHaveLength(1);
  });

  it("mounts the editor only for an expanded row", () => {
    renderList();
    expect(screen.getByLabelText("Editor Alpha")).toBeInTheDocument();
    expect(screen.queryByLabelText("Editor Bravo")).not.toBeInTheDocument();
  });

  it("toggles a row from its summary row, but not from the grip", () => {
    const { onToggleRow } = renderList({ expandedIds: {} });
    const [alpha] = cards();
    fireEvent.click(alpha.rows[0].cells[1]);
    expect(onToggleRow).toHaveBeenCalledWith("a");
    fireEvent.click(alpha.rows[0].cells[0].firstElementChild!);
    expect(onToggleRow).toHaveBeenCalledTimes(1);
  });

  it("registers each card's node for scroll-into-view", () => {
    const rowRefs = { current: {} as Record<string, HTMLElement | null> };
    renderList({ rowRefs });
    expect(Object.keys(rowRefs.current).sort()).toEqual(["a", "b"]);
    expect(rowRefs.current.a).toBe(cards()[0]);
  });

  it("shows the empty state under the header when there are no rows", () => {
    renderList({ data: [], expandedIds: {} });
    expect(screen.getByText("No rows yet")).toBeInTheDocument();
    expect(screen.getByRole("table").querySelectorAll("th")).toHaveLength(3);
    expect(cards()).toHaveLength(0);
  });
});
