// The custom-provider request fields shared by the vision and embedding
// cards: how the API key is sent, and a user-authored JSON body with a
// baseline-template picker.

import type { ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { FieldActionSelect, Field, FieldSelect, FieldSelectOption, FieldTextarea, Segmented } from "./FormControls";

/** The custom format's Auth Header Segmented options. "Bearer" maps to "" (the
 *  standard `Authorization: Bearer` header); "Custom" reveals a header-name
 *  input seeded with the reference `x-api-key`. */
const AUTH_HEADER_OPTIONS: { value: "bearer" | "custom"; label: string }[] = [
  { value: "bearer", label: "Bearer" },
  { value: "custom", label: "Custom" },
];

interface CustomAuthHeaderFieldProps {
  /** Header name carrying the API key; empty means Bearer. */
  value: string;
  onChange: (header: string) => void;
}

export function CustomAuthHeaderField({ value, onChange }: CustomAuthHeaderFieldProps) {
  return (
    <Field
      label="Auth Header"
      desc={value
        ? `Sent as "${value}: <API key>".`
        : 'Sent as "Authorization: Bearer <API key>".'}
    >
      <Segmented
        options={AUTH_HEADER_OPTIONS}
        value={value ? "custom" : "bearer"}
        onChange={(v) => onChange(v === "custom" ? (value || "x-api-key") : "")}
      />
      {value ? (
        <Input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="x-api-key"
          aria-label="Auth header name"
          className="mt-1.5"
        />
      ) : null}
    </Field>
  );
}

interface JsonTemplateFieldProps {
  label: string;
  desc: ReactNode;
  value: string;
  onChange: (body: string) => void;
  /** Baseline bodies the picker can load. */
  templates: { label: string; body: string }[];
  placeholder: string;
  /** What the picker loads, for its accessible name (e.g. "message template"). */
  pickerLabel: string;
  /** Where the picker sits: on its own row above the editor, or compact in
   *  the label row — the latter for cards that stack several templates. */
  picker: "above" | "beside";
}

export function JsonTemplateField({ label, desc, value, onChange, templates, placeholder, pickerLabel, picker }: JsonTemplateFieldProps) {
  const options = templates.map((t) => (
    <FieldSelectOption key={t.label} value={t.body}>{t.label}</FieldSelectOption>
  ));
  if (picker === "beside") {
    return (
      <FieldTextarea
        label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        rows={3}
        desc={desc}
        action={
          <FieldActionSelect
            ariaLabel={`Load ${pickerLabel}`}
            title="Replaces the body with a working baseline to modify"
            placeholder="Load template…"
            value=""
            onChange={onChange}
          >
            {options}
          </FieldActionSelect>
        }
      />
    );
  }
  return (
    <>
      <FieldSelect
        label="Load template"
        value=""
        onChange={onChange}
        ariaLabel="Load template"
        placeholder="Load a template…"
        desc="Replaces the body below with a working baseline to modify."
      >
        {options}
      </FieldSelect>
      <FieldTextarea
        label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        rows={3}
        desc={desc}
      />
    </>
  );
}
