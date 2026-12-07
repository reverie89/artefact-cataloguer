//! Post-validation selection engine: everything that turns validated picks
//! (plus the fallback cosine path's groups) into a field's recorded
//! suggestions — same-kind collapse, `max_components` cut, near-duplicate
//! gate, group-winner assignment, kind resolution, and the alternates slice.
//! Pure over the payload types; no transport, no logging.

use std::collections::{HashMap, HashSet};

use super::types::{ComponentNet, FieldSpec, NetCandidate, Suggestion};

/// Fold one ranked candidate list into the running max-cosine map, keeping each
/// term's highest score. When the same term surfaces from several sources with
/// different rows, the first-seen context wins (source order is the field's
/// binding order — deterministic).
pub(crate) fn fuse_by_max_cosine(
    fused: &mut HashMap<String, NetCandidate>,
    hits: &[crate::embeddings::CandidateTerm],
) {
    for hit in hits {
        let key = hit.term.to_lowercase();
        fused
            .entry(key)
            .and_modify(|existing| {
                if hit.score > existing.score {
                    existing.score = hit.score;
                }
            })
            .or_insert_with(|| NetCandidate {
                term: hit.term.clone(),
                score: hit.score,
                vector: hit.vector.clone(),
                context: hit.context.clone(),
            });
    }
}

/// A field's effective retrieval net: its own override, else the run's global
/// (`netCount`), floored at 1.
pub(crate) fn effective_net(field: &FieldSpec, global: usize) -> usize {
    field.net_count.map_or(global, |n| n.max(1))
}

/// A field's effective shortlist: its own override, else the run's global
/// (`shortlistCount`), clamped to the field's effective net — a shortlist
/// wider than the net would silently pretend candidates exist.
pub(crate) fn effective_shortlist(field: &FieldSpec, global: usize, net: usize) -> usize {
    field
        .shortlist_count
        .map_or(global, |s| s.max(1))
        .clamp(1, net)
}

/// Mutual-cosine threshold for the embedding-space merges: two components (or
/// two picked terms) at or above this are near-synonyms in the thesaurus's own
/// vector space. Conservative by design — it merges "hand weaving"/"weaving",
/// not red/crimson (that judgment belongs to the perceiver and the user's
/// per-field prompt).
pub(crate) const NEAR_DUP_THRESHOLD: f32 = 0.90;

