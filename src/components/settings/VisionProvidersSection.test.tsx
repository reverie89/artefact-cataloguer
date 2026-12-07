import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { VisionProvidersSection } from "./VisionProvidersSection";
import { initialState, providerDraftFromSettings } from "../../app/state";
import type { AppState } from "../../app/state";
import type { AppActions } from "../../app/actions";
import type { Provider } from "../../app/types";

// Proxy-backed no-op actions (ArtefactFileTab.test.tsx pattern).
function makeActions(): AppActions {
  return new Proxy<AppActions>({} as AppActions, {
    get: () => () => vi.fn(),
  });
}

function renderWith(provider: Provider) {
  const state: AppState = {
    ...initialState,
    settings: { ...initialState.settings, providers: [provider] },
    providerExpanded: { [provider.id]: true },
  };
  return render(<VisionProvidersSection state={state} actions={makeActions()} />);
}

afterEach(cleanup);

function provider(overrides: Partial<Provider>): Provider {
  return {
    id: "p1", name: "Vision Gateway", baseUrl: "https://vision.example.com/platform/gpt-6-luna", apiKey: "k",
    model: "", apiFormat: "custom", connStatus: "untested",
    ...overrides,
  };
}

describe("VisionProvidersSection custom API format", () => {
  it("shows the auth choice, message template, and no model/test/thinking", () => {
    renderWith(provider({}));

    // The base URL IS the request URL — the placeholder is a plain base.
    expect(screen.getByPlaceholderText("https://gateway.example")).toBeInTheDocument();
    // Auth: Segmented picker, Bearer by default (no header-name input).
    expect(screen.getByText("Bearer")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("x-api-key")).not.toBeInTheDocument();
    // Message (JSON) + template loader.
    expect(screen.getByPlaceholderText('{"input": "{{input}}"}')).toBeInTheDocument();
    expect(screen.getByText("Load template")).toBeInTheDocument();
    expect(screen.queryByLabelText("Model")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Test Connection/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Thinking")).not.toBeInTheDocument();
    // No test → no status; no model → the Model cell is also a dash
    // (exactly two: Model + Status columns).
    expect(screen.getAllByText("—")).toHaveLength(2);
  });

  it("reveals the header-name input once Custom auth is picked", () => {
    renderWith(provider({ authHeader: "x-api-key" }));

    expect(screen.getByPlaceholderText("x-api-key")).toBeInTheDocument();
  });

  it("keeps the Test Connection flow for the listed formats", () => {
    renderWith(provider({ apiFormat: "openai", baseUrl: "https://api.test/v1", model: "m1", modelOptions: ["m1"] }));

    expect(screen.getByRole("button", { name: /Test Connection/i })).toBeInTheDocument();
    expect(screen.getByText("Thinking")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("https://gateway.example")).not.toBeInTheDocument();
    expect(screen.queryByText("Load template")).not.toBeInTheDocument();
  });

  it("offers the body-mode choice on every custom card", () => {
    renderWith(provider({}));

    expect(screen.getByText("Body")).toBeInTheDocument();
    expect(screen.getByText("Form (multipart)")).toBeInTheDocument();
  });

  it("shows the form-field editor in multipart mode instead of the JSON template", () => {
    renderWith(provider({
      bodyKind: "multipart",
      formFields: [
        { key: "image01", type: "file", value: "" },
        { key: "query", type: "text", value: "{{input}}" },
      ],
    }));

    expect(screen.getByText("Form fields")).toBeInTheDocument();
    expect(screen.getByDisplayValue("image01")).toBeInTheDocument();
    expect(screen.getByDisplayValue("query")).toBeInTheDocument();
    expect(screen.getByDisplayValue("{{input}}")).toBeInTheDocument();
    // File rows carry the image implicitly — shown, not editable.
    expect(screen.getByText("the artefact image")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add field/i })).toBeInTheDocument();
    // The token legend is stated on the editor so the tokens are discoverable.
    expect(screen.getByText(/{{input}} = the prompt text/)).toBeInTheDocument();
    // The JSON template surfaces are hidden (their state is preserved, not shown).
    expect(screen.queryByText("Load template")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('{"input": "{{input}}"}')).not.toBeInTheDocument();
  });
});

describe("VisionProvidersSection unsaved badge", () => {
  const saved = provider({
    bodyKind: "multipart",
    formFields: [
      { key: "image01", type: "file", value: "" },
      { key: "query", type: "text", value: "{{input}}" },
    ],
  });

  function renderDraftWith(entry?: Pick<Partial<Provider>, "formFields">) {
    const state: AppState = {
      ...initialState,
      settings: { ...initialState.settings, providers: [saved] },
      // Collapsed rows carry the badge; a live draft mirrors the post-Save state.
      providerExpanded: {},
      providerDraft: {
        activeProvider: null,
        providers: [{ ...providerDraftFromSettings({ ...initialState.settings, providers: [saved] }).providers[0], ...entry }],
      },
    };
    return render(<VisionProvidersSection state={state} actions={makeActions()} />);
  }

  it("a saved multipart provider shows no unsaved badge (cloned form fields compare structurally)", () => {
    renderDraftWith();
    expect(screen.queryByText("Unsaved")).not.toBeInTheDocument();
  });

  it("a form-field edit shows the unsaved badge", () => {
    renderDraftWith({ formFields: [{ key: "image01", type: "file", value: "" }, { key: "query", type: "text", value: "{{prompt}}" }] });
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
  });
});

describe("VisionProvidersSection name field", () => {
  // Mirrors useActions: a fresh actions object on every render, with a rename
  // that writes back into the state the section renders from.
  function Harness() {
    const [name, setName] = useState("");
    const state: AppState = {
      ...initialState,
      settings: { ...initialState.settings, providers: [provider({ name })] },
      providerExpanded: { p1: true },
    };
    const actions = new Proxy<AppActions>({} as AppActions, {
      get: (_t, key) =>
        key === "setProvF"
          ? (_id: string, _k: string, e: { target: { value: string } }) => setName(e.target.value)
          : () => vi.fn(),
    });
    return <VisionProvidersSection state={state} actions={actions} />;
  }

  it("keeps focus on the provider name input while typing", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByLabelText("Provider name");
    await user.click(input);
    await user.keyboard("abc");

    expect(screen.getByLabelText("Provider name")).toBe(input);
    expect(input).toHaveFocus();
    expect(input).toHaveValue("abc");
  });
});
