import { Eye, EyeOff, Loader2, Wifi } from "lucide-react";
import type { AppActions } from "../../app/actions";
import { CUSTOM_MESSAGE_TEMPLATES, CUSTOM_TOKENS_HINT } from "../../app/defaults";
import type { ProviderDraft } from "../../app/state";
import type { ApiFormat, CustomBodyKind, ThinkingEffort } from "../../app/types";
import { providerEndpoints } from "../../lib/ai";
import { CardActions } from "./CardActions";
import { CustomAuthHeaderField, JsonTemplateField } from "./CustomRequestFields";
import { CustomFormFieldsEditor } from "./CustomFormFieldsEditor";
import { Field, FieldSelect, FieldSelectOption, RequestsPerMinuteField, Segmented } from "./FormControls";
import { ConnectionStatus, type TestStatus } from "./ProviderStatus";
import type { SaveState } from "./SaveActions.types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface Props {
  entry: ProviderDraft["providers"][number];
  testStatus: TestStatus;
  testError?: string;
  showKey: boolean;
  dirty: boolean;
  cardStatus: SaveState;
  cardError?: string;
  actions: AppActions;
}

/** The Thinking Segmented options: "off" plus every effort level. `"off"` maps
 *  to `null` (no thinking fields sent) at the action boundary. */
