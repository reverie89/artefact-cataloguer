# Using Artefact Cataloguer

A hands-on guide to the app: importing your museum spreadsheet, configuring
an AI provider, running the cataloguing queue, and exporting the result. For
installation, see "Quick Start" in the [README](../../README.md). This guide
avoids repeating that page: it goes deeper on the settings screens and what
to do when something doesn't work.

## The short version

1. Import one or more `.xlsx` artefact spreadsheets.
2. In Settings → Model Providers, add a vision provider, enter its base URL,
   API key and model, and mark it active.
3. Click **Start**. Each row is catalogued by AI: you get ranked term
   suggestions for your controlled-vocabulary fields and text answers for
   open fields.
4. Review each row: accept a suggestion, pick from the dropdown, or type a
   value.
5. Click **Export** to save the finished rows as `.xlsx`.

## Where your data lives

Everything the app stores sits in the folder next to the app itself, not in a
hidden system folder. That means a portable install is a folder you can copy,
and a backup is a file copy.

| File or folder | What it is |
|---|---|
| `settings.json` | All settings: providers, fields, prompts, theme, zoom |
| `.env` | Your API keys, one line per provider |
| `vocab_files/` | The vocabulary lists you uploaded, as you uploaded them |
| `vocab_db/` | The embedded vocabulary indexes the AI searches against |
| `tmp/artefact-cataloguer/` | Extracted artefact images for this session |

Two things follow from this:

- **Keep the app in a writable folder.** The portable Windows exe, in
  particular, needs to be able to write next to itself.
- **Extracted images are session data.** The `tmp/` folder is wiped every
  time the app starts and when it quits. Export before you quit, or re-import
  the spreadsheet in a later session to get the images back.

## The top bar

The bar at the top of every screen shows the active provider's name and
model, or "Enable AI in Settings first" when none is active. Next to it:

- **Logs Viewer** (the activity icon): opens a drawer with every request the
  app has made, including the exact prompts and replies. A red badge counts
  errors. Nothing sensitive is shown: keys are masked and images are replaced
  with size markers.
- **Zoom** (A− / A+): scales the whole interface between 70% and 150%.
- **Theme** (sun/moon): switches between dark and light. Dark is the default.
- **Settings**: opens the settings screen. The back button returns to the
  main screen.

## Importing a spreadsheet

Drag one or more `.xlsx` files onto the upload panel, or use the file picker.
Each file is validated and parsed immediately; its records appear in the
results panel as **Ready** rows, grouped under the file's name, with embedded
images extracted automatically. A file with problems fails loudly: a card
lists what's wrong, and nothing from that file is catalogued.

Columns are matched by your settings (see "Artefact File tab" below): by
default each configured column is found by its header text, ignoring case and
extra spaces. If you switch a column to "Column Letter" mode, it's read from
that spreadsheet column position instead. Two columns with the same header
name are rejected.

## Configuring an AI provider

Open Settings → Model Providers. You need two kinds of provider:

**A vision provider** does the looking and writing: it describes each
artefact, proposes catalogue terms, and validates them. Add a card with:

- **Base URL** of an OpenAI-compatible, Anthropic, or Gemini endpoint, or a
  fully custom request URL. Use an `https://` address — plain `http://`
  connects only to localhost and LAN addresses (a local model server).
- **API family** (`openai`, `anthropic`, `gemini`, or `custom`). This decides
  how the app authenticates and which endpoint paths it calls. `custom` means
  the app sends your exact request body to the base URL as-is, so it fits
  gateways none of the families cover.
- **API key** and **Model**. Use **Test Connection** to check the URL and
  key; it also fills the model dropdown from what the provider offers
  (custom providers have no test: the model name is yours to type).
- Optionally a **requests per minute** cap. The app spaces calls to stay
  under it, and retries rate-limit and server errors on its own, waiting as
  long as the provider asks.
- Optionally a **thinking effort** for models that support reasoning.

Mark one provider **active**. Cataloguing uses the active one.

**An embedding provider** does the matching: it turns terms and images into
vectors so the app can find which vocabulary terms resemble the artefact. It
must accept both text and images. The same fields apply (families:
`openai`, `gemini`, `custom`); mark one active as well.

**About your API key.** Keys are stored in the `.env` file next to the app,
never inside `settings.json`. You can copy `settings.json` between machines
and the keys stay behind.

## Running the cataloguing queue

Click **Start** (per row, per group, or for everything Ready in the header).
The queue drains one AI call at a time, in the order rows were queued.

