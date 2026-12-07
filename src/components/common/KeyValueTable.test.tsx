import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { KeyValueTable } from "./KeyValueTable";
import { ROW_SHADE } from "../../lib/rowShade";

afterEach(cleanup);

const entries = [
  { key: "a", label: "Material", value: "bronze" },
  { key: "b", label: "Technique", value: "cast", labelSuffix: <em>optional</em> },
  { key: "c", label: "Date", value: "1850" },
];

function rows(container: HTMLElement): HTMLTableRowElement[] {
  return Array.from(container.querySelectorAll<HTMLTableRowElement>('tr[data-slot="key-value-row"]'));
}

describe("KeyValueTable", () => {
  it("renders each entry as a label/value row in order", () => {
    const { container } = render(<KeyValueTable entries={entries} />);
    const [a, b, c] = rows(container);
    expect(a?.cells[0]).toHaveTextContent("Material");
    expect(a?.cells[1]).toHaveTextContent("bronze");
    expect(b?.cells[1]).toHaveTextContent("cast");
    expect(c?.cells[0]).toHaveTextContent("Date");
    // A suffix rides beside its label, inside the label cell.
    expect(b?.cells[0]).toContainElement(screen.getByText("optional"));
  });

  it("leaves the first row plain, stripes every second row after it, and takes no hover tint", () => {
    const { container } = render(<KeyValueTable entries={entries} />);
    const classes = rows(container).map((r) => r.className);
    expect(classes[0]).not.toContain(ROW_SHADE);
    expect(classes[1]).toContain(ROW_SHADE);
    expect(classes[2]).not.toContain(ROW_SHADE);
    for (const cls of classes) expect(cls).toContain("hover:bg-transparent");
  });

  it("is borderless unless asked", () => {
    const plain = render(<KeyValueTable entries={entries} />);
    expect(rows(plain.container)[0]).toHaveClass("border-0");
    plain.unmount();

    const lined = render(<KeyValueTable entries={entries} bordered />);
    expect(rows(lined.container)[0]).not.toHaveClass("border-0");
    expect(rows(lined.container)[0]).toHaveClass("border-b");
    lined.unmount();
  });

  it("names a truncated text label on hover and applies the column classes", () => {
    const { container } = render(
      <KeyValueTable entries={entries} labelWidth="w-40" labelClassName="uppercase" valueClassName="break-all" />,
    );
    const [a] = rows(container);
    expect(screen.getByTitle("Material")).toBeInTheDocument();
    expect(a?.cells[0]).toHaveClass("w-40", "uppercase");
    expect(a?.cells[1]).toHaveClass("break-all");
  });

  it("sizes the value column instead, leaving the labels the remaining room", () => {
    const { container } = render(<KeyValueTable entries={entries} valueWidth="w-44" valueClassName="text-right" />);
    const [a] = rows(container);
    expect(a?.cells[0]).not.toHaveClass("w-32");
    expect(a?.cells[1]).toHaveClass("w-44", "text-right");
  });
});
