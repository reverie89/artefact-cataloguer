import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { EmbeddingProvidersSection } from "./EmbeddingProvidersSection";
import { CUSTOM_EMBEDDING_IMAGE_DEFAULT, CUSTOM_EMBEDDING_TEXT_DEFAULT } from "../../app/defaults";
import { embeddingProviderDraftFromSettings, initialState } from "../../app/state";
import type { AppState, EmbeddingProviderDraft } from "../../app/state";
import type { AppActions } from "../../app/actions";
import type { EmbeddingProvider } from "../../app/types";

// Proxy-backed no-op actions (ArtefactFileTab.test.tsx pattern).
function makeActions(): AppActions {
  return new Proxy<AppActions>({} as AppActions, {
    get: () => () => vi.fn(),
  });
}

function stateWith(providers: EmbeddingProvider[], draft?: EmbeddingProviderDraft, expanded = true): AppState {
  return {
    ...initialState,
    settings: { ...initialState.settings, embeddingProviders: providers },
    embProviderExpanded: Object.fromEntries(providers.map((p) => [p.id, expanded])),
    embProviderDraft: draft ?? null,
  };
}

afterEach(cleanup);

function provider(overrides: Partial<EmbeddingProvider> = {}): EmbeddingProvider {
  return {
    id: "e1", name: "Embeddings", baseUrl: "https://gw.example/v1/embeddings", apiKey: "k",
    model: "embed-1", apiFormat: "custom", connStatus: "untested",
    textTemplate: CUSTOM_EMBEDDING_TEXT_DEFAULT, imageTemplate: CUSTOM_EMBEDDING_IMAGE_DEFAULT,
    ...overrides,
  };
}

describe("EmbeddingProvidersSection custom API format", () => {
  it("swaps the model picker and Test Connection for typed requests", () => {
    render(<EmbeddingProvidersSection state={stateWith([provider()])} actions={makeActions()} />);

    // The model is typed, not picked, and no connection test is offered.
    expect(screen.getByPlaceholderText("model id")).toHaveValue("embed-1");
    expect(screen.queryByLabelText("Model")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Test Connection/i })).not.toBeInTheDocument();
    // Both request bodies, each with its own baseline picker.
    expect(screen.getByPlaceholderText('{"model": "{{model}}", "input": "{{input}}"}')).toHaveValue(CUSTOM_EMBEDDING_TEXT_DEFAULT);
    expect(screen.getByLabelText("Load text request template")).toBeInTheDocument();
    expect(screen.getByPlaceholderText('{"model": "{{model}}", "image": "{{image}}"}')).toHaveValue(CUSTOM_EMBEDDING_IMAGE_DEFAULT);
    expect(screen.getByLabelText("Load image request template")).toBeInTheDocument();
    // Bearer by default: no header-name input.
    expect(screen.getByText("Bearer")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("x-api-key")).not.toBeInTheDocument();
    // No test → the Status column is a dash (the model cell holds the model).
    expect(screen.getAllByText("—")).toHaveLength(1);
  });

  it("reveals the header-name input once a header is set", () => {
    render(<EmbeddingProvidersSection state={stateWith([provider({ authHeader: "x-api-key" })])} actions={makeActions()} />);

    expect(screen.getByPlaceholderText("x-api-key")).toHaveValue("x-api-key");
    expect(screen.getByText('Sent as "x-api-key: <API key>".')).toBeInTheDocument();
  });

  it("keeps the Test Connection flow and model picker for the listed formats", () => {
    render(
      <EmbeddingProvidersSection
        state={stateWith([provider({ apiFormat: "openai", modelOptions: ["embed-1"] })])}
        actions={makeActions()}
      />,
    );

    expect(screen.getByRole("button", { name: /Test Connection/i })).toBeInTheDocument();
    expect(screen.getByLabelText("Model")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("model id")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Load text request template")).not.toBeInTheDocument();
    expect(screen.queryByText("Auth Header")).not.toBeInTheDocument();
  });

  it("flags an edited request body as unsaved", () => {
    // Collapsed, so the row shows its name and badge rather than the editor.
    const fromSettings = embeddingProviderDraftFromSettings({ ...initialState.settings, embeddingProviders: [provider()] });
    const clean = render(<EmbeddingProvidersSection state={stateWith([provider()], fromSettings, false)} actions={makeActions()} />);
    expect(screen.queryByText("Unsaved")).not.toBeInTheDocument();
    clean.unmount();

    const draft: EmbeddingProviderDraft = {
      ...fromSettings,
      providers: [{ ...fromSettings.providers[0], imageTemplate: '{"images":["{{image}}"]}' }],
    };
    render(<EmbeddingProvidersSection state={stateWith([provider()], draft, false)} actions={makeActions()} />);
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
  });
});

describe("EmbeddingProvidersSection name field", () => {
  // Mirrors useActions: a fresh actions object on every render, with a rename
  // that writes back into the state the section renders from.
  function Harness() {
    const [name, setName] = useState("");
    const actions = new Proxy<AppActions>({} as AppActions, {
      get: (_t, key) =>
        key === "setEmbProvF"
          ? (_id: string, _k: string, e: { target: { value: string } }) => setName(e.target.value)
          : () => vi.fn(),
    });
    return <EmbeddingProvidersSection state={stateWith([provider({ name })])} actions={actions} />;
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
