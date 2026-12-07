# Cataloguing pipeline

This file is the canonical home of the catalogue pipeline's complete,
normative shape: the mermaid diagram below is the contract the Rust and
renderer sides implement. A change to the pipeline updates this diagram
first, then the stage→code table in [`architecture.md`](architecture.md).
The worked mock walkthrough lives in the root
[`README.md`](../../README.md) ("Cataloguing pipeline"); command-level
behaviour is [`commands.md`](commands.md).

## The complete, normative shape

```mermaid
flowchart TD
    subgraph PREP["Stage 0 — Prep inputs"]
        XLSX[".xlsx file"]
        XLSX --> IMGPARSE{"Sheet has the<br/>image column's header?"}
        IMGPARSE -->|"no"| IMGERR["Import rejected:<br/>named error naming the header"]
        IMGPARSE -->|"yes"| IMG["Embedded drawings<br/>extracted via fflate → disk<br/>(row.imagePath)<br/>(image column = role designation,<br/>header freely named)"]
        XLSX --> COLS["Configured columns sent to AI<br/>(image column excluded from record)"]
        SP["System prompt<br/>(persona only — the XML reply<br/>contract is appended by Rust)"]
        AF["Artefact File tab<br/>per-column guidance"]
        CF["Cataloguing Fields tab<br/>per-field guidance + type<br/>+ distinct components (0 = unlimited)<br/>+ net/shortlist overrides (blank = global)<br/>+ Partition Prompt (the judge's preamble)"]
        SP --> PROMPT
        AF --> PROMPT
        CF --> PROMPT
        COLS --> PROMPT["Unified prompt text<br/>persona › column guidance › reply contract + field enumeration<br/>(image guidance from the image column's prompt,<br/>built-in fallback when empty) › artefact_file block"]
        IMG --> IMGDATA["Image bytes<br/>(read from disk, mime guessed)<br/>mandatory: a row without one hard-fails"]
    end

    PROMPT --> VISION
    IMGDATA --> VISION
    subgraph S1["Stage 1 — Artefact analysis"]
        VISION["do_completion · Artefact Analysis<br/>image content block + unified prompt text<br/>(runs concurrently with the partition judge)"]
        VISION --> UP["UnifiedParse<br/>· extractions (per vocab field;<br/>multi-component fields enumerate components)<br/>· open_values (per open field)"]
    end

    UP -->|"open field"| OPENRES["Take value verbatim<br/>control chars stripped (newlines/tabs kept)<br/>capped at 20,000 chars · warning on truncation<br/>similarity = none"]
    UP -->|"vocab field"| PARTDEC
    PARTDEC{"multi-component<br/>vocab field?"}
    CF --> PART
    PARTDEC -->|"yes"| PART["Partition call (the judge)<br/>runs concurrently with artefact analysis<br/>preamble = Cataloguing Fields' Partition Prompt<br/>names each field's distinct components<br/>per-field definition = the field's prompt text<br/>quota-free · artefact record included"]
    PARTDEC -->|"failure"| SPLIT["Fallback: split the extraction<br/>on semicolons"]
    PART --> EMB
    SPLIT --> EMB

    subgraph S2["Stage 2 · Embedding + retrieval (no LLM)"]
        EMB["ONE batched embed_texts<br/>(paced; 429/5xx: backoff retry)<br/>over every component text<br/>→ 1 vector per component"]
        IMGDATA --> IMGEMB["embed_image always<br/>(429/5xx/network: paced + backoff retry,<br/>then hard-fail row)"]
        EMB --> SEARCH
        IMGEMB --> SEARCH
        SEARCH["search_similar per component per source<br/>+ image vector once per unique source<br/>LanceDB cosine · top net_count<br/>(per-field override or global, default 50)"]
        SEARCH --> FUSE["fuse_by_max_cosine<br/>merge across sources + text/image"]
        FUSE --> NET["Per-component candidate groups<br/>FULL net per component<br/>(candidates carry term + embed_text context)<br/>alternates/UI slice to shortlist_count"]
    end

    NET --> VALDEC{"has candidates?"}
    VALDEC -->|"no"| EMPTY["Field stays empty<br/>+ warning: no candidate in the source"]
    VALDEC -->|"yes"| VALIDATE
    subgraph S3["Stage 3 — Validation"]
        VALIDATE["do_completion · Vocab Validation<br/>every component group + its full candidate net<br/>terms + definition/synonym context<br/>pick ≤ 1 term per group"]
        VALIDATE --> PICKS["Validated picks → best-group assignment<br/>→ same-kind collapse (logged)<br/>→ max_components cut (logged)<br/>→ ≥ 0.90 near-duplicate gate (logged)"]
    end

    EMPTY --> RESULT
    PICKS --> RESULT
    OPENRES --> RESULT
    RESULT["CatalogueResult<br/>fieldResults: field → suggestions[ ]<br/>picked (recorded) + alternates (swap choices)"]
```

## Notes

The facts here have no other canonical home; the rest of the pipeline is
owned by [`architecture.md`](architecture.md) (stage → code),
[`commands.md`](commands.md) (command behaviour, cancellation, soft
warnings), [`../manual/manual.md`](../manual/manual.md) (the user-facing
flow) and README's walkthrough table (the worked example).

- **XML reply contract.** Artefact analysis answers every field in one XML
  response: one `<image_description>`, one `<extraction field="…">` per
  controlled-vocab field, one `<open_field field="…">` per open field. The
  contract (the "Reply with one …" instruction + the ordered tag enumeration)
  is Rust-owned in `build_unified_prompt` — its single canonical home — and
  the System Prompt carries only the persona, so an edit there cannot break
  response parsing. The `<image_description>` guidance comes from the image
  column's prompt instruction (seeded by `_DEF_IMAGE_COLUMN_PROMPT`,
  built-in fallback when empty); the `<artefact_file>` record is
  Rust-appended at runtime and delivered as XML for format consistency; the
  System Prompt is Override-gated and previewable.
- **Example-free by design.** The hardcoded guidance in all three calls
  carries no worked examples — worked examples bias the model toward the
  example domains.
- **Caps never reach the model.** A field's Distinct-components number is a
  Rust-side cap applied after validation and appears in no prompt, so there
  is nothing to pad to; every collapse and cut is logged.
- **Component merge.** Components ≥ 0.90 mutual cosine in embedding space
  merge before searching, first kept.
- **Similarity.** Picks carry their step-3b cosine; when validation
  overrides a poor match, the pick keeps the weak match's low cosine. Open
  fields carry no similarity.
- **No thesaurus tiebreak.** Candidate ranking is the embedding's alone;
  final selection is validation's.
- **Optional prompts.** An empty per-column or per-field prompt is omitted
  from the assembled prompt, not emitted as a blank line.
