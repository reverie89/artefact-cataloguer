import { AlertTriangle, Eye, EyeOff, Loader2, Wifi } from "lucide-react";
import type { AppActions } from "../../app/actions";
import { CUSTOM_EMBEDDING_IMAGE_TEMPLATES, CUSTOM_EMBEDDING_TEXT_TEMPLATES } from "../../app/defaults";
import type { EmbeddingProviderDraft } from "../../app/state";
import type { EmbeddingApiFormat } from "../../app/types";
import { embeddingModelOptions, embeddingProviderEndpoints, selectedModelLacksImageInput } from "../../lib/ai";
import { CardActions } from "./CardActions";
import { CustomAuthHeaderField, JsonTemplateField } from "./CustomRequestFields";
import { Field, FieldInput, FieldSelect, FieldSelectOption, RequestsPerMinuteField } from "./FormControls";
import { ConnectionStatus, type TestStatus } from "./ProviderStatus";
import type { SaveState } from "./SaveActions.types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface Props {
  entry: EmbeddingProviderDraft["providers"][number];
  testStatus: TestStatus;
  testError?: string;
  showKey: boolean;
  dirty: boolean;
  cardStatus: SaveState;
  cardError?: string;
  actions: AppActions;
}

/** The expanded body of an embedding-provider card, inside the card-list's
 *  recessed panel. Custom gateways have no model listing and no connection
 *  test: the model is typed and both request bodies are the user's, so the
 *  Test Connection block gives way to them. */
