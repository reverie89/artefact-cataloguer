//! Prompt construction for the LLM calls: the unified artefact-analysis
//! prompt (persona preamble, per-column guidance, XML field enumeration,
//! `<artefact_file>` record), the partition judge's prompt (caller-supplied
//! preamble, per-field distinct components, quota-free), and the validation
//! prompt (per-component candidate groups + the fixed `<validated>` reply
//! contract), plus the record→XML rendering and escaping helpers they build on.

use serde_json::Value;
use std::collections::HashMap;

use super::types::{ArtefactColumnSpec, ComponentNet, FieldSpec, NetCandidate};

/// Collect every (column, value) pair from the record as strings. The record
/// is config-strict by the time it arrives: the frontend wrapper (`lib/ai.ts`
/// `recordForAI`) filters it down to the Artefact File columns with Include
/// for AI on, so every column here is meaningful and reaches the model
/// verbatim. The Image column never arrives here: the parser excludes it from
/// `record` (its bytes travel a separate fflate-extracted path into the image
/// content block).
fn record_pairs(record: &Value) -> Vec<(String, String)> {
    let Some(obj) = record.as_object() else {
        return Vec::new();
    };
    obj.iter()
        .map(|(k, v)| {
            let val = v
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| v.to_string());
            (k.clone(), val)
        })
        .collect()
}

/// Render the artefact record as XML: `<artefact_file><Col>value</Col>…</artefact_file>`.
/// Column names are sanitized to valid XML tag names (letters/digits/`_`/`-`/`.`,
/// must start with a letter or `_`), since spreadsheet headers can contain
/// spaces and punctuation (e.g. "Curator's notes"). Collisions after sanitization
/// are disambiguated with a numeric suffix so no column's value is silently lost.
fn record_xml(record: &Value) -> String {
    let pairs = record_pairs(record);
    if pairs.is_empty() {
        return "<artefact_file></artefact_file>".to_string();
    }
    let mut used: HashMap<String, ()> = HashMap::new();
    let mut lines = Vec::new();
    for (col, val) in pairs {
        let tag = sanitize_xml_tag(&col, &mut used);
        lines.push(format!("  <{tag}>{}</{tag}>", xml_escape_text(&val)));
    }
    format!("<artefact_file>\n{}\n</artefact_file>", lines.join("\n"))
}

/// Map an arbitrary column name to a valid XML tag name (start letter/`_`;
/// subsequent chars letter/digit/`-`/`.`/`_`). Whitespace runs collapse to `_`;
/// other disallowed chars are dropped. Empty results fall back to `col`. Each
/// produced tag is checked against `used` and suffixed to avoid collisions.
fn sanitize_xml_tag(col: &str, used: &mut HashMap<String, ()>) -> String {
    let mut out = String::new();
    for (i, ch) in col.trim().chars().enumerate() {
        let valid = ch.is_alphanumeric() || matches!(ch, '_' | '-' | '.');
        if i == 0 {
            if ch.is_alphabetic() || ch == '_' {
                out.push(ch);
            } else if valid {
                out.push('_');
                out.push(ch);
            } else if ch.is_whitespace() {
                out.push('_');
            }
            // else: drop leading punctuation
        } else if valid {
            out.push(ch);
        } else if ch.is_whitespace() {
            out.push('_');
        }
        // else: drop disallowed chars
    }
    if out.is_empty() {
        out = "col".to_string();
    }
    // Disambiguate collisions.
    let mut candidate = out.clone();
    let mut n = 2;
    while used.contains_key(&candidate) {
        candidate = format!("{out}_{n}");
        n += 1;
    }
    used.insert(candidate.clone(), ());
    candidate
}

