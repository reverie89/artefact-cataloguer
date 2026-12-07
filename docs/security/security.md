# Security and renderer trust

Read before touching Tauri commands, `src-tauri/capabilities/`, CSP, secrets or logging. `AGENTS.md` carries the hard bans.

- Treat the renderer as untrusted. Validate all paths, payloads, and IDs
  received by Tauri commands; do not accept arbitrary absolute paths from the
  renderer when an opaque ID or lookup can be used.
- Provider base URLs are untrusted input too: every request site validates
  through `validated_base_url` (`src-tauri/src/ai/transport.rs`) — http(s)
  only, no embedded `user:pass`, plain `http` only for localhost/LAN hosts,
  and the shared client's redirect policy holds hops to the same rule. The
  zod schema stays deliberately tolerant of hand-edited files (a rejecting
  schema would reset settings on load); Rust is the enforcement point and the
  save UI mirrors the rule for early feedback only.
- LLM-returned open-field text is bounded at parse (`MAX_OPEN_VALUE_CHARS` in
  `ai/response.rs`): control characters stripped (newlines/tabs kept) and a
  20,000-character cap with a truncation warning, so a hijacked open field
  can't carry arbitrary bulk into the export. Vocab terms stay
  candidate-grounded and need no bound.
- Keep `src-tauri/capabilities/` permissions, filesystem scope, CSP, and
  secret handling as narrow as practical. Keep CSP enabled and restrictive
  unless a task proves a specific exception is needed.
- Secrets live in the `.env` file beside settings.json — never in
  settings.json, never in code, never committed. Never commit API keys,
  tokens, personal data, local settings, or generated temp images. Do not log
  raw API keys, authorization headers, image bytes, or full user files.
