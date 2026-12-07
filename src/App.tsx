import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { initialState, reducer } from "./app/state";
import { createCloseFlushHandler } from "./lib/closeFlush";
import { loadState, makeDebouncedSaver, type DebouncedSaver } from "./lib/store";
import { useActions } from "./app/actions";
import { TopBar } from "./components/main/TopBar";
import { MainScreen } from "./components/main/MainScreen";
import { SettingsScreen } from "./components/settings/SettingsScreen";
import { LogsViewer } from "./components/main/LogsViewer";
import { useConfirmDelete } from "./hooks/useConfirmDelete";
import { pushLog, type LogVerbose } from "./lib/logs";
import { checkForUpdate, updateIsNewer } from "./lib/updateCheck";

/** A cataloguing-pipeline stage emitted by Rust onto the "ac-logs" event.
 *  Carries artefact-analysis, partition and validation call stages from
 *  `ai.rs`. Each maps to one row in the Logs Viewer; `verbose` carries the
 *  redacted request/response envelope shown on row click. */
interface PipelineStageEvent {
  stage: string;
  /** Group id tying every stage of one call together, used to resolve earlier
   *  "busy" dots when a terminal stage lands. */
  jobGroup: string;
  /** Owning record's job id (`row-<uid>`) — the Logs Viewer's per-record
   *  grouping key; deliberately not the per-call `jobGroup`. */
  rowId?: string;
  label?: string;
  detail?: string;
  elapsedMs?: number;
  status: "ok" | "busy" | "fail";
  verbose?: LogVerbose;
}

/** Human label for the legacy artefact-analysis completion stages (postSent/jobFound/
 *  done/timeout/failed), used when Rust omits `label`. Embedding-stage emits
 *  always supply their own label, so they don't need an entry here. */
const ARTEFACT_ANALYSIS_STAGE_LABEL: Record<string, string> = {
  postSent: "Sent POST request, waiting for job ID",
  jobFound: "Job ID found, polling for response",
  done: "Response received",
  timeout: "Timeout",
  failed: "Request failed",
};

