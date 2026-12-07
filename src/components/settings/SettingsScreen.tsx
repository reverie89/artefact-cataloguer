import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import type { AppActions } from "../../app/actions";
import type { AppState } from "../../app/state";
import type { SettingsTab } from "../../app/types";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { openReleasesPage } from "../../lib/updateCheck";
import { CataloguingFieldsTab } from "./CataloguingFieldsTab";
import { VocabTab } from "./VocabTab";
import { ModelProvidersTab } from "./ModelProvidersTab";
import { ArtefactFileTab } from "./ArtefactFileTab";
import { AboutTab } from "./AboutTab";

interface Props {
  state: AppState;
  actions: AppActions;
  /** True once a newer GitHub release is known (persisted flag or a fresh
   *  startup check): shows the clickable badge left of the version number. */
  updateAvailable: boolean;
}

const TABS: { key: SettingsTab; label: string }[] = [
  { key: "about", label: "About" },
  { key: "artefactFile", label: "Artefact File" },
  { key: "fields", label: "Cataloguing Fields" },
  { key: "vocab", label: "Vocabulary Lists" },
  { key: "modelProviders", label: "Model Providers" },
];

export function SettingsScreen({ state, actions, updateAvailable }: Props) {
  const tab = state.settingsTab;
  // Bundle version from tauri.conf.json, read at runtime. Outside the Tauri
  // runtime (browser dev) it stays null and the slot renders nothing.
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    getVersion().then(setVersion).catch(() => undefined);
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="bg-card border-b flex items-center gap-2 overflow-x-auto px-5">
        <Tabs value={tab} onValueChange={(v) => actions.setTab(v as SettingsTab)}>
          <TabsList>
            {TABS.map((t) => (
              <TabsTrigger key={t.key} value={t.key}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex-1" />
        {version && (
          <div className="flex shrink-0 items-center gap-2 py-2">
            {updateAvailable && (
              // Opens the fixed GitHub releases page (Rust-side); the badge
              // stays until the installed version catches up with the flag.
              <Badge
                variant="default"
                className="cursor-pointer"
                onClick={() => void openReleasesPage().catch(() => undefined)}
              >
                Update available
              </Badge>
            )}
            <span className="text-muted-foreground text-xs">v{version}</span>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-5">
        {tab === "fields" && <CataloguingFieldsTab state={state} actions={actions} />}
        {tab === "vocab" && <VocabTab state={state} actions={actions} />}
        {tab === "modelProviders" && <ModelProvidersTab state={state} actions={actions} />}
        {tab === "artefactFile" && <ArtefactFileTab state={state} actions={actions} />}
        {tab === "about" && <AboutTab />}
      </div>
    </div>
  );
}