Each row walks the pipeline; you can watch the steps in the row's flow
display:

1. **Artefact analysis.** The vision model receives the image and your row's
   data, describes the artefact, and proposes values for every field.
2. **Component partition** (multi-value fields only). A second, concurrent
   call decides what distinct parts the artefact has: the two woods in one
   inlay, the three figures in one scene.
3. **Retrieval.** Each component is embedded and searched against your synced
   vocabulary indexes. No AI involved: this is pure similarity ranking, so it
   carries no per-call cost beyond the embedding provider's.
4. **Validation.** The vision model sees every candidate term with its
   definition and picks at most one per component. This step always runs.

Results stream in live per field: controlled-vocabulary suggestions with
cosine similarity bars, open fields with the model's text answer.

**Stopping and retrying.** **Stop** cancels the calls in flight and returns
queued rows to Ready. A failed row marks only itself as errored; the queue
continues. **Retry** re-queues a row (your manual selections are kept);
**Retry all** in the header re-queues every failed row at once. Cancelled
rows can be started again the same way.

## Reviewing results

Expand a row to see each field's suggestions. For a controlled-vocabulary
field the recorded suggestions arrive pre-selected; you can accept the AI
pick, choose any other term from the dropdown
(shortlisted candidates appear as alternates with their similarity bars), or
type nothing: the field can only ever hold terms from your own lists, so when
nothing matched, it stays empty with a note. Rows are tinted by kind, so a
pick and its alternatives read as one group; hovering names the kind.

Click an image to open the lightbox: zoom in and out, reset, and a live
percentage readout.

Delete a single record with its row's delete button, or a whole imported
file's records with the group's delete button. Both confirm first.

## Exporting

Click **Export** and choose where to save. The finished (**done**) rows are
written as a native `.xlsx`: the Artefact File columns you've toggled on come
first, then the catalogue fields, then the image column with the extracted
photos embedded per row. Cells that could be mistaken for formulas are
escaped automatically, so spreadsheet apps treat them as text.

## Settings, tab by tab

### Artefact File

Maps your spreadsheet's columns for the app and the AI.

- Add the columns you care about and toggle which are sent to the AI
  (**Include for AI**) and which appear in exports.
- Give a column prompt text to guide the model ("this is the accession
  number, read it verbatim").
- The **image column** is special and cannot be deleted: it is designated by
  its role, not its name, so set its header to match your spreadsheet
  ("Image", "Fotos", anything). The app extracts its embedded pictures rather
  than reading text, and the image is always sent to the AI — the row's
  photo cell may not be empty: an import whose sheet lacks the image
  column's header is rejected, and a row with an empty photo cell fails with
  a named error until a photo is attached. Its **Prompt Instruction** guides
  the AI's internal description of the artefact (used when validating term
  picks); leave it blank to fall back to the app's default wording.
- Choose per column whether it's identified by **Header Text** or by
  **Column Letter**.
- The **System Prompt** (behind the override toggle) is the persona and
  judgement guidance of the analysis call. The reply format is fixed and
  appended by the app — it cannot be edited here, so it can never drift
  against your wording. **Preview** shows the exact prompt the app will send.

### Cataloguing Fields

Defines the catalogue fields themselves. Two types:

- **Open fields** get a free-text answer taken from the model's reply
  (for example "Date/Period").