export default function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  // Whether a newer release is known (from the persisted flag or a fresh
  // check). Rendered as the Settings-header badge; the version itself never
  // travels with the flag, so it can't go stale on screen.
  const [updateAvailable, setUpdateAvailable] = useState(false);

  // Keep a ref so the saver and the queue drainer's getState() always read
  // the latest bundle. useLayoutEffect, not useEffect, so the mirror is in
  // place at commit: startQueue yields one microtask after a synchronous
  // dispatch (Retry's requeue) and must then scan the committed rows.
  const stateRef = useRef(state);

  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Stable saver facade over one lazily-created debounced saver: routine edits
  // coalesce via schedule(), structural vocab ops await flush(). Both read the
  // freshest bundle through `stateRef` rather than any render's snapshot.
  const saverRef = useRef<DebouncedSaver | null>(null);
  const scheduleSave = useCallback(() => {
    (saverRef.current ??= makeDebouncedSaver(() => stateRef.current)).schedule();
  }, []);
  const flushSave = useCallback((): Promise<void> => {
    const saver = (saverRef.current ??= makeDebouncedSaver(() => stateRef.current));
    return saver.flush();
  }, []);
  const persist = useMemo(() => ({ schedule: scheduleSave, flush: flushSave }), [scheduleSave, flushSave]);

  // Durability of settings on window close. The renderer owns every
  // settings.json write, and a save still in flight (e.g. a vocab sync's
  // completion write, issued when the badge flips) dies with the webview —
  // so the close must be intercepted while the webview is alive:
  // hold it, flush bounded by a timeout, then destroy. `pagehide` stays a
  // best-effort fallback for reloads, where interception isn't available;
  // the startup reconciliations backstop what neither can cover (hard
  // kills, closing mid-sync while a pass is still running).
  useEffect(() => {
    const onHide = () => void flushSave().catch(() => undefined);
    window.addEventListener("pagehide", onHide);
    let unlisten: UnlistenFn | undefined;
    let active = true;
    void (async () => {
      if (!("__TAURI_INTERNALS__" in window)) return;
      try {
        const off = await getCurrentWindow().onCloseRequested(
          createCloseFlushHandler({ flush: flushSave, destroy: () => getCurrentWindow().destroy() })
        );
        if (!active) off();
        else unlisten = off;
      } catch (e) {
        console.error("[artefact] close-requested flush registration failed:", e);
      }
    })();
    return () => {
      active = false;
      window.removeEventListener("pagehide", onHide);
      if (unlisten) unlisten();
    };
  }, [flushSave]);

  // Load persisted state beside the binary on first mount.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { settings, darkMode, zoom, sourceLabelW, imagePaneW } = await loadState();
      if (!cancelled) dispatch({ type: "INIT", settings, darkMode, zoom, sourceLabelW, imagePaneW });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Update check. The persisted knownLatestVersion answers the question
  // without the network: when it already exceeds the installed version the
  // badge comes up directly; only otherwise does the app ask GitHub once. A
  // found release is dispatched into settings (and scheduled for save) so the
  // next start skips the check. Failures stay silent — a failed check must
  // not disturb the UI. Reads through stateRef so it sees the freshly
  // hydrated settings, not this effect's mount-time snapshot.
  useEffect(() => {
    if (!state.loaded || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    void (async () => {
      try {
        const current = await getVersion();
        if (cancelled) return;
        if (updateIsNewer(stateRef.current.settings.knownLatestVersion, current)) {
          setUpdateAvailable(true);
          return;
        }
        const latest = await checkForUpdate();
        if (cancelled || !latest) return;
        dispatch({ type: "PATCH_SETTINGS", patch: (s) => ({ ...s, knownLatestVersion: latest }) });
        persist.schedule();
        setUpdateAvailable(true);
      } catch {
        // Silent: offline / GitHub unreachable leaves the UI unchanged.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [state.loaded, persist]);

  // Rust→frontend pipeline-stage bridge. `ai.rs` emits the artefact-analysis,
  // partition and validation call stages onto "ac-logs" (each call POSTs and
  // awaits its response inline). Forward each into the Logs Viewer stream so
  // the run transcript shows the live sub-flows that otherwise only surface
  // as a long busy dot; `rowId` carries the owning record for grouping.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let active = true;
    void (async () => {
      unlisten = await listen<PipelineStageEvent>("ac-logs", (ev) => {
        const e = ev.payload;
        pushLog({
          status: e.status,
          jobId: e.jobGroup,
          rowId: e.rowId,
          label: e.label ?? ARTEFACT_ANALYSIS_STAGE_LABEL[e.stage] ?? e.stage,
          detail: e.detail,
          elapsedMs: e.elapsedMs,
          verbose: e.verbose,
        });
      });
      if (!active && unlisten) unlisten();
    })();
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  // Apply the shadcn dark theme by toggling the `.dark` class on <html> —
  // the tokens resolve through it, so theme switching stays declarative
  // (no JS branching on theme when styling components).
  useEffect(() => {
    document.documentElement.classList.toggle("dark", state.darkMode);
  }, [state.darkMode]);

  // Apply the persisted Source Record column widths as CSS vars. The splitter
  // drags (actions.beginVarDrag) write the same vars live; this seeds them on
  // load and re-asserts after a drag's final dispatch.
  useEffect(() => {
    document.documentElement.style.setProperty("--src-label-w", state.sourceLabelW + "px");
    document.documentElement.style.setProperty("--img-pane-w", state.imagePaneW + "px");
  }, [state.sourceLabelW, state.imagePaneW]);

  const { confirmDelete, dialog } = useConfirmDelete();
  const actions = useActions(state, dispatch, persist, confirmDelete, () => stateRef.current);

  // Hold off the first meaningful paint until the persisted state has been
  // hydrated from disk. `loaded` is flipped by the INIT reducer once loadState()
  // resolves; without this gate, TopBar would briefly render from the empty
  // defaults (no active provider) and flash the "Enable AI in Settings first"
  // banner — disagreeing with the seeded/persisted provider the rest of the app
  // already knows about. The load IPC reads a small file and resolves quickly,
  // so a plain themed container is enough; no spinner text to flash.
  if (!state.loaded) {
    return <div className="h-screen bg-background" />;
  }

  return (
    <div
      className="flex h-screen flex-col overflow-hidden bg-background text-foreground font-sans"
      style={{ zoom: state.zoom }}
    >
      <TopBar state={state} actions={actions} />
      {state.screen === "main" ? (
        <MainScreen state={state} actions={actions} convertFileSrc={convertFileSrc} />
      ) : (
        <SettingsScreen state={state} actions={actions} updateAvailable={updateAvailable} />
      )}
      <LogsViewer
        open={state.logsOpen}
        onClose={() => actions.setLogsOpen(false)}
        rows={state.results}
        catalogueProgress={state.catalogueProgress}
        settings={state.settings}
        queueRunning={state.queueRunning}
      />
      {dialog}
    </div>
  );
}