/// Escape text for inclusion as XML element content (`&`, `<`, `>`).
pub(crate) fn xml_escape_text(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Escape text for a double-quoted XML attribute value. Element-content
/// escapes plus `"` and `'` (the XML spec requires quotes escaped inside
/// attribute values; we only emit double-quoted attrs, but escape both for
/// safety). Used wherever user-controlled text is interpolated into `attr="…"`
/// — e.g. `<extraction field="{name}">` — so a name containing `"` can't break
/// out of the attribute and corrupt the prompt's structure.
fn xml_escape_attr(s: &str) -> String {
    xml_escape_text(s)
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Fixed instruction appended to multi-component vocab fields' extraction
/// guidance (see `build_unified_prompt`). The extraction is the retrieval
/// text, so enumerating every distinct component (e.g. several materials) is
/// what lets per-component retrieval surface a candidate for each. This is
/// also the fallback partitioning wording: when the judge fails (or a field
/// never reaches it), the extraction text itself is split on these
/// semicolons.
const COMPONENT_ENUMERATION_CLAUSE: &str = "List every distinct component that applies, separated by semicolons — components differ in kind, never in specificity alone; several may apply.";

/// Fallback guidance for the internal `<image_description>` tag: used when the
/// image column's prompt instruction is empty. The image column's prompt is
/// the user-editable wording (seeded by `_DEF_IMAGE_COLUMN_PROMPT` on the
/// frontend); this constant owns the fallback so the tag always carries
/// guidance. Kept in sync by convention — one sentence, no worked example.
pub(crate) const IMAGE_DESCRIPTION_FALLBACK: &str =
    "a rich, evidence-based description of the artefact";

/// Compose the unified artefact-analysis prompt. Structure (joined by blank lines):
///   1. The user-editable persona preamble (the merged "System Prompt" from
///      ArtefactFileTab — persona and judgement guidance only; the reply
///      contract lives solely in section 3 so an edit here cannot break
///      response parsing).
///   2. Per-column guidance block (only non-empty prompts).
///   3. The Rust-owned reply contract and field enumeration: the fixed
///      instruction line, one `<image_description>` block (guided by the
///      image column's prompt instruction, falling back to
///      [`IMAGE_DESCRIPTION_FALLBACK`]), then one `<extraction field="…">` per
///      vocab field and one `<open_field field="…">` per open field, with each
///      field's non-empty `prompt` injected inline. This cannot live in the
///      editable text because it depends on the user's live field config; and
///      it is the contract's single canonical home — models treat this
///      concrete, ordered list as the authoritative per-call spec (see
///      `parse_unified_response`'s `<image_description> missing` warning).
///   4. The `<artefact_file>` record block.
///
/// The image is a mandatory input (a row without one hard-fails before this
/// prompt is built), so there is no image-less variant of the contract.
pub(crate) fn build_unified_prompt(
    persona_preamble: &str,
    image_prompt: &str,
    columns: &[ArtefactColumnSpec],
    fields: &[FieldSpec],
    record: &Value,
) -> String {
    let mut sections = Vec::new();
    let preamble = persona_preamble.trim();
    if !preamble.is_empty() {
        sections.push(preamble.to_string());
    }
    let guided: Vec<&ArtefactColumnSpec> = columns
        .iter()
        .filter(|c| !c.prompt.trim().is_empty())
        .collect();
    if !guided.is_empty() {
        let lines: Vec<String> = guided
            .iter()
            .map(|c| format!("- {}: {}", c.name, c.prompt.trim()))
            .collect();
        sections.push(format!(
            "Metadata columns and how to use them:\n{}",
            lines.join("\n")
        ));
    }
    // Rust-owned reply contract + field enumeration. Lead with
    // `<image_description>` — models follow this concrete, ordered list as the
    // authoritative spec and otherwise drop the tag (the parse warns when it
    // goes missing).
    let image_guidance = {
        let p = image_prompt.trim();
        if p.is_empty() {
            IMAGE_DESCRIPTION_FALLBACK
        } else {
            p
        }
    };
    let mut enum_lines = vec![format!(
        "<image_description>({image_guidance})</image_description>"
    )];
    for f in fields {
        let prompt = f.prompt.trim();
        let mut content = prompt.to_string();
        if f.field_type == "vocab" && f.max_components != 1 {
            if !content.is_empty() {
                content.push(' ');
            }
            content.push_str(COMPONENT_ENUMERATION_CLAUSE);
        }
        let guidance = if content.is_empty() {
            String::new()
        } else {
            format!("({content})")
        };
        if f.field_type == "vocab" {
            enum_lines.push(format!(
                "<extraction field=\"{}\">{}</extraction>",
                xml_escape_attr(&f.name),
                guidance
            ));
        } else {
            enum_lines.push(format!(
                "<open_field field=\"{}\">{}</open_field>",
                xml_escape_attr(&f.name),
                guidance
            ));
        }
    }
    sections.push(format!(
        "Reply with one <image_description> block, then one block per field, in this order, using the field names exactly. Do not add prose, explanations, or code fences:\n{}",
        enum_lines.join("\n")
    ));
    sections.push(record_xml(record));
    sections.join("\n\n")
}

/// Per-field pick rule rendered into the validation prompt. Multi-component
/// fields pick at most one term per component group (the structural cap lives
/// in Rust: groups outnumber the field's `max_components` only before the
/// post-validation cut); the perceiver is also allowed to collapse groups it
/// judges to be the same aspect.
fn selection_line(field: &FieldSpec) -> String {
    if field.max_components == 1 {
        "single — pick only the top one term".to_string()
    } else {
        "multiple — pick at most one term per component group: the top match for each distinct component. If two groups describe the same aspect of the artefact, pick for one and skip the other; a group with no fitting candidate is simply skipped".to_string()
    }
}

/// Longest candidate context (`NetCandidate.context` — the term's
/// definition/synonym/scope-note text) rendered into the validation prompt.
/// Truncated so a wide net fed by verbose sources cannot blow the batched
/// judge call's token budget; the judge needs gist, not full scope notes.
const MAX_CANDIDATE_CONTEXT: usize = 160;

/// One candidate line: `- term` plus, when the row carries context, the
/// truncated context after a colon — the judge adjudicates ambiguous terms on
/// meaning, not the label string alone.
fn candidate_line(c: &NetCandidate) -> String {
    let mut line = format!("- {}", c.term);
    let ctx = c.context.trim();
    if !ctx.is_empty() {
        let truncated: String = if ctx.chars().count() > MAX_CANDIDATE_CONTEXT {
            let cut = ctx
                .char_indices()
                .nth(MAX_CANDIDATE_CONTEXT)
                .map(|(i, _)| i)
                .unwrap_or(ctx.len());
            format!("{}…", &ctx[..cut])
        } else {
            ctx.to_string()
        };
        line.push_str(&format!(": {truncated}"));
    }
    line
}

/// Compose the validation prompt. For each vocab field: the field's extracted
/// text (from artefact analysis), an optional per-field `prompt` (user
/// preferences), its selection rule, and its per-component candidate groups —
/// each group is one distinct component with its own candidate net, rendered
/// as terms with their optional context lines (no cosine, no vectors, to
/// avoid biasing the model toward internal scores). A single-component field
/// renders today's flat candidate block; multi-component fields render one
/// labelled block per component. Ends with the fixed XML reply contract.
/// Pure; built once per catalogue call.
pub(crate) fn build_validation_prompt(
    shortlists: &[(usize, &FieldSpec, &str, &[ComponentNet])],
) -> String {
    let mut sections = Vec::new();
    for (_, field, extracted, groups) in shortlists {
        let mut block = format!("[{}] extracted: \"{}\"", field.name, extracted);
        let prompt = field.prompt.trim();
        if !prompt.is_empty() {
            block.push_str(&format!("\nguidance: {prompt}"));
        }
        block.push_str(&format!("\nselection: {}", selection_line(field)));
        let render = |g: &ComponentNet| {
            if g.candidates.is_empty() {
                format!("\ncomponent \"{}\" candidates: (none)", g.extraction)
            } else {
                let terms: Vec<String> = g.candidates.iter().map(candidate_line).collect();
                format!(
                    "\ncomponent \"{}\" candidates:\n{}",
                    g.extraction,
                    terms.join("\n")
                )
            }
        };
        if groups.len() > 1 {
            for g in groups.iter() {
                block.push_str(&render(g));
            }
        } else {
            // Single-component field: today's flat rendering (no group label).
            match groups.first() {
                Some(g) if !g.candidates.is_empty() => {
                    let terms: Vec<String> = g.candidates.iter().map(candidate_line).collect();
                    block.push_str(&format!("\ncandidates:\n{}", terms.join("\n")));
                }
                _ => block.push_str("\ncandidates: (none)"),
            }
        }
        sections.push(block);
    }
    let contract = "Pick terms VERBATIM from each field's candidate list — do not invent, reword, or merge terms. Pick at most one term per component group, honoring each field's selection line (single fields get exactly one pick, the top one). Skipping a group is correct when nothing in it fits, or when another group of the same field already covers that kind — different terms can still be one kind: pick for the group that fits best and skip the rest — fewer picks than groups is correct, never pad. If none of a field's candidates fit the artefact, emit an empty <validated> block for it.\n\nReply ONLY with, one block per field in the order above:\n<validated field=\"{Field Name}\"><pick term=\"{verbatim candidate term}\" /></validated>";
    sections.push(contract.to_string());
    sections.join("\n\n")
}

/// Compose the partition judge's prompt: one focused AI call naming the
/// distinct components of the artefact for every multi-component vocab field.
/// The preamble is caller-supplied (the user-editable "Component Partition
/// Prompt" setting, seeded from `src/app/defaults.ts` — TS owns the default
/// text); an empty preamble omits the section, mirroring `build_unified_prompt`.
/// Deliberately quota-free — the builder does not receive `maxComponents`; the
/// caller caps the parsed components in Rust, so the model can never pad to a
/// number it was never shown. The per-field counting definition is the field's
/// own `prompt` text (seeded defaults, user-editable — no runtime name
/// matching in Rust); it is omitted when empty. The artefact record is
/// included because a human cataloguer reads the row's metadata before
/// deciding what is distinct.
pub(crate) fn build_partition_prompt(
    preamble: &str,
    fields: &[FieldSpec],
    record: &Value,
) -> String {
    let mut sections = Vec::new();
    let preamble = preamble.trim();
    if !preamble.is_empty() {
        sections.push(preamble.to_string());
    }
    let lines: Vec<String> = fields
        .iter()
        .map(|f| {
            let prompt = f.prompt.trim();
            if prompt.is_empty() {
                format!("- {}.", f.name)
            } else {
                // One terminal period only: a prompt that already ends in one
                // must not render with "..".
                let sep = if prompt.ends_with('.') { "" } else { "." };
                format!("- {} — {}{sep}", f.name, prompt)
            }
        })
        .collect();
    sections.push(format!(
        "For each field below, list its distinct components:\n{}",
        lines.join("\n")
    ));
    sections.push(record_xml(record));
    sections.push(
        "Reply ONLY with, one block per field in the order above:\n<components field=\"{Field Name}\"><component>{distinct component}</component></components>"
            .to_string(),
    );
    sections.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::types::fixtures::{column, open_field, vocab_field};
    use crate::ai::types::{ComponentNet, FieldSpec, NetCandidate};
    use serde_json::json;

    /// Test candidate: term + score, empty vector and context (the gate needs
    /// vectors; prompt rendering must not).
    fn cand(term: &str, score: f32) -> NetCandidate {
        NetCandidate {
            term: term.to_string(),
            score,
            vector: Vec::new(),
            context: String::new(),
        }
    }

    #[test]
    fn unified_prompt_omits_empty_prompt_columns_and_includes_record_xml() {
        let record = json!({ "Object Name": "Kris", "Material": "Iron" });
        let columns = vec![
            column("Object Name", ""),
            column("Material", "Use to confirm the primary material."),
        ];
        let fields = vec![vocab_field("Material")];
        let prompt = build_unified_prompt(
            "You are a museum cataloguer.",
            "",
            &columns,
            &fields,
            &record,
        );
        // The guided column's prompt line is present.
        assert!(prompt.contains("- Material: Use to confirm the primary material."));
        // The empty-prompt column is NOT listed as a guidance line.
        assert!(!prompt.contains("- Object Name:"));
        // The record is now XML, not the old JSON blob.
        assert!(prompt.contains("<artefact_file>"));
        assert!(prompt.contains("<Material>Iron</Material>"));
        assert!(prompt.contains("You are a museum cataloguer."));
    }

    #[test]
    fn unified_prompt_hint_falls_back_to_default_when_image_prompt_empty() {
        // An empty image prompt (the user cleared it) falls back to the
        // built-in wording; a provided prompt is used verbatim.
        let fallback = build_unified_prompt("", "  ", &[], &[], &json!({}));
        assert!(fallback.contains(
            "<image_description>(a rich, evidence-based description of the artefact)</image_description>"
        ));
        let custom = build_unified_prompt(
            "",
            "describe the vessel's form and glaze",
            &[],
            &[],
            &json!({}),
        );
        assert!(custom.contains(
            "<image_description>(describe the vessel's form and glaze)</image_description>"
        ));
        assert!(!custom.contains("evidence-based description"));
    }

    #[test]
    fn unified_prompt_carries_the_reply_contract_exactly_once() {
        // The reply contract is Rust-owned and single: the no-prose constraint
        // and the ordered-block instruction must appear, and nothing else in
        // the prompt repeats them (the persona is persona-only now).
        let prompt = build_unified_prompt("", "", &[], &[vocab_field("Material")], &json!({}));
        assert!(prompt.contains("Do not add prose, explanations, or code fences:"));
        assert!(prompt.contains("then one block per field, in this order"));
        assert_eq!(prompt.matches("Do not add prose").count(), 1);
        // Guidance renders parenthetically inside the tag template.
        assert!(prompt.contains("<image_description>("));
    }

    #[test]
    fn unified_prompt_appends_field_enumeration_with_inline_prompt() {
        let fields = vec![
            FieldSpec {
                name: "Date/Period".to_string(),
                field_type: "open".to_string(),
                prompt: "Translate into CE date format.".to_string(),
                vocab_source_ids: Vec::new(),
                max_components: 1,
                net_count: None,
                shortlist_count: None,
            },
            vocab_field("Material"),
        ];
        let prompt = build_unified_prompt("", "", &[], &fields, &json!({}));
        // Vocab fields emit <extraction>, open fields emit <open_field>.
        assert!(prompt.contains("<extraction field=\"Material\">"));
        assert!(prompt.contains("<open_field field=\"Date/Period\">"));
        // A non-empty field prompt is injected inline.
        assert!(prompt.contains("Translate into CE date format."));
    }

    #[test]
    fn unified_prompt_enumeration_leads_with_image_description() {
        // The concrete field enumeration — the list the model actually follows —
        // must lead with <image_description>, otherwise the tag is dropped from
        // every response. It must appear before the first per-field tag.
        let fields = vec![vocab_field("Material"), open_field("Date/Period")];
        let prompt = build_unified_prompt("", "", &[], &fields, &json!({}));
        let desc = prompt
            .find("<image_description>")
            .expect("enumeration must include <image_description>");
        let first_field = prompt
            .find("<extraction field=\"Material\">")
            .expect("field enumeration present");
        assert!(
            desc < first_field,
            "<image_description> must precede the first per-field tag"
        );
    }

    #[test]
    fn unified_prompt_field_enumeration_preserves_config_order() {
        let fields = vec![
            vocab_field("Material"),
            open_field("Description"),
            vocab_field("Shape"),
        ];
        let prompt = build_unified_prompt("", "", &[], &fields, &json!({}));
        let mat = prompt.find("<extraction field=\"Material\">").unwrap();
        let desc = prompt.find("<open_field field=\"Description\">").unwrap();
        let shape = prompt.find("<extraction field=\"Shape\">").unwrap();
        assert!(mat < desc && desc < shape);
    }

    #[test]
    fn xml_escape_attr_escapes_quotes_and_metacharacters() {
        // Element-content escapes (`& < >`) plus the two quote types an
        // attribute value requires. Normal text passes through untouched.
        assert_eq!(xml_escape_attr("normal"), "normal");
        assert_eq!(xml_escape_attr("a & b"), "a &amp; b");
        assert_eq!(xml_escape_attr("a < b > c"), "a &lt; b &gt; c");
        assert_eq!(xml_escape_attr(r#"say "hi""#), "say &quot;hi&quot;");
        assert_eq!(xml_escape_attr("it's"), "it&apos;s");
    }

    #[test]
    fn field_name_with_double_quote_cannot_break_out_of_attribute() {
        // A field name containing `"` must be escaped so it can't terminate
        // the `field="…"` attribute and inject a spurious tag into the
        // enumeration (prompt-structure corruption).
        let fields = vec![vocab_field(r#"Material"/>evil"#)];
        let prompt = build_unified_prompt("", "", &[], &fields, &json!({}));
        // The `"` in the name is escaped to &quot; inside the attribute.
        assert!(
            prompt.contains(r#"<extraction field="Material&quot;/&gt;evil">"#),
            "field name should be attribute-escaped, got: {prompt}"
        );
        // No early self-close + injected tag — the break-out sequence `"/>`
        // from the raw name must NOT appear verbatim.
        assert!(
            !prompt.contains(r#"Material"/>"#),
            "raw double-quote break-out leaked into prompt: {prompt}"
        );
        // Exactly one <extraction> line (no injected second tag).
        assert_eq!(
            prompt.matches("<extraction ").count(),
            1,
            "expected exactly one extraction tag, got: {prompt}"
        );
    }

    #[test]
    fn open_field_name_with_double_quote_cannot_break_out_of_attribute() {
        // Same guard for the <open_field> path.
        let fields = vec![open_field(r#"Date"/>x"#)];
        let prompt = build_unified_prompt("", "", &[], &fields, &json!({}));
        assert!(prompt.contains(r#"<open_field field="Date&quot;/&gt;x">"#));
        assert!(!prompt.contains(r#"Date"/>"#));
        assert_eq!(prompt.matches("<open_field ").count(), 1);
    }

    #[test]
    fn record_xml_sanitizes_column_names() {
        // Column names with spaces/punctuation/apostrophes → valid XML tags.
        let record = json!({
            "Object Name": "Bowl",
            "Curator's notes": "rare",
            "Date/Period": "Tang",
            "ID": "ID-VAL"
        });
        let xml = record_xml(&record);
        assert!(xml.contains("<artefact_file>"));
        // Every configured column reaches the model verbatim — including
        // ID-named columns (the old name-based filter was removed because the
        // parser is config-strict and silently dropping a user-configured
        // column was a bug).
        assert!(xml.contains(">ID-VAL<"));
        assert!(xml.contains(">Bowl<"));
        assert!(xml.contains(">rare<"));
        assert!(xml.contains(">Tang<"));
        // No raw space/apostrophe/slash inside a tag name (tags only contain
        // valid XML name chars).
        for tag in ["Object Name", "Curator's notes", "Date/Period"] {
            assert!(
                !xml.contains(&format!("<{tag}>")),
                "unsanitized tag leaked: {tag}"
            );
        }
    }

    #[test]
    fn record_xml_dedupes_collision() {
        // "A-B" and "A B" both sanitize toward "A_B" — the second gets a suffix
        // so neither value is lost.
        let record = json!({ "A-B": "first", "A B": "second" });
        let xml = record_xml(&record);
        assert!(xml.contains(">first<"));
        assert!(xml.contains(">second<"));
    }

    #[test]
    fn build_validation_prompt_lists_pure_terms_no_scores() {
        let fields = [vocab_field("Material")];
        let groups = vec![ComponentNet {
            extraction: "bronze, patinated".to_string(),
            candidates: vec![cand("bronze", 0.9), cand("iron", 0.7)],
        }];
        let extracted = "bronze, patinated";
        let refs: Vec<(usize, &FieldSpec, &str, &[ComponentNet])> =
            vec![(0, &fields[0], extracted, &groups)];
        let prompt = build_validation_prompt(&refs);
        // Terms present.
        assert!(prompt.contains("- bronze"));
        assert!(prompt.contains("- iron"));
        // Scores and vectors are NOT present (grounded similarity stays out of
        // the prompt), and bare-label candidates render without a context
        // colon.
        assert!(!prompt.contains("0.9"));
        assert!(!prompt.contains("- bronze:"));
        // The fixed XML reply contract is present.
        assert!(prompt.contains("<validated field="));
        assert!(prompt.contains("VERBATIM"));
        // The same-kind cross-group skip rule names the failure it prevents —
        // with no worked-example pairs (the model over-reads them as exclusions).
        assert!(prompt.contains("different terms can still be one kind"));
        assert!(!prompt.contains("oak and olive"));
        // Single-component fields keep the flat candidate rendering.
        assert!(!prompt.contains("component \""));
    }

    #[test]
    fn build_validation_prompt_renders_candidate_context_truncated() {
        let fields = [vocab_field("Material")];
        let mut long = cand("batik", 0.8);
        long.context = "x".repeat(300);
        let mut short = cand("cotton", 0.7);
        short.context = "a soft fibre".to_string();
        let groups = vec![ComponentNet {
            extraction: "textile".to_string(),
            candidates: vec![long, short],
        }];
        let refs: Vec<(usize, &FieldSpec, &str, &[ComponentNet])> =
            vec![(0, &fields[0], "textile", &groups)];
        let prompt = build_validation_prompt(&refs);
        // Context rides the term line after a colon.
        assert!(prompt.contains("- cotton: a soft fibre"));
        // Over-long context is truncated to MAX_CANDIDATE_CONTEXT chars + "…".
        let expected = format!("- batik: {}…", "x".repeat(160));
        assert!(prompt.contains(&expected));
        assert!(!prompt.contains(&"x".repeat(161)));
    }

    #[test]
    fn build_validation_prompt_injects_field_guidance() {
        let fields = [FieldSpec {
            name: "Obj./Work type".to_string(),
            field_type: "vocab".to_string(),
            prompt: "Prefer the broadest applicable type.".to_string(),
            vocab_source_ids: Vec::new(),
            max_components: 1,
            net_count: None,
            shortlist_count: None,
        }];
        let groups = vec![ComponentNet {
            extraction: "a vessel".to_string(),
            candidates: vec![cand("bowl", 0.8)],
        }];
        let refs: Vec<(usize, &FieldSpec, &str, &[ComponentNet])> =
            vec![(0, &fields[0], "a vessel", &groups)];
        let prompt = build_validation_prompt(&refs);
        assert!(prompt.contains("Prefer the broadest applicable type."));
    }

    #[test]
    fn unified_prompt_multi_component_vocab_field_enumerates_components() {
        let mut multi = vocab_field("Material");
        multi.max_components = 3;
        let prompt = build_unified_prompt("", "", &[], &[multi], &json!({}));
        assert!(prompt.contains("List every distinct component that applies"));
        // Single-component fields stay untouched.
        let single = build_unified_prompt("", "", &[], &[vocab_field("Shape")], &json!({}));
        assert!(!single.contains("List every distinct component"));
    }

    #[test]
    fn unified_prompt_multi_component_clause_composes_with_user_prompt() {
        let mut f = vocab_field("Material");
        f.max_components = 0;
        f.prompt = "Focus on metals.".to_string();
        let prompt = build_unified_prompt("", "", &[], &[f], &json!({}));
        assert!(prompt.contains(
            "(Focus on metals. List every distinct component that applies, separated by semicolons — components differ in kind, never in specificity alone; several may apply.)"
        ));
    }

    #[test]
    fn validation_prompt_states_per_field_selection_rule() {
        let mut multi = vocab_field("Material");
        multi.max_components = 3;
        let fields = [vocab_field("Shape"), multi];
        let single_groups = vec![ComponentNet {
            extraction: "a bowl".to_string(),
            candidates: vec![cand("cylindrical", 0.8)],
        }];
        let multi_groups = vec![
            ComponentNet {
                extraction: "jute body".to_string(),
                candidates: vec![cand("jute", 0.9), cand("hemp", 0.7)],
            },
            ComponentNet {
                extraction: "synthetic lining".to_string(),
                candidates: vec![cand("nylon", 0.6)],
            },
        ];
        let refs: Vec<(usize, &FieldSpec, &str, &[ComponentNet])> = vec![
            (0, &fields[0], "a bowl", &single_groups),
            (1, &fields[1], "jute bag with lining", &multi_groups),
        ];
        let prompt = build_validation_prompt(&refs);
        assert!(prompt.contains("selection: single — pick only the top one term"));
        assert!(prompt.contains("selection: multiple — pick at most one term per component group"));
        assert!(prompt.contains("pick for one and skip the other"));
        // Multi-component fields render labelled per-component groups; the
        // single-component field keeps the flat block.
        assert!(prompt.contains("component \"jute body\" candidates:"));
        assert!(prompt.contains("component \"synthetic lining\" candidates:"));
        assert!(prompt.contains("never pad"));
        // Quota-free: the cap lives in Rust, so no cap number reaches the prompt.
        assert!(!prompt.contains("(at most 3"));
    }

    #[test]
    fn partition_prompt_uses_field_prompt_as_definition_and_contract() {
        let mut colour = vocab_field("Colour");
        colour.prompt = "a component is a distinct colour family visible on the artefact; shades of one hue are one component. Record at their basic level.".to_string();
        let shape = vocab_field("Shape");
        // The preamble is caller-supplied (the user-editable Partition Prompt
        // setting); this one carries the kind-vs-variety rule the seeded
        // default states, so pass-through of the rule is asserted too.
        let preamble = "You are a museum cataloguing assistant. A component is one genuinely distinct kind of thing — never a variety of the same kind.";
        let prompt =
            build_partition_prompt(preamble, &[colour, shape], &json!({"Object Name": "Bowl"}));
        // The preamble opens the prompt, verbatim.
        assert!(prompt.starts_with(preamble));
        // The field's own prompt text is the definition — rendered verbatim,
        // with exactly one terminal period even when the prompt ends in one.
        assert!(prompt.contains(
            "- Colour — a component is a distinct colour family visible on the artefact; shades of one hue are one component. Record at their basic level."
        ));
        assert!(!prompt.contains(".."));
        // Empty prompt → bare name line, no definition.
        assert!(prompt.contains("- Shape."));
        assert!(!prompt.contains("- Shape —"));
        // The artefact record reaches the judge (a cataloguer reads the row first).
        assert!(prompt.contains("<artefact_file>"));
        assert!(prompt.contains(">Bowl<"));
        // The reply contract is present.
        assert!(prompt.contains("<components field="));
        // Quota-free: the builder takes no cap, so no cap language can appear.
        assert!(!prompt.contains("at most 3"));
    }

    #[test]
    fn partition_prompt_omits_empty_preamble_section() {
        let prompt = build_partition_prompt("  ", &[vocab_field("Shape")], &json!({}));
        assert!(!prompt.contains("You are"));
        // The field list + reply contract still carry the call.
        assert!(prompt.contains("- Shape."));
        assert!(prompt.contains("<components field="));
    }
}