- **Vocabulary fields** are constrained to your term lists. Bind one or more
  vocabulary sources to the field, and give it a prompt instruction: for a
  multi-value field this is also its counting definition ("substances for
  Material, record at their basic level").

Per vocabulary field you can set:

- **Distinct components**: how many terms may be recorded. 1 (the default)
  records only the top validated pick; 2 or more records one per distinct
  component; 0 means unlimited. This number never reaches the AI, so there is
  nothing to pad to.
- **Net and shortlist overrides**: how many candidates retrieval fetches
  (default 50) and how many alternates the review dropdown shows (default
  3). Leave blank to use the global values.

The **Partition Prompt** (override toggle) is the preamble of the component
judge. **Preview** shows the exact call.

### Vocabulary Lists

Your controlled vocabularies. Add a **source** (one vocabulary, possibly
several files), then upload `.csv`, `.xlsx` or `.xls` files into it.

- Every column gets a role from its header: **Term** (the identity, exactly
  one per source), **Label** (what dropdowns display), **Enrich** (extra text
  that reaches the embedding so "kris: a dagger" matches better), or unused.
- **Sync** builds the searchable index. It refuses while the files contain
  problem rows: records with content but an empty Term cell, or the same term
  appearing twice. The editor table lists those rows at the top so you can
  fix or delete them, then sync again.
- The table is editable: add rows, edit cells, add or remove columns from the
  header. Writes go straight back to the stored file.
- **Enrich empty cells** runs a guided AI pass per file: it fills only empty
  Enrichment cells, never touches filled ones, and writes the results into
  the file itself.
- Removing a file or a whole source also clears its embedded index if one
  exists. **Flush** drops an index without touching the files.
- Legacy `.xls` files are read-only. Export as `.xlsx` to edit them.

If you switch to a different embedding model, sources synced with the old
model are marked stale; sync them again so similarities stay meaningful.

### Model Providers

The vision and embedding provider lists described above, with drag to
reorder, one active per list, per-provider connection tests, and per-provider
rate caps. Deleting a provider leaves its key line in `.env` behind; it's
harmless.

### About

What the app does and how to use it, in brief. The app version shows at the
top of the settings screen, next to the tabs.

## Troubleshooting

**"Enable AI in Settings first"** and Start is blocked. Add a vision provider
and mark it active (Settings → Model Providers).

**Test Connection fails.** Check the base URL (it should be the API root, for
example `https://api.example.com/v1`) and the key. The app names the failure
it got; a 401 means the key, a 404 or "not found" usually means the URL.

**Save says the base URL must be https.** Plain `http://` is accepted only
for localhost and LAN addresses (a self-hosted model server); remote
providers need `https://` so the API key never crosses the network
unencrypted.

**An open answer came back shortened, with a warning in the log.** Free-text
answers longer than 20,000 characters are trimmed (the row keeps the first
part plus an ellipsis). If your field is meant to produce very long
structured text, split it into two fields.

**A row fails with "returned an unrecognized response (no XML tags)".** The
configured model isn't doing the job: free router endpoints and moderation
models answer with plain text. Pick a vision-capable instruct model.

**A row fails with an image-embedding error.** Your embedding model doesn't
accept images, and the pipeline always embeds the artefact photo. Pick a
multimodal embedding model (Test Connection on embedding providers tells you
which advertised models take images).

**Sync refuses.** The files still contain problem rows: a record with content
but an empty Term cell, or a term that appears more than once. Open the file
in the editor; the problem rows sit at the top. Fix or delete them and sync
again.

**Sync reports a missing file.** A file listed in your settings isn't in the
app's `vocab_files/` folder, typically after copying `settings.json` to
another machine. Re-upload the file, then sync.

**A source is marked stale after a model switch.** That's intended: its index
was built with a different embedding model. Sync it again under the active
model.

**Vocab field stayed empty with "no candidate".** The search found nothing
close in that source. Check the source is synced, and consider adding
Enrichment text so related terms match.

**A cancelled row shows as cancelled, not failed.** Cancel is not an error.
Retry queues it again.

**The app started with everything reset.** Your `settings.json` couldn't be
read. The app never deletes it: look beside the app for
`settings.json.corrupt-<number>`, which is your previous file. You can
recover values from it by hand.

**Everything looks too small or too large.** Use the A− / A+ zoom control in
the top bar.

## Glossary

- **Vision provider**: the chat/vision AI that analyses artefacts and
  validates terms. One is active at a time.
- **Embedding provider**: the multimodal model that turns terms, components
  and images into vectors for similarity search.
- **Vocabulary source**: one controlled vocabulary, its uploaded files plus
  its embedded index.
- **Term, Label, Enrich roles**: per-column jobs in a vocabulary file. The
  term is the identity; the label is display text; enrichment columns feed
  extra context into the embedding.
- **Component**: one distinct part of an artefact, as decided by the
  partition judge for multi-value fields.
- **Candidate net (net)**: how many candidates retrieval fetches per
  component before validation (default 50). Wide by design: fetching wide is
  retrieval's job, choosing is validation's.
- **Shortlist**: how many of those candidates appear as alternates in the
  review dropdown (default 3).
- **Partition judge**: the concurrent AI call that names an artefact's
  distinct components for multi-value fields. Falls back to splitting on
  semicolons if it fails.
- **Kind**: the component group a suggestion belongs to. A row's tint is
  its kind.
- **Similarity**: the cosine similarity between the component's embedding
  and the term's, shown as the suggestion bar. It measures vector closeness,
  not the model's confidence.
- **Staged file**: a vocabulary file as stored in the app's folder. The
  editor writes straight to it, and sync reads from it.