export function EmbeddingProviderEditor({ entry, testStatus, testError, showKey, dirty, cardStatus, cardError, actions }: Props) {
  const id = entry.id;
  const isCustom = entry.apiFormat === "custom";
  // Strict image-capable filter (empty stays empty — see embeddingModelOptions),
  // then keep a drifted saved model visible so the warning below can explain it.
  const usable = embeddingModelOptions(entry.modelOptions, entry.imageInputModels);
  const modelOptions = usable.includes(entry.model) || !entry.model ? usable : [entry.model, ...usable];
  const modelsReady = modelOptions.length > 0;
  const noImageCapable = entry.imageInputModels !== null && usable.length === 0;
  const lacksImageInput = selectedModelLacksImageInput(entry.model, entry.imageInputModels);
  const modelWarning = noImageCapable || lacksImageInput ? (
    <span className="flex items-start gap-1.5 text-warning">
      <AlertTriangle className="mt-0.5 size-3 shrink-0" />
      <span>
        {noImageCapable
          ? "Connected, but none of this provider's embedding models accepts image input, which processing requires — point this provider at an image-capable endpoint or add one."
          : "This model advertises text-only input — it can't embed the artefact image, so processing will fail. Pick a model with image input."}
      </span>
    </span>
  ) : undefined;

  return (
    <>
      <Field
        label="Base URL"
        desc={isCustom
          ? "The full request URL for this provider, sent as-is (trailing slash trimmed) — both the text and the image request post here."
          : "The full embeddings endpoint for this provider — requests are posted here directly, so it must include any provider-specific path (e.g. /embeddings, /embed). /models is appended only to look up available models; if the provider doesn't serve models there, the API root's /models is tried instead and filtered to embedding models."}
        hint={entry.baseUrl.trim() ? (
          <>POST <code className="text-foreground">{embeddingProviderEndpoints(entry).embeddings}</code></>
        ) : undefined}
      >
        <Input value={entry.baseUrl} onChange={(e) => actions.setEmbProvF(id, "baseUrl", e)} placeholder="https://api.openai.com/v1/embeddings" />
      </Field>

      <FieldSelect
        label="API Format"
        value={entry.apiFormat}
        onChange={(v) => actions.setEmbProvApiFormat(id, v as EmbeddingApiFormat)}
        hint="Anthropic has no embeddings API. Custom speaks to any gateway through the request bodies you author below."
      >
        <FieldSelectOption value="openai">OpenAI</FieldSelectOption>
        <FieldSelectOption value="gemini">Gemini</FieldSelectOption>
        <FieldSelectOption value="custom">Custom</FieldSelectOption>
      </FieldSelect>

      {isCustom && (
        <CustomAuthHeaderField
          value={entry.authHeader}
          onChange={(header) => actions.setEmbProvAuthHeader(id, header)}
        />
      )}

      <Field label="API Key">
        <div className="flex gap-1.5">
          <Input type={showKey ? "text" : "password"} value={entry.apiKey} onChange={(e) => actions.setEmbProvF(id, "apiKey", e)} placeholder="sk-…" />
          <Button
            onClick={actions.toggleEmbProvKey}
            variant="outline"
            size="icon"
            title={showKey ? "Hide key" : "Reveal key"}
            className="h-9"
          >
            {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </Button>
        </div>
      </Field>

      {isCustom ? (
        <>
          <FieldInput
            label="Model"
            value={entry.model}
            onChange={(e) => actions.setEmbProvModel(id, e.target.value)}
            placeholder="model id"
            desc="Goes into {{model}} in both request bodies. Changing it marks vocabulary syncs stale — re-sync sources after switching."
          />
          <JsonTemplateField
            picker="beside"
            pickerLabel="text request template"
            label="Text request (JSON)"
            value={entry.textTemplate}
            onChange={(body) => actions.setEmbProvTextTemplate(id, body)}
            templates={CUSTOM_EMBEDDING_TEXT_TEMPLATES}
            placeholder={'{"model": "{{model}}", "input": "{{input}}"}'}
            desc="The JSON body sent for a batch of vocabulary texts. {{input}} must be the whole value of one string — it becomes the batch as a JSON array."
          />
          <JsonTemplateField
            picker="beside"
            pickerLabel="image request template"
            label="Image request (JSON)"
            value={entry.imageTemplate}
            onChange={(body) => actions.setEmbProvImageTemplate(id, body)}
            templates={CUSTOM_EMBEDDING_IMAGE_TEMPLATES}
            placeholder={'{"model": "{{model}}", "image": "{{image}}"}'}
            desc="The JSON body sent for the artefact image. {{image}} is the image as raw base64; {{mime}} carries its mime type."
          />
        </>
      ) : (
        <>
          <div className="flex items-center justify-start gap-2.5">
            <Button onClick={() => void actions.testEmbConn(id)} variant="secondary" size="sm">
              {testStatus === "testing" ? <Loader2 className="size-3 animate-spin" /> : <Wifi className="size-3" />}
              <span>{testStatus === "testing" ? "Testing…" : "Test Connection"}</span>
            </Button>
            <ConnectionStatus status={testStatus} error={testError} />
          </div>

          <FieldSelect
            label="Model"
            value={entry.model}
            onChange={(v) => actions.setEmbProvModel(id, v)}
            disabled={!modelsReady}
            ariaLabel="Model"
            hint={modelWarning}
            placeholder={
              modelsReady
                ? entry.model ? undefined : "Select a model…"
                : noImageCapable ? "No image-capable embedding models" : "Available after Test Connection"
            }
          >
            {modelOptions.map((m) => (
              <FieldSelectOption key={m} value={m}>{m}</FieldSelectOption>
            ))}
          </FieldSelect>
        </>
      )}

      <RequestsPerMinuteField value={entry.requestsPerMinute} onChange={(text) => actions.setEmbProvRequestsPerMinute(id, text)} />

      <CardActions
        dirty={dirty}
        status={cardStatus}
        errorMessage={cardError}
        onSave={() => void actions.saveEmbProvCard(id)}
        onDiscard={() => actions.discardEmbProvCard(id)}
        onDelete={() => void actions.deleteEmbProv(id)}
        deleteLabel="Delete Provider"
      />
    </>
  );
}
