import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { CustomFormFieldsEditor } from "./CustomFormFieldsEditor";
import { ROW_SHADE } from "../../lib/rowShade";

afterEach(cleanup);

function rows(): HTMLTableRowElement[] {
  return Array.from(screen.getByRole("table").querySelectorAll<HTMLTableRowElement>(":scope > tbody > tr"));
}

function renderEditor(fields = [{ key: "image01", type: "file" as const, value: "" }, { key: "query", type: "text" as const, value: "{{input}}" }]) {
  const onChange = vi.fn();
  render(<CustomFormFieldsEditor fields={fields} onChange={onChange} />);
  return onChange;
}

describe("CustomFormFieldsEditor", () => {
  it("shows one striped row per field in list order", () => {
    renderEditor();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).not.toHaveClass(ROW_SHADE);
    expect(rows()[1]).toHaveClass(ROW_SHADE);
    expect(rows()[0].querySelectorAll("input")[0]).toHaveValue("image01");
    // A file row carries the image implicitly — shown, not editable.
    expect(rows()[0]).toHaveTextContent("the artefact image");
    expect(screen.getByDisplayValue("{{input}}")).toBeInTheDocument();
  });

  it("edits a field in place and removes one by its position", () => {
    const onChange = renderEditor();
    fireEvent.change(screen.getAllByLabelText("Field name")[0], { target: { value: "photo" } });
    expect(onChange).toHaveBeenLastCalledWith([
      { key: "photo", type: "file", value: "" },
      { key: "query", type: "text", value: "{{input}}" },
    ]);

    // The editor is controlled: with no new `fields` prop it still holds the
    // original list, so removing "query" leaves the image row as it was.
    fireEvent.click(screen.getByTitle("Remove field query"));
    expect(onChange).toHaveBeenLastCalledWith([{ key: "image01", type: "file", value: "" }]);
  });

  it("adds a text field after the last row", () => {
    const onChange = renderEditor([]);
    expect(rows()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /Add field/i }));
    expect(onChange).toHaveBeenCalledWith([{ key: "", type: "text", value: "" }]);
  });
});
