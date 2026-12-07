import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { LogsViewer } from "./LogsViewer";
import { clearLogs, pushLog } from "../../lib/logs";
import { _DEF } from "../../app/defaults";
import type { ComponentProps } from "react";

type Props = ComponentProps<typeof LogsViewer>;

function props(over: Partial<Props> = {}): Props {
  return { open: true, onClose: () => {}, rows: [], catalogueProgress: {}, settings: _DEF(), queueRunning: false, ...over };
}

beforeEach(() => {
  clearLogs();
});

// Unmount between tests so each renders into a clean DOM (RTL auto-cleanup
// only fires when vitest globals are on; this is config-independent).
afterEach(() => {
  cleanup();
  clearLogs();
});

describe("LogsViewer", () => {
  it("renders nothing when closed", () => {
    const { container } = render(<LogsViewer {...props({ open: false })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the Pipeline tab by default with its empty state", async () => {
    render(<LogsViewer {...props()} />);
    expect(await screen.findByText(/No pipeline activity yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/No activity yet/i)).not.toBeInTheDocument(); // Events' own empty state
  });

  it("streams events into the Events table with their labels and durations", async () => {
    const user = userEvent.setup();
    pushLog({ status: "ok", label: "Artefact file uploaded", detail: "a.xlsx", elapsedMs: 1200 });
    pushLog({ status: "busy", label: "Now parsing row ID 1", detail: "Obj. Number ACC-1" });

    render(<LogsViewer {...props()} />);
    await user.click(await screen.findByRole("tab", { name: "Events" }));

    expect(await screen.findByText("Artefact file uploaded")).toBeInTheDocument();
    expect(screen.getByText("Now parsing row ID 1")).toBeInTheDocument();
    expect(screen.getByText("1.2s")).toBeInTheDocument(); // 1200ms -> 1.2s
  });

  it("calls onClose when the backdrop is clicked", async () => {
    // Disable the pointer-events check: Radix locks pointer-events on <body>
    // while a sheet is open, which userEvent enforces, but the overlay is
    // genuinely interactive in a real browser — this jsdom limitation is the
    // only thing being skipped, not the behavior under test.
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const onClose = vi.fn();
    render(<LogsViewer {...props({ onClose })} />);

    // Wait for the panel to mount, then click the overlay layer to dismiss.
    await screen.findByText(/No pipeline activity yet/i);
    await user.click(document.querySelector('[data-slot="sheet-overlay"]')!);
    expect(onClose).toHaveBeenCalled();
  });

  it("does not call onClose when a click lands inside the panel", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<LogsViewer {...props({ onClose })} />);

    await user.click(await screen.findByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("calls onClose when Escape is pressed", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<LogsViewer {...props({ onClose })} />);

    // Focus must be inside the sheet for Radix's DismissableLayer to handle Esc.
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
  });

  it("expands a verbose row on click and reveals the request detail", async () => {
    const user = userEvent.setup();
    pushLog({
      status: "busy",
      label: "Sent POST request, waiting for job ID",
      verbose: {
        method: "POST",
        url: "https://api.example/tasks/core-image-query-gemini-001",
        headers: [["x-api-key", "••••wxyz"]],
        body: { query: "Describe this artefact" },
      },
    });

    render(<LogsViewer {...props()} />);
    await user.click(await screen.findByRole("tab", { name: "Events" }));

    // The verbose block is not present until the row is expanded.
    expect(screen.queryByText("Request")).not.toBeInTheDocument();

    await user.click(await screen.findByText("Sent POST request, waiting for job ID"));
    expect(screen.getByText("Request")).toBeInTheDocument();
    expect(screen.getByText(/core-image-query-gemini-001/)).toBeInTheDocument();
  });

  // The sheet renders through a portal, so the table is located from its
  // header; only the table's own rows count (a detail row nests its own).
  function eventTable(): HTMLTableElement {
    return screen.getByText("Time").closest("table")!;
  }
  function eventRows(table: HTMLTableElement): HTMLElement[] {
    return Array.from(table.querySelectorAll(":scope > tbody > tr"));
  }

  it("renders one sticky header from the table's columns", async () => {
    const user = userEvent.setup();
    pushLog({ status: "ok", label: "Artefact file uploaded" });

    render(<LogsViewer {...props()} />);
    await user.click(await screen.findByRole("tab", { name: "Events" }));
    await screen.findByText("Artefact file uploaded");

    const table = eventTable();
    const heads = Array.from(table.querySelectorAll("thead th")).map((th) => th.textContent);
    expect(heads).toEqual(["Time", "Stage", "Dur", "Status"]); // the ordinal column stays hidden
    expect(table.querySelectorAll("thead")).toHaveLength(1);
    expect(table.tHead).toHaveClass("sticky", "top-0");
  });

  it("stripes every second event row and restarts the count under a group header", async () => {
    const user = userEvent.setup();
    pushLog({ status: "ok", label: "General one" });
    pushLog({ status: "ok", label: "General two" });
    pushLog({ status: "busy", label: "Row one, stage a", rowId: "row-u1" });
    pushLog({ status: "busy", label: "Row one, stage b", rowId: "row-u1" });

    render(<LogsViewer {...props()} />);
    await user.click(await screen.findByRole("tab", { name: "Events" }));
    await screen.findByText("Row one, stage b");

    const rows = eventRows(eventTable());
    expect(rows).toHaveLength(5);
    // General one (plain), General two (shaded), the record's header, then a fresh count.
    expect(rows.map((r) => r.classList.contains("bg-muted/50"))).toEqual([false, true, false, false, true]);
    expect(rows[2]).toHaveClass("bg-muted/70");
  });

  it("lets an open row's tint win over its stripe, with the detail in its own tint", async () => {
    const user = userEvent.setup();
    // A plain event first, so the verbose one lands on the second row — a shaded one.
    pushLog({ status: "ok", label: "Artefact file uploaded" });
    pushLog({ status: "busy", label: "Sent POST request, waiting for job ID", verbose: { url: "https://api.example/x" } });

    render(<LogsViewer {...props()} />);
    await user.click(await screen.findByRole("tab", { name: "Events" }));
    const eventRow = (await screen.findByText("Sent POST request, waiting for job ID")).closest("tr")!;
    expect(eventRow).toHaveClass("bg-muted/50");

    await user.click(screen.getByText("Sent POST request, waiting for job ID"));
    expect(eventRow).toHaveClass("bg-primary/10");
    expect(eventRow).not.toHaveClass("bg-muted/50");
    const rows = eventRows(eventTable());
    expect(rows).toHaveLength(3);
    expect(rows[1]).toBe(eventRow);
    expect(rows[2]).toHaveClass("bg-muted/40");
  });
});
