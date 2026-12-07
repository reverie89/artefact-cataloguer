import { Cpu, FileText, Shield } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { InfoCard } from "@/components/common/InfoCard";
import { SectionLabel } from "@/components/common/SectionLabel";

const STEPS: { n: number; title: string; body: string }[] = [
  { n: 1, title: "Upload", body: "Drop one or more artefact spreadsheets (.xlsx). Each row is one artefact. Configure required columns in the Artefact File tab." },
  { n: 2, title: "Configure", body: "Add a vision provider in Model Providers and mark it active. Set up cataloguing fields and write prompt instructions. Attach vocabulary lists to controlled-vocabulary fields for consistent terminology." },
  { n: 3, title: "Catalogue", body: "Each artefact is catalogued through a three-step pipeline (artefact analysis → embedding → validation). Open-ended fields are answered directly; controlled-vocabulary fields carry a cosine similarity score." },
  { n: 4, title: "Review", body: "Each catalogue field shows a combined dropdown: AI suggestions first (ranked by similarity), then vocabulary list terms. Select a value, search, or type a custom entry. You make the final call." },
  { n: 5, title: "Export", body: "Download the completed catalogue as an .xlsx file. Pick which artefact-file columns to include in the Artefact File tab (default all on); they export as leading columns, followed by the catalogue fields, with images embedded per row." },
];

export function AboutTab() {
  return (
    <div className="flex flex-col gap-2.5">
      <InfoCard className="gap-1.5">
        <div className="text-3xl font-semibold tracking-tight">Artefact Cataloguer</div>
        <SectionLabel>AI-assisted Museum Cataloguing</SectionLabel>
      </InfoCard>

      <InfoCard className="gap-2.5">
        <SectionLabel>How To Use</SectionLabel>
        {STEPS.map((s, i) => (
          <div
            key={s.n}
            className={i < STEPS.length - 1 ? "border-border/60 flex gap-3.5 border-b pb-2.5" : "flex gap-3.5"}
          >
            <Badge className="flex size-[22px] shrink-0 items-center justify-center rounded-full p-0 text-[13px] font-bold">
              {s.n}
            </Badge>
            <div>
              <div className="mb-0.5 text-[15px] font-semibold">{s.title}</div>
              <div className="text-muted-foreground text-[13px] leading-relaxed">{s.body}</div>
            </div>
          </div>
        ))}
      </InfoCard>

      <div className="grid grid-cols-2 gap-2.5">
        <InfoCard className="gap-1.5">
          <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold"><Cpu className="size-3.5" /><span>AI-powered</span></div>
          <div className="text-muted-foreground text-[13px] leading-relaxed">
            Connects to OpenAI-compatible, Anthropic, Gemini or custom endpoints. Requests are made from the app process on your machine; your API key is stored in a local .env file beside the settings file (never inside it) and is never sent anywhere except your configured endpoint.
          </div>
        </InfoCard>
        <InfoCard className="gap-1.5">
          <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold"><Shield className="size-3.5" /><span>Data privacy</span></div>
          <div className="text-muted-foreground text-[13px] leading-relaxed">
            All settings stay in a single file beside the app; keys live in a separate .env file next to it. Only the artefact data you actively submit is sent to your configured AI endpoint.
          </div>
        </InfoCard>
      </div>

      <InfoCard className="flex-row items-center gap-2.5 text-[13px] text-muted-foreground">
        <FileText className="size-4 text-primary" />
        <span>Embedded spreadsheet images are extracted beside the app and cleared on restart.</span>
      </InfoCard>
    </div>);
}
