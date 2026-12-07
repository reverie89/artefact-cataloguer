import { flexRender } from "@tanstack/react-table";
import { X } from "lucide-react";
import { CUSTOM_TOKENS_HINT } from "../../app/defaults";
import type { ProviderFormField } from "../../app/types";
import { useRowTable, createRowColumnHelper } from "../../hooks/useRowTable";
import { rowShade } from "../../lib/rowShade";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { Field, Segmented } from "./FormControls";
import { AddButton } from "@/components/common/AddButton";
import { cn } from "@/lib/utils";

/** The form-row type Segmented options: text rows carry tokens (or literal
 *  values); file rows carry the artefact image as a binary part (no value). */
const FIELD_TYPE_OPTIONS: { value: "text" | "file"; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "file", label: "File" },
];

const formColumn = createRowColumnHelper<ProviderFormField>();

interface Props {
  fields: ProviderFormField[];
  onChange: (fields: ProviderFormField[]) => void;
}

/** Postman-style form-data editor for a custom provider's multipart body: one
 *  key + Text/File row per form field, sent in list order. */
export function CustomFormFieldsEditor({ fields, onChange }: Props) {
  const update = (i: number, patch: Partial<ProviderFormField>) =>
    onChange(fields.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const remove = (i: number) => onChange(fields.filter((_, j) => j !== i));
  const add = () => onChange([...fields, { key: "", type: "text", value: "" }]);

  // Rows are positional: a field's identity is its place in the list, which
  // is also its place on the wire.
  const table = useRowTable({
    data: fields,
    getRowId: (_field, index) => String(index),
    columns: formColumn.columns([
      formColumn.accessor("key", {
        cell: ({ row }) => (
          <Input
            value={row.original.key}
            onChange={(e) => update(row.index, { key: e.target.value })}
            placeholder="name"
            aria-label="Field name"
            className="h-8 min-w-0"
          />
        ),
      }),
      formColumn.accessor("type", {
        cell: ({ row }) => (
          <Segmented
            options={FIELD_TYPE_OPTIONS}
            value={row.original.type}
            onChange={(v) => update(row.index, { type: v as "text" | "file" })}
          />
        ),
      }),
      formColumn.display({
        id: "value",
        cell: ({ row }) =>
          row.original.type === "text" ? (
            <Input
              value={row.original.value ?? ""}
              onChange={(e) => update(row.index, { value: e.target.value })}
              placeholder="value"
              aria-label="Field value"
              className="h-8 min-w-0"
            />
          ) : (
            <span className="text-muted-foreground block truncate text-sm">the artefact image</span>
          ),
      }),
      formColumn.display({
        id: "remove",
        cell: ({ row }) => (
          <Button
            onClick={() => remove(row.index)}
            variant="outline"
            size="icon"
            title={`Remove field ${row.original.key || `#${row.index + 1}`}`}
            className="size-8"
          >
            <X className="size-3.5" />
          </Button>
        ),
      }),
    ]),
  });

  return (
    <Field
      label="Form fields"
      desc={`File fields send the artefact image as a file part. ${CUSTOM_TOKENS_HINT}`}
    >
      <div className="flex flex-col gap-1.5">
        <Table className="w-full">
          <TableBody>
            {table.getRowModel().rows.map((row) => (
              <TableRow key={row.id} className={rowShade(row.index)}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id} className={cn("px-1 py-0.5", cell.column.id === "remove" && "w-12 pr-1")}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <AddButton fit label="Add field" onClick={add} />
      </div>
    </Field>
  );
}