/// Sort `items` by a numeric score descending (stable on equal scores).
pub(crate) fn sort_by_score_desc<T, S: PartialOrd>(items: &mut [T], score_of: impl Fn(&T) -> S) {
    items.sort_by(|a, b| {
        score_of(b)
            .partial_cmp(&score_of(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
}

/// Cosine similarity between two embeddings. Dissimilar-length or empty
/// inputs score 0.0 (never a false "duplicate").
pub(crate) fn cosine_sim(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let (mut dot, mut na, mut nb) = (0.0f32, 0.0f32, 0.0f32);
    for (x, y) in a.iter().zip(b.iter()) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom == 0.0 {
        0.0
    } else {
        dot / denom
    }
}

/// Split a vocab field's extraction into per-component retrieval texts. This
/// is the *fallback* partitioner (the judge failed or never ran for the
/// field): the extraction guidance asks for semicolon-separated components,
/// so the split mirrors that. Single-component fields (max_components 1)
/// never split. A text with no usable split yields the whole extraction as
/// one component; an empty extraction yields one empty component (the
/// resolver skips it).
pub(crate) fn split_components(field: &FieldSpec, extraction: &str) -> Vec<String> {
    let trimmed = extraction.trim();
    if field.max_components == 1 {
        return vec![trimmed.to_string()];
    }
    let parts: Vec<String> = extraction
        .split(';')
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        vec![trimmed.to_string()]
    } else {
        parts
    }
}

/// Post-validation cut: the perceiver saw every component group; this keeps
/// the field's best N validated picks by cosine (N=0 → no cap) and logs each
/// dropped pick so the cut is auditable.
pub(crate) fn cap_validated_picks(
    picks: Vec<NetCandidate>,
    max_components: u32,
    field_name: &str,
    warnings: &mut Vec<String>,
) -> Vec<NetCandidate> {
    if max_components == 0 || picks.len() <= max_components as usize {
        return picks;
    }
    let mut sorted = picks;
    sort_by_score_desc(&mut sorted, |c| c.score);
    let dropped: Vec<String> = sorted[max_components as usize..]
        .iter()
        .map(|c| format!("\"{}\"", c.term))
        .collect();
    warnings.push(format!(
        "{field_name}: kept best {} of {} validated picks — dropped: {}",
        max_components,
        sorted.len(),
        dropped.join(", ")
    ));
    sorted.truncate(max_components as usize);
    sorted
}

/// Near-duplicate gate: greedy pass in cosine-desc order; a pick whose
/// embedding sits at ≥ `NEAR_DUP_THRESHOLD` to an already-kept pick is a
/// near-synonym in the thesaurus's own space and is dropped with a warning.
/// Picks with an empty vector (unreadable column) are always kept — the gate
/// never guesses.
pub(crate) fn dedupe_near_duplicates(
    picks: Vec<NetCandidate>,
    field_name: &str,
    warnings: &mut Vec<String>,
) -> Vec<NetCandidate> {
    let mut sorted = picks;
    sort_by_score_desc(&mut sorted, |c| c.score);
    let mut kept: Vec<NetCandidate> = Vec::new();
    for cand in sorted {
        let dup = kept.iter().any(|k| {
            !k.vector.is_empty()
                && !cand.vector.is_empty()
                && cosine_sim(&k.vector, &cand.vector) >= NEAR_DUP_THRESHOLD
        });
        if dup {
            warnings.push(format!(
                "{field_name}: dropped near-duplicate pick \"{}\" (≥ {NEAR_DUP_THRESHOLD} cosine to a kept term)",
                cand.term
            ));
        } else {
            kept.push(cand);
        }
    }
    kept
}

/// Map validated picks onto the component groups they came from: each pick is
/// assigned to the group where **its cosine is highest**, not the first group
/// that merely lists the term — a low-ranked mention in an earlier group's net
/// must not starve the group where the term was the top hit. One
/// winner per group; several picks landing in one group keep the higher
/// cosine. Greedy per pick — a pick may still displace a group's own top term
/// when it outscores it, but the verbatim-pick contract makes such
/// degenerate collisions rare, so no assignment solver (YAGNI).
pub(crate) fn assign_group_winners(
    groups: &[ComponentNet],
    picks: &[String],
) -> Vec<Option<NetCandidate>> {
    let mut winners: Vec<Option<NetCandidate>> = vec![None; groups.len()];
    for pick in picks {
        let mut best: Option<(usize, NetCandidate)> = None;
        for (gi, g) in groups.iter().enumerate() {
            if let Some(c) = g
                .candidates
                .iter()
                .find(|c| c.term.trim().eq_ignore_ascii_case(pick.trim()))
            {
                let better = match &best {
                    Some((_, b)) => c.score > b.score,
                    None => true,
                };
                if better {
                    best = Some((gi, c.clone()));
                }
            }
        }
        if let Some((gi, c)) = best {
            match &winners[gi] {
                Some(w) if w.score >= c.score => {}
                _ => winners[gi] = Some(c),
            }
        }
    }
    winners
}

/// Same-kind collapse over the vocabulary's own parent qualifiers: a pick
/// whose parenthetical qualifier names another pick's head term is a *variety*
/// of it ("oak (wood)" beside a picked "wood (plant material)") and is dropped
/// in favour of the generic — "record at their basic level", no cosine needed.
/// Runs before the `max_components` cut so the cut counts true kinds. Picks
/// whose qualifier matches nothing picked ("black-and-white (colors)",
/// "engraving (printing process)") are untouched, as are variety groups whose
/// generic term was never picked (the collapse never invents a record entry).
/// Deterministic; each drop is logged. Returns the kept picks plus the
/// dropped→survivor fold map for the caller's kind shading.
pub(crate) fn merge_kind_specializations(
    picks: Vec<NetCandidate>,
    field_name: &str,
    warnings: &mut Vec<String>,
) -> (Vec<NetCandidate>, HashMap<String, String>) {
    // (head, Some(qualifier)) per pick, lowercased: "oak (wood)" → ("oak", "wood").
    let parsed: Vec<(String, Option<String>)> = picks
        .iter()
        .map(|c| match c.term.find(" (") {
            Some(idx) => (
                c.term[..idx].trim().to_ascii_lowercase(),
                Some(
                    c.term[idx + 2..]
                        .trim_end_matches(')')
                        .trim()
                        .to_ascii_lowercase(),
                ),
            ),
            None => (c.term.trim().to_ascii_lowercase(), None),
        })
        .collect();
    let mut kept = Vec::with_capacity(picks.len());
    let mut fold: HashMap<String, String> = HashMap::new();
    for (i, cand) in picks.iter().enumerate() {
        let generic = parsed[i].1.as_ref().and_then(|qualifier| {
            parsed
                .iter()
                .enumerate()
                .find(|(j, (head, _))| *j != i && head == qualifier)
                .map(|(j, _)| picks[j].term.clone())
        });
        match generic {
            Some(generic) => {
                fold.insert(cand.term.to_ascii_lowercase(), generic.to_ascii_lowercase());
                warnings.push(format!(
                    "{field_name}: dropped \"{}\" — a variety of picked \"{generic}\"",
                    cand.term
                ));
            }
            None => kept.push(cand.clone()),
        }
    }
    (kept, fold)
}

/// Kind phrase per component group after recording — the "kinds shown =
/// kinds recorded" rule. A group whose winner survived keeps its own phrase;
/// a group folded by the same-kind collapse shades under the survivor's kind
/// (its alternates are that kind's varieties); a group dropped by the
/// `max_components` cut or the near-duplicate gate — or with no winner — is
/// not a kind and contributes nothing. With nothing recorded at all, every
/// group keeps its own phrase: the dropdown is a pure choice list.
pub(crate) fn resolved_group_kinds(
    winners: &[Option<NetCandidate>],
    groups: &[ComponentNet],
    winner_kinds: &HashMap<String, String>,
    fold: &HashMap<String, String>,
    recorded: &HashSet<String>,
) -> Vec<Option<String>> {
    if recorded.is_empty() {
        return groups.iter().map(|g| Some(g.extraction.clone())).collect();
    }
    winners
        .iter()
        .map(|w| {
            let w = w.as_ref()?;
            let t = w.term.to_ascii_lowercase();
            if recorded.contains(&t) {
                return winner_kinds.get(&t).cloned();
            }
            let survivor = fold.get(&t)?;
            winner_kinds.get(survivor).cloned()
        })
        .collect()
}

/// Candidate term → kind for [`suggestions_with_alternates`]: recorded picks
/// keep their assigned kind authoritatively; non-orphan groups contribute
/// their remaining candidates; orphan groups (per [`resolved_group_kinds`])
/// contribute nothing, so no phantom kind can render.
pub(crate) fn candidate_kinds(
    picked: &[NetCandidate],
    groups: &[ComponentNet],
    group_kinds: &[Option<String>],
    winner_kinds: &HashMap<String, String>,
    recorded: &HashSet<String>,
) -> HashMap<String, String> {
    let mut map: HashMap<String, String> = picked
        .iter()
        .filter_map(|c| {
            winner_kinds
                .get(&c.term.to_ascii_lowercase())
                .map(|k| (c.term.to_ascii_lowercase(), k.clone()))
        })
        .collect();
    for (g, kind) in groups.iter().zip(group_kinds) {
        let Some(kind) = kind else { continue };
        for c in &g.candidates {
            let lc = c.term.to_ascii_lowercase();
            if recorded.contains(&lc) || map.contains_key(&lc) {
                continue;
            }
            map.insert(lc, kind.clone());
        }
    }
    map
}

/// Build the field's suggestion list: the recorded picks (`picked: true`,
/// cosine-desc — the review row pre-selects them, and `sugs[0]` is always the
/// winner even when validation overrode the top cosine), then each kind's
/// remaining candidates as swap choices (`picked: false`). Alternates are
/// bounded by the field's effective shortlist — each group's top `shortlist`
/// candidates (cosine-ranked in `resolve_vocab_fields`) — keep their own
/// cosine, and are deduped across groups at the max cosine. The gates and the
/// `max_components` cut keep governing the *record* only: a variety dropped by
/// the same-kind collapse still shows up as an alternate choice ("wood,
/// rattan, hardwood" on a 1-distinct-component field). Every suggestion
/// carries its kind (the group's own phrase, via the term→kind map for picks,
/// the group itself for alternates) for the dropdown's shading.
pub(crate) fn suggestions_with_alternates(
    picked: Vec<NetCandidate>,
    groups: &[ComponentNet],
    kinds: &HashMap<String, String>,
    shortlist: usize,
) -> Vec<Suggestion> {
    let mut picks: Vec<&NetCandidate> = picked.iter().collect();
    sort_by_score_desc(&mut picks, |c| c.score);
    let mut out: Vec<Suggestion> = picks
        .iter()
        .map(|c| Suggestion {
            value: c.term.clone(),
            similarity: Some(c.score.clamp(0.0, 1.0) as f64),
            picked: true,
            kind: kinds.get(&c.term.to_ascii_lowercase()).cloned(),
        })
        .collect();
    // Alternates across all kinds, keyed case-insensitively (matching the
    // pick assignment), deduped at the max cosine, excluding recorded terms.
    // Each group contributes at most its top `shortlist` candidates. The
    // kinds map covers only groups with a surviving
    // recorded pick — a group orphaned by the collapse, the cut, or the gate
    // contributes no candidates, so no phantom kind can render.
    let mut alternates: HashMap<String, Suggestion> = HashMap::new();
    for g in groups {
        for c in g.candidates.iter().take(shortlist) {
            if picked
                .iter()
                .any(|p| p.term.trim().eq_ignore_ascii_case(c.term.trim()))
            {
                continue;
            }
            let Some(kind) = kinds.get(&c.term.to_ascii_lowercase()) else {
                continue;
            };
            let score = c.score.clamp(0.0, 1.0) as f64;
            match alternates.get_mut(&c.term.to_ascii_lowercase()) {
                Some(existing) => {
                    if score > existing.similarity.unwrap_or(0.0) {
                        existing.similarity = Some(score);
                    }
                }
                None => {
                    alternates.insert(
                        c.term.to_ascii_lowercase(),
                        Suggestion {
                            value: c.term.clone(),
                            similarity: Some(score),
                            picked: false,
                            kind: Some(kind.clone()),
                        },
                    );
                }
            }
        }
    }
    let mut alternates: Vec<Suggestion> = alternates.into_values().collect();
    sort_by_score_desc(&mut alternates, |s| s.similarity.unwrap_or(0.0));
    out.extend(alternates);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::types::fixtures::vocab_field;

    /// Test pick: term + score, empty vector and context (the gate skips empty
    /// vectors; alternate slicing must not).
    fn pick(term: &str, score: f32) -> NetCandidate {
        NetCandidate {
            term: term.to_string(),
            score,
            vector: Vec::new(),
            context: String::new(),
        }
    }

    #[test]
    fn split_components_follows_the_field_mode() {
        let mut f = vocab_field("Material");
        // 1 = single: never split.
        f.max_components = 1;
        assert_eq!(
            split_components(&f, "jute body; synthetic lining"),
            vec!["jute body; synthetic lining"]
        );
        // Multi fields split on semicolons, trimming and dropping empties.
        f.max_components = 0;
        assert_eq!(
            split_components(&f, " jute body ; ; lining "),
            vec!["jute body", "lining"]
        );
        // No semicolons → the whole extraction is one component.
        assert_eq!(split_components(&f, "jute body"), vec!["jute body"]);
        // Empty extraction → one empty component (the resolver skips it).
        assert_eq!(split_components(&f, "  "), vec![""]);
    }

    #[test]
    fn cap_validated_picks_keeps_the_strongest_n_and_warns() {
        let mut warnings = Vec::new();
        let picks = vec![
            pick("a", 0.5),
            pick("b", 0.9),
            pick("c", 0.7),
            pick("d", 0.4),
        ];
        let kept = cap_validated_picks(picks, 3, "Material", &mut warnings);
        assert_eq!(
            kept.iter().map(|c| c.term.as_str()).collect::<Vec<_>>(),
            ["b", "c", "a"]
        );
        assert!(warnings
            .iter()
            .any(|w| w.contains("kept best 3 of 4") && w.contains("\"d\"")));

        // Under the cap: untouched, no warning.
        let mut warnings = Vec::new();
        let kept = cap_validated_picks(vec![pick("a", 0.5)], 3, "Material", &mut warnings);
        assert_eq!(kept.len(), 1);
        assert!(warnings.is_empty());

        // 0 = no cap.
        let mut warnings = Vec::new();
        let picks = vec![pick("a", 0.5), pick("b", 0.9)];
        let kept = cap_validated_picks(picks, 0, "Material", &mut warnings);
        assert_eq!(kept.len(), 2);
        assert!(warnings.is_empty());
    }

    #[test]
    fn near_duplicate_gate_merges_synonyms_and_keeps_distinct_picks() {
        let mut warnings = Vec::new();
        // "weaving" and "hand weaving" are near-synonyms in vector space;
        // "jute" is orthogonal to both.
        let picks = vec![
            NetCandidate {
                term: "hand weaving".to_string(),
                score: 0.8,
                vector: vec![1.0, 0.05],
                context: String::new(),
            },
            NetCandidate {
                term: "weaving".to_string(),
                score: 0.9,
                vector: vec![1.0, 0.0],
                context: String::new(),
            },
            NetCandidate {
                term: "jute".to_string(),
                score: 0.5,
                vector: vec![0.0, 1.0],
                context: String::new(),
            },
        ];
        let kept = dedupe_near_duplicates(picks, "Technique", &mut warnings);
        assert_eq!(
            kept.iter().map(|c| c.term.as_str()).collect::<Vec<_>>(),
            ["weaving", "jute"]
        );
        assert!(warnings
            .iter()
            .any(|w| w.contains("hand weaving") && w.contains("near-duplicate")));
    }

    /// Test component group: extraction text + its shortlisted candidates.
    fn net(extraction: &str, candidates: Vec<NetCandidate>) -> ComponentNet {
        ComponentNet {
            extraction: extraction.to_string(),
            candidates,
        }
    }

    #[test]
    fn effective_net_and_shortlist_resolve_overrides_against_globals() {
        let mut f = vocab_field("Material");
        // No overrides: the globals pass through.
        assert_eq!(effective_net(&f, 50), 50);
        assert_eq!(effective_shortlist(&f, 3, 50), 3);
        // A net override wins; a shortlist override clamps to the field's net.
        f.net_count = Some(10);
        f.shortlist_count = Some(99);
        assert_eq!(effective_net(&f, 50), 10);
        assert_eq!(effective_shortlist(&f, 3, 10), 10);
        // A zero/negative override floors at 1.
        f.net_count = Some(0);
        f.shortlist_count = Some(0);
        assert_eq!(effective_net(&f, 50), 1);
        assert_eq!(effective_shortlist(&f, 3, 10), 1);
    }

    #[test]
    fn assign_group_winners_sends_each_pick_to_its_best_group() {
        // Live case: "brown (color)" is the TOP hit of the brown group (0.6065)
        // but also sits low in the black group's net (0.3356). First-group-wins
        // starved the brown group; best-group keeps both winners.
        let groups = vec![
            net(
                "black",
                vec![pick("black (color)", 0.5252), pick("brown (color)", 0.3356)],
            ),
            net(
                "brown",
                vec![pick("brown (color)", 0.6065), pick("beige (color)", 0.3185)],
            ),
        ];
        let winners = assign_group_winners(
            &groups,
            &["black (color)".to_string(), "brown (color)".to_string()],
        );
        assert_eq!(winners[0].as_ref().unwrap().term, "black (color)");
        assert_eq!(winners[0].as_ref().unwrap().score, 0.5252);
        assert_eq!(winners[1].as_ref().unwrap().term, "brown (color)");
        assert_eq!(winners[1].as_ref().unwrap().score, 0.6065);
    }

    #[test]
    fn assign_group_winners_skips_unknown_picks_and_keeps_the_higher_competitor() {
        let groups = vec![net(
            "shape",
            vec![pick("rectangular", 0.6449), pick("square (shape)", 0.4185)],
        )];
        let winners = assign_group_winners(
            &groups,
            &[
                "not-in-net".to_string(),
                "square (shape)".to_string(),
                "rectangular".to_string(),
            ],
        );
        // "rectangular" outscored "square (shape)" for the single group's slot.
        assert_eq!(winners[0].as_ref().unwrap().term, "rectangular");
    }

    #[test]
    fn assign_group_winners_without_picks_yields_all_none() {
        let groups = vec![net("a", vec![pick("x", 0.5)])];
        assert!(assign_group_winners(&groups, &[])
            .iter()
            .all(|w| w.is_none()));
    }

    #[test]
    fn merge_kind_specializations_drops_varieties_of_a_picked_generic() {
        // The live wood-varieties failure: five same-kind Material picks from
        // part-level components. Only the generic + the distinct kind survive.
        let picks = vec![
            pick("wood (plant material)", 0.609),
            pick("oak (wood)", 0.513),
            pick("olive (wood)", 0.496),
            pick("rosewood (wood)", 0.480),
            pick("pear (wood)", 0.470),
            pick("palm fiber", 0.440),
        ];
        let mut warnings = Vec::new();
        let (kept, fold) = merge_kind_specializations(picks, "Material", &mut warnings);
        assert_eq!(
            kept.iter().map(|c| c.term.as_str()).collect::<Vec<_>>(),
            ["wood (plant material)", "palm fiber"]
        );
        assert_eq!(warnings.len(), 4);
        assert!(warnings[0].contains("Material: dropped \"oak (wood)\""));
        assert!(warnings[0].contains("a variety of picked \"wood (plant material)\""));
        // The fold map drives the orphan-group re-shading: every dropped
        // variety maps to the generic it collapsed into.
        assert_eq!(fold.len(), 4);
        assert_eq!(
            fold.get("oak (wood)").map(String::as_str),
            Some("wood (plant material)")
        );
    }

    #[test]
    fn merge_kind_specializations_leaves_distinct_kinds_and_unmatched_qualifiers() {
        let picks = vec![
            pick("metal", 0.675),
            pick("wood (plant material)", 0.609),
            pick("textile materials", 0.451),
            // Qualifier "colors" matches no picked head term → untouched.
            pick("black-and-white (colors)", 0.448),
        ];
        let mut warnings = Vec::new();
        let (kept, fold) = merge_kind_specializations(picks, "Material", &mut warnings);
        assert_eq!(kept.len(), 4);
        assert!(warnings.is_empty());
        assert!(fold.is_empty());
    }

    #[test]
    fn merge_kind_specializations_needs_the_generic_picked() {
        // Varieties whose generic term was never picked stay: the collapse
        // never invents a record entry.
        let picks = vec![pick("oak (wood)", 0.513), pick("olive (wood)", 0.496)];
        let mut warnings = Vec::new();
        let (kept, fold) = merge_kind_specializations(picks, "Material", &mut warnings);
        assert_eq!(kept.len(), 2);
        assert!(warnings.is_empty());
        assert!(fold.is_empty());
    }

    #[test]
    fn suggestions_with_alternates_offer_the_shortlist_per_kind() {
        // Single-kind field (maxComponents = 1 case): the validated winner
        // comes FIRST even though an alternate carries a higher cosine
        // (validation override), then the group's remaining shortlisted
        // candidates as unpicked alternates, cosine-desc. Every suggestion
        // carries its kind for the dropdown's shading.
        let groups = vec![net(
            "wood; rattan",
            vec![
                pick("hardwood", 0.62),
                pick("wood (plant material)", 0.609),
                pick("rattan", 0.563),
                pick("oak (wood)", 0.513),
                pick("olive (wood)", 0.496),
            ],
        )];
        let kinds = HashMap::from([
            ("hardwood".to_string(), "wood; rattan".to_string()),
            (
                "wood (plant material)".to_string(),
                "wood; rattan".to_string(),
            ),
            ("rattan".to_string(), "wood; rattan".to_string()),
            ("oak (wood)".to_string(), "wood; rattan".to_string()),
            ("olive (wood)".to_string(), "wood; rattan".to_string()),
        ]);
        let sugs = suggestions_with_alternates(
            vec![pick("wood (plant material)", 0.609)],
            &groups,
            &kinds,
            5,
        );
        assert_eq!(sugs[0].value, "wood (plant material)");
        assert!(sugs[0].picked);
        assert_eq!(sugs[0].kind.as_deref(), Some("wood; rattan"));
        assert_eq!(
            sugs[1..]
                .iter()
                .map(|s| (s.value.as_str(), s.picked, s.kind.as_deref()))
                .collect::<Vec<_>>(),
            [
                ("hardwood", false, Some("wood; rattan")),
                ("rattan", false, Some("wood; rattan")),
                ("oak (wood)", false, Some("wood; rattan")),
                ("olive (wood)", false, Some("wood; rattan")),
            ]
        );
    }

    #[test]
    fn suggestions_with_alternates_mark_multi_picks_and_dedupe_cross_group() {
        // Multi-kind field: one recorded pick per kind (cosine-desc among
        // picks), and a term that surfaces in two groups' nets is neither
        // duplicated nor offered as an alternate of itself — it keeps the
        // kind it was recorded under, never an alternate group's kind.
        let groups = vec![
            net(
                "wood",
                vec![
                    pick("wood (plant material)", 0.609),
                    pick("oak (wood)", 0.513),
                ],
            ),
            net(
                "rattan",
                vec![pick("rattan", 0.563), pick("wood (plant material)", 0.336)],
            ),
        ];
        let kinds = HashMap::from([
            ("wood (plant material)".to_string(), "wood".to_string()),
            ("oak (wood)".to_string(), "wood".to_string()),
            ("rattan".to_string(), "rattan".to_string()),
        ]);
        let sugs = suggestions_with_alternates(
            vec![pick("rattan", 0.563), pick("wood (plant material)", 0.609)],
            &groups,
            &kinds,
            5,
        );
        let picked: Vec<(&str, Option<&str>)> = sugs
            .iter()
            .filter(|s| s.picked)
            .map(|s| (s.value.as_str(), s.kind.as_deref()))
            .collect();
        assert_eq!(
            picked,
            vec![
                ("wood (plant material)", Some("wood")),
                ("rattan", Some("rattan")),
            ]
        );
        let alternates: Vec<(&str, Option<&str>)> = sugs
            .iter()
            .filter(|s| !s.picked)
            .map(|s| (s.value.as_str(), s.kind.as_deref()))
            .collect();
        assert_eq!(alternates, vec![("oak (wood)", Some("wood"))]);
    }

    #[test]
    fn suggestions_with_alternates_with_no_picks_yields_alternates_only() {
        // Validation matched nothing (empty record path): the shortlist is
        // still offered as choices — nothing is auto-recorded either way.
        let groups = vec![net("wood", vec![pick("wood (plant material)", 0.609)])];
        let kinds = HashMap::from([("wood (plant material)".to_string(), "wood".to_string())]);
        let sugs = suggestions_with_alternates(Vec::new(), &groups, &kinds, 5);
        assert_eq!(sugs.len(), 1);
        assert!(!sugs[0].picked);
        assert_eq!(sugs[0].value, "wood (plant material)");
        assert_eq!(sugs[0].kind.as_deref(), Some("wood"));
    }

    #[test]
    fn suggestions_with_alternates_slice_alternates_to_the_shortlist() {
        // The judge sees the group's full net, but the review dropdown offers
        // only the field's shortlist per kind: the top `shortlist` candidates
        // (the pick itself excluded, cosine-ranked).
        let groups = vec![net(
            "wood",
            vec![
                pick("wood (plant material)", 0.609),
                pick("hardwood", 0.62),
                pick("rattan", 0.563),
                pick("oak (wood)", 0.513),
            ],
        )];
        let kinds = HashMap::from([
            ("wood (plant material)".to_string(), "wood".to_string()),
            ("hardwood".to_string(), "wood".to_string()),
            ("rattan".to_string(), "wood".to_string()),
            ("oak (wood)".to_string(), "wood".to_string()),
        ]);
        // shortlist = 3: the group's top 3 are wood (picked), hardwood,
        // rattan — oak (rank 4) is beyond the slice and not offered.
        let sugs = suggestions_with_alternates(
            vec![pick("wood (plant material)", 0.609)],
            &groups,
            &kinds,
            3,
        );
        assert_eq!(
            sugs.iter().map(|s| s.value.as_str()).collect::<Vec<_>>(),
            ["wood (plant material)", "hardwood", "rattan"]
        );
    }

    #[test]
    fn resolved_group_kinds_folds_a_collapsed_group_under_the_survivor() {
        // Judge named three kinds; the same-kind collapse folded "oak" into
        // "wood" — the recorded kinds are wood and rattan, so the oak group's
        // shade follows the survivor and no third kind can render.
        let winners = vec![
            Some(pick("wood (plant material)", 0.609)),
            Some(pick("oak (wood)", 0.55)),
            Some(pick("rattan", 0.563)),
        ];
        let groups = vec![
            net("wood", vec![pick("wood (plant material)", 0.609)]),
            net("oak", vec![pick("oak (wood)", 0.55), pick("ash", 0.4)]),
            net("rattan", vec![pick("rattan", 0.563)]),
        ];
        let winner_kinds = HashMap::from([
            ("wood (plant material)".to_string(), "wood".to_string()),
            ("oak (wood)".to_string(), "oak".to_string()),
            ("rattan".to_string(), "rattan".to_string()),
        ]);
        let fold = HashMap::from([(
            "oak (wood)".to_string(),
            "wood (plant material)".to_string(),
        )]);
        let recorded: HashSet<String> =
            ["wood (plant material)".to_string(), "rattan".to_string()].into();
        let kinds = resolved_group_kinds(&winners, &groups, &winner_kinds, &fold, &recorded);
        assert_eq!(
            kinds.iter().map(|k| k.as_deref()).collect::<Vec<_>>(),
            [Some("wood"), Some("wood"), Some("rattan")]
        );
    }

    #[test]
    fn resolved_group_kinds_drops_groups_orphaned_by_the_cap_or_gate() {
        // Cap 2 with three groups: the third group's pick was cut, so it is
        // not a kind — it contributes no shade and no candidates.
        let winners = vec![
            Some(pick("a1", 0.7)),
            Some(pick("b1", 0.6)),
            Some(pick("c1", 0.5)),
        ];
        let groups = vec![
            net("a", vec![pick("a1", 0.7)]),
            net("b", vec![pick("b1", 0.6)]),
            net("c", vec![pick("c1", 0.5)]),
        ];
        let winner_kinds = HashMap::from([
            ("a1".to_string(), "a".to_string()),
            ("b1".to_string(), "b".to_string()),
            ("c1".to_string(), "c".to_string()),
        ]);
        let recorded: HashSet<String> = ["a1".to_string(), "b1".to_string()].into();
        let kinds =
            resolved_group_kinds(&winners, &groups, &winner_kinds, &HashMap::new(), &recorded);
        assert_eq!(
            kinds.iter().map(|k| k.as_deref()).collect::<Vec<_>>(),
            [Some("a"), Some("b"), None]
        );
    }

    #[test]
    fn resolved_group_kinds_with_nothing_recorded_keeps_every_kind() {
        // Pure choice list: nothing recorded, every group offers its own
        // shortlist under its own phrase.
        let groups = vec![
            net("a", vec![pick("a1", 0.7)]),
            net("b", vec![pick("b1", 0.6)]),
        ];
        let kinds = resolved_group_kinds(
            &[],
            &groups,
            &HashMap::new(),
            &HashMap::new(),
            &HashSet::new(),
        );
        assert_eq!(
            kinds.iter().map(|k| k.as_deref()).collect::<Vec<_>>(),
            [Some("a"), Some("b")]
        );
    }

    #[test]
    fn candidate_kinds_skips_orphan_groups_and_recorded_terms() {
        // The cap-orphan "c" group contributes nothing even though its
        // candidates exist; the recorded pick keeps its assigned kind.
        let picked = vec![pick("a1", 0.7), pick("b1", 0.6)];
        let groups = vec![
            net("a", vec![pick("a1", 0.7), pick("a2", 0.4)]),
            net("b", vec![pick("b1", 0.6)]),
            net("c", vec![pick("c1", 0.5), pick("c2", 0.3)]),
        ];
        let group_kinds = vec![Some("a".to_string()), Some("b".to_string()), None];
        let winner_kinds = HashMap::from([
            ("a1".to_string(), "a".to_string()),
            ("b1".to_string(), "b".to_string()),
            ("c1".to_string(), "c".to_string()),
        ]);
        let recorded: HashSet<String> = ["a1".to_string(), "b1".to_string()].into();
        let kinds = candidate_kinds(&picked, &groups, &group_kinds, &winner_kinds, &recorded);
        assert_eq!(kinds.len(), 3); // a1, b1 (recorded) + a2 (alternate)
        assert_eq!(kinds.get("a2").map(String::as_str), Some("a"));
        assert!(!kinds.contains_key("c1") && !kinds.contains_key("c2"));
    }
}