const THINKING_OPTIONS: { value: "off" | ThinkingEffort; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

/** The custom format's Body Segmented options: the JSON message template or
 *  the multipart form. */
const BODY_KIND_OPTIONS: { value: CustomBodyKind; label: string }[] = [
  { value: "json", label: "JSON" },
  { value: "multipart", label: "Form (multipart)" },
];

/** The expanded body of a vision-provider card, inside the card-list's
 *  recessed panel. Custom gateways have no model concept and no connection
 *  test: the base URL is the full request URL, and the Test Connection
 *  button and Thinking control (no effort parameter in the contract) are
 *  hidden. */
export function VisionProviderEditor({ entry, testStatus, testError, showKey, dirty, cardStatus, cardError, actions }: Props) {
  const id = entry.id;
  const isCustom = entry.apiFormat === "custom";
  // The model dropdown is only meaningful after a successful connection, which
  // is what populates `modelOptions`. Before that, show a muted hint so the user
  // understands the dependency.
  const modelOptions = entry.modelOptions.includes(entry.model) || !entry.model ? entry.modelOptions : [entry.model, ...entry.modelOptions];
  const modelsReady = modelOptions.length > 0;

  return (
    <>
      <Field
        label="Base URL"
        desc={isCustom
          ? "The full request URL for this provider, sent as-is (trailing slash trimmed) — any gateway path works."
          : "The API root URL for this provider, without a trailing path."}
        hint={entry.baseUrl.trim() ? (
          <>POST <code className="text-foreground">{providerEndpoints(entry).completions}</code></>
        ) : undefined}
      >
        <Input
          value={entry.baseUrl}
          onChange={(e) => actions.setProvF(id, "baseUrl", e)}
          placeholder={isCustom ? "https://gateway.example" : "https://api.openai.com/v1"}
        />
      </Field>

      <FieldSelect
        label="API Format"
        value={entry.apiFormat}
        onChange={(v) => actions.setProvApiFormat(id, v as ApiFormat)}
        desc="Determines the auth scheme and endpoint paths."
      >
        <FieldSelectOption value="openai">OpenAI</FieldSelectOption>
        <FieldSelectOption value="anthropic">Anthropic</FieldSelectOption>
        <FieldSelectOption value="gemini">Gemini</FieldSelectOption>
        <FieldSelectOption value="custom">Custom</FieldSelectOption>
      </FieldSelect>

      {isCustom && (
        <CustomAuthHeaderField
          value={entry.authHeader}
          onChange={(header) => actions.setProvAuthHeader(id, header)}
        />
      )}

      <Field label="API Key" desc="Sent with each request to authenticate — stored locally, never shared.">
        <div className="flex gap-1.5">
          <Input type={showKey ? "text" : "password"} value={entry.apiKey} onChange={(e) => actions.setProvF(id, "apiKey", e)} placeholder="sk-…" />
          <Button
            onClick={actions.toggleProvKey}
            variant="outline"
            size="icon"
            title={showKey ? "Hide key" : "Reveal key"}
            className="h-9"
          >
            {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </Button>
        </div>
      </Field>

      {isCustom && (
        <Field
          label="Body"
          desc={entry.bodyKind === "multipart"
            ? "Sent as multipart/form-data — authored as the form fields below."
            : "Sent as a JSON request body — authored as the message format below."}
        >
          <Segmented
            options={BODY_KIND_OPTIONS}
            value={entry.bodyKind}
            onChange={(v) => actions.setProvBodyKind(id, v as CustomBodyKind)}
          />
        </Field>
      )}

      {isCustom && entry.bodyKind !== "multipart" && (
        <JsonTemplateField
          picker="above"
          pickerLabel="message template"
          label="Message (JSON)"
          value={entry.bodyTemplate}
          onChange={(body) => actions.setProvBodyTemplate(id, body)}
          templates={CUSTOM_MESSAGE_TEMPLATES}
          placeholder={'{"input": "{{input}}"}'}
          desc={`The JSON body sent to the gateway. ${CUSTOM_TOKENS_HINT}`}
        />
      )}

      {isCustom && entry.bodyKind === "multipart" && (
        <CustomFormFieldsEditor
          fields={entry.formFields}
          onChange={(fields) => actions.setProvFormFields(id, fields)}
        />
      )}

      {!isCustom && (
        <div className="flex items-center justify-start gap-2.5">
          <Button onClick={() => void actions.testConn(id)} variant="secondary" size="sm">
            {testStatus === "testing" ? <Loader2 className="size-3 animate-spin" /> : <Wifi className="size-3" />}
            <span>{testStatus === "testing" ? "Testing…" : "Test Connection"}</span>
          </Button>
          <ConnectionStatus status={testStatus} error={testError} />
        </div>
      )}

      {!isCustom && (
        <FieldSelect
          label="Model"
          value={entry.model}
          onChange={(v) => actions.setProvModel(id, v)}
          disabled={!modelsReady}
          ariaLabel="Model"
          desc="The model used for cataloguing requests, populated by Test Connection."
          placeholder={modelsReady ? (entry.model ? undefined : "Select a model…") : "Available after Test Connection"}
        >
          {modelOptions.map((m) => (
            <FieldSelectOption key={m} value={m}>{m}</FieldSelectOption>
          ))}
        </FieldSelect>
      )}

      {!isCustom && (
        <Field
          label="Thinking"
          desc="Ask reasoning-capable models to think before answering. Off sends nothing — the provider's default applies, and some models (e.g. GLM-5.3) always think."
        >
          <Segmented
            options={THINKING_OPTIONS}
            value={entry.thinking ?? "off"}
            onChange={(v) => {
              const picked = THINKING_OPTIONS.find((o) => o.value === v)?.value;
              actions.setProvThinking(id, !picked || picked === "off" ? null : picked);
            }}
          />
        </Field>
      )}

      {/* Per-row actions: Delete/Discard/Save target only this provider.
          Delete persists immediately (after its confirm); Discard/Save
          operate on this row's content alone. */}
      <RequestsPerMinuteField value={entry.requestsPerMinute} onChange={(text) => actions.setProvRequestsPerMinute(id, text)} />

      <CardActions
        dirty={dirty}
        status={cardStatus}
        errorMessage={cardError}
        onSave={() => void actions.saveProvCard(id)}
        onDiscard={() => void actions.discardProvCard(id)}
        onDelete={() => void actions.deleteProv(id)}
        deleteLabel="Delete Provider"
      />
    </>
  );
}
