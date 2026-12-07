import type { AppActions } from "../../app/actions";
import type { AppState } from "../../app/state";
import { VisionProvidersSection } from "./VisionProvidersSection";
import { EmbeddingProvidersSection } from "./EmbeddingProvidersSection";

interface Props {
  state: AppState;
  actions: AppActions;
}

/** Host for the "Model Providers" tab. The tab covers two distinct provider
 *  kinds — vision (chat) models and embedding models — each rendered as its own
 *  section so the per-kind UIs and drafts stay independent. The end-to-end
 *  pipeline diagram lives in `docs/architecture/pipeline.md` rather than
 *  in-app; see docs/plans/plans.md for the rule that keeps it in sync. */
export function ModelProvidersTab({ state, actions }: Props) {
  return (
    <div className="flex flex-col gap-2.5">
      <VisionProvidersSection state={state} actions={actions} />
      <EmbeddingProvidersSection state={state} actions={actions} />
    </div>
  );
}
