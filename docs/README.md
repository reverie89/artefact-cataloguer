# Docs

One folder per topic; this table routes into them. Read [`AGENTS.md`](../AGENTS.md) first; it carries what always applies.

## Read when

| Touching | Read |
| -------- | ---- |
| Adding, moving or splitting files; naming; module boundaries; comments and docstrings | [`conventions.md`](conventions/conventions.md) |
| Tauri commands, capabilities, CSP, secrets, logging | [`security.md`](security/security.md) |
| Writing a plan, proposing a fix, extracting shared code, changing the pipeline | [`plans.md`](plans/plans.md) |
| Any UI, tokens, primitives, form fields, user-facing text | [`design/`](design/README.md) |
| The pipeline's shape | the normative diagram in [`architecture/pipeline.md`](architecture/pipeline.md) |
| Using the app day to day: settings tabs, syncing vocabulary, export, troubleshooting | [`manual.md`](manual/manual.md) |
| How the app is built: trust model, state flow, module map, on-disk layout, pipeline stages → code | [`architecture.md`](architecture/architecture.md) |
| Adding or changing a Tauri command or event; the renderer↔Rust contract | [`commands.md`](architecture/commands.md) |
