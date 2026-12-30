# 04 — Curated sources and bulk import

## Purpose and user-visible outcome

Spec 04 makes the shelf real. After an administrator imports the approved fixture, readers can browse a bounded Library of approved small-web articles — title, linked source, domain, attribution label, and at most a short excerpt — with zero agent involvement, zero model calls, and zero network fetches. The room's durable library exists before any agent acts (PC-02, PC-08).

The operator experience is a repeatable, honest, resumable import: re-running the same fixture creates no duplicates, an interrupted run resumes from persisted progress, counters reflect only committed work, and rejected rows are reported with stable reasons instead of being silently dropped or partially written.

This spec defines the fixture format, per-source attribution/reuse-terms evidence, exact URL canonicalization and deduplication, the bounded chunked import protocol, and failure/resume/error behavior. It does **not** approve any actual source, article, or terms conclusion, and does not authorize deployment, crawling, or any networked ingestion.

## Scope and explicit non-goals

In scope:

- Versioned local fixture format (v1), validation rules, and a pre-import validator report.
- Per-source attribution and reuse-terms manifest, and the approval gate it mechanically enforces.
- Deterministic canonical URL normalization, fixture-level duplicate detection, and transactional import deduplication (DM-03).
- Admin-gated chunked import protocol over the spec 02 `candidateArticles` and `importBatches` tables: claim, continuity cursor, chunk apply, complete/fail/cancel/resume, and withdrawal helpers.
- Exact counter semantics, row-level outcomes, admin import-progress subscription, and the public projection boundary for imported records.

Out of scope:

- Choosing the actual 50 articles, sources, attribution texts, or reuse-terms conclusions — `blocked-by: builder decision`. This spec defines the container and the gate, never the content.
- Starter/editor post creation and feed/Library presentation (specs 02/05). Import MUST NOT create posts; the separate admin-gated `seedEditorCuratedPost` operation (spec 02) requires an already-imported shelf (DM-05).
- Runtime allowlist enforcement for source suggestions, moderation, report/block controls, and retention/deletion policy (spec 10). This spec's manifest is import-time evidence, not the runtime allowlist.
- RSS/Atom/JSON Feed refresh, crawling, scheduled ingestion, or any automatic source acquisition (later work, separately gated per DESIGN).
- Model/provider/budget mechanics (spec 08); authentication provider and admin bootstrap (spec 03); the visual Library map.
- Fetching any URL — for validation or otherwise — during import, validation, or tests.

## Fixture format and approval manifest

The fixture is a checked-in, hand-curated data file — never a scrape, never a dump of the session-local blog index, and never fetched at runtime.

**File conventions**

- Location: a documented `fixtures/` directory in the repository. Fixture files are hand-maintained source, not generated output (SF-05).
- Format: JSON, UTF-8, one top-level object with `fixtureVersion: 1`. All strings in the file are **data, not instructions**: no template evaluation, no markup interpretation, no field is ever executed or prompt-trusted (IDEA invariant 2).
- A fixture contains no secrets, no credentials, no full article bodies, and no field capable of carrying one (DM-02).

**Schema (fixtureVersion 1)**

```json
{
  "fixtureVersion": 1,
  "sources": [
    {
      "sourceKey": "example-blog",
      "sourceName": "Example Blog",
      "siteUrl": "https://example-blog.example/",
      "attributionNote": "required non-empty: how this source must be credited",
      "termsNote": "required non-empty: what reuse terms were checked, scope, and review date",
      "approved": true,
      "approvedBy": "required non-empty when approved",
      "approvedAt": 1730000000000
    }
  ],
  "articles": [
    {
      "url": "https://example-blog.example/posts/hello",
      "attributionUrl": "optional; attribution target if it differs from url",
      "title": "Hello, small web",
      "sourceKey": "example-blog",
      "excerpt": "optional short supplied snippet",
      "publishedAt": 1730000000000,
      "language": "en"
    }
  ]
}
```

**Validation rules (enforced by a shared validator before approval and again per row at import)**

- `sourceKey`: bounded slug (`[a-z0-9-]{1,64}`), unique within `sources`; every article's `sourceKey` MUST reference an existing manifest entry whose `approved` is `true` with non-empty `approvedBy`/`approvedAt`.
- `articles`: exactly `FIXTURE_ARTICLE_COUNT` (50, locked by IDEA/DESIGN) records for any `fixtureVersion: 1` file; two articles canonicalizing to the same URL is a fixture error (`duplicate_in_fixture`).
- `url`/`attributionUrl`: must pass canonicalization validation (below); `title`: trimmed, non-empty, single-line, bounded; `excerpt`: bounded plain-text snippet; `publishedAt`: integer epoch ms within a documented past/future tolerance; `language`: bounded language-tag-shaped string.
- Bounds live as named constants in one documented module (`importLimits`): `FIXTURE_ARTICLE_COUNT = 50`, `MAX_TOTAL_RECORDS`, `MAX_URL_CHARS` (default 2048), `MAX_TITLE_CHARS` (default 300), `MAX_EXCERPT_CHARS` (default 500), `MAX_SOURCE_NAME_CHARS` (default 100), `MAX_NOTE_CHARS` (default 500), `MAX_LANGUAGE_CHARS` (default 35), `MAX_BATCH_CHUNK_RECORDS` (default 10), `MAX_WITHDRAW_SCAN` (default 500). These are engineering constants, changeable in one place with tests updated — none is a product pacing, spend, or provider decision. Tests read the constants rather than hard-coding values.
- The validator produces a full row report (per-row outcome or reason code) and MUST complete before a fixture can be considered approved for import. Approval gate: a fixture with any invalid row, any unapproved/missing source entry, or any internal duplicate MUST NOT be imported; the import path still defensively re-validates each row (below).

**batchKey derivation (content-addressed)**

- `batchKey = "fixture-v" + fixtureVersion + "-" + first 12 hex chars of SHA-256 of the exact file bytes`.
- Deterministic and content-addressed: the same fixture always yields the same key (so re-import is an idempotent no-op), and any changed content yields a new key (satisfying DM's "a changed fixture requires a changed batch key"). Derivation MUST NOT use timestamps, counters, or random values.
- The import boundary validates `batchKey` shape (bounded, pattern-checked) but cannot recompute the hash (it never sees the whole file); derivation correctness is runner discipline proven by tests.

## Requirements

- **CS-01 — Local approved fixture only:** import consumes only a checked-in fixture file supplied through the admin boundary. No import, validation, canonicalization, or withdrawal path may fetch a URL, resolve DNS, or contact any network or model service. The session-local research index MUST NOT be copied into any fixture or table. **Test:** instrumented fake network/model counters remain zero across every import-path test.
- **CS-02 — Fixture format v1:** the validator enforces the full schema above, including the exactly-50 rule, bounds, enum-shaped fields, and manifest completeness, and reports every offending row with a stable reason code. **Test:** table-driven valid/invalid fixtures cover each rule, including boundary-length values read from `importLimits`.
- **CS-03 — Attribution and reuse-terms gate:** the v1 claim boundary MUST require a bounded approved-source manifest, persist that manifest immutably on the batch, and refuse any fixture containing an article whose source is missing or not fully approved. Every chunk resolves `sourceName` from the persisted manifest (never from per-article caller text or a row-supplied override), and every persisted candidate retains a working attribution link. The excerpt is a bounded supplied snippet; no schema field can hold a full article body. A resume whose manifest/digest differs from the claimed batch is rejected. **Test:** missing/unapproved/mismatched-resume manifests are refused; chunk resolution against the persisted manifest yields the expected `sourceName`; record fixtures show attribution fields present and no body-sized text anywhere.
- **CS-04 — Deterministic canonicalization and public-ID derivation:** the canonicalization helper implements the exact algorithm below, is a pure function with no I/O, and SHOULD live in a compiled ReScript module consumed by both the Node-side validator and the Convex TypeScript boundary. Both contexts MUST produce byte-identical output for the same input. During canonicalization/validation, after deriving `canonicalUrl`, the server derives and stores one canonical immutable public identifier: `articlePublicId = lowercase(first 16 hexadecimal characters of SHA-256(canonicalUrl))`, a lowercase 16-character hex string with no URL material. The derivation is deterministic, so the same canonical URL always yields the same `articlePublicId`. Internal Convex document IDs remain internal and are never published. **Test:** a fixed case table plus the fixed-point property `canonicalize(canonicalize(x)) === canonicalize(x)`; a local Convex-bundle check compares boundary-side outputs against the Node-side table (extends the SF-03 proof pattern); public-ID derivation is byte-identical in Node and the Convex bundle.
- **CS-05 — Canonical deduplication and public-ID uniqueness:** candidate insertion MUST perform an indexed lookup on `by_canonicalUrl` and the insert in one transaction, so concurrent or repeated imports produce exactly one record per canonical URL. It MUST also enforce uniqueness of the stored `articlePublicId` transactionally. If two different canonical URLs derive the same public ID, the colliding import row is rejected with the stable reason code `public_id_collision`; the existing record is never silently overwritten, and the colliding row is never persisted. **Test:** canonical-equivalent URL pairs (case, default port, fragment, empty path) yield one record under concurrent import simulations; a forced public-ID collision is rejected with `public_id_collision` and leaves the existing record unchanged.
- **CS-06 — Admin-gated import:** every import mutation (claim, chunk, complete, fail, cancel, withdraw, progress query) requires an active admin grant per spec 03; anonymous and non-admin callers receive the generic denial with zero records and zero side effects. **Test:** fake-identity sweeps over each mutation with visitor/non-admin principals.
- **CS-07 — Bounded chunks and honest progress:** import proceeds in chunks of at most `MAX_BATCH_CHUNK_RECORDS` rows; the configured size MUST stay within the Convex platform's documented transaction limits as verified by local checks, with the chosen value and justification documented. Counters advance only in the transaction that commits the corresponding rows; simulated or speculative progress is forbidden. **Test:** chunked import of a synthetic 50-record fixture yields exact intermediate counts; no counter ever exceeds `totalRecords`.
- **CS-08 — Claim/resume continuity:** batch claim is transactional and idempotent on `batchKey`; each chunk MUST be applied against the persisted cursor (continuity check). A stale/incorrect cursor is a typed error; the caller MUST then re-read batch state and resume from the persisted cursor. Progress survives process death, lost responses, and restarts without duplicate writes. **Test:** injected failure and simulated lost-response scenarios resume from persisted state with no duplicates and no skipped rows.
- **CS-09 — Refreshable-field policy:** on an existing **active** record, re-import may update only `title`, `excerpt`, `publishedAt`, and `language`. `articlePublicId`, `canonicalUrl`, `sourceUrl`, `sourceName`, `domain`, `approvedAt`, and status are immutable to import. A row whose attribution fields conflict with the stored record is rejected (`attribution_conflict`), never last-write-wins. A row matching a **withdrawn** record is rejected (`record_withdrawn`); import MUST NEVER reactivate or modify a withdrawn record. **Test:** refresh, unchanged, attribution-conflict, and withdrawn-conflict cases assert exact stored-field diffs.
- **CS-10 — Failure, cancellation, and bounded retries:** failed and cancelled batches preserve committed counts/cursor; resume is always explicit (re-claim); runner reconciliation after an error is bounded (one state re-read/resend attempt, then stop and report). No automatic unbounded retry exists anywhere in the import path. **Test:** injected database failure, cancellation mid-run, resume determinism, and runner stop-after-bound behavior.
- **CS-11 — Import is inert beyond the shelf:** import writes `candidateArticles` rows and its own `importBatches` bookkeeping only. It MUST NOT create posts, comments, suggestions, agent records, runs, or reservations; MUST NOT trigger starter seeding, suggestion processing, or any agent work; and MUST NOT be blocked by the global model-budget pause (which governs model calls only). **Test:** full-database state assertions before/after import show exactly the shelf and batch deltas and nothing else.
- **CS-12 — Withdrawal and removal support:** administrators can withdraw a single record or all active records sharing a stored `sourceName` (bounded scan under `MAX_WITHDRAW_SCAN`, refusing to run unbounded), setting `withdrawnAt` and a `withdrawalReason` (`source_request` supports terms-driven removal). Withdrawal excludes records from active shelf browsing and agent candidate selection, preserves attribution, and never deletes history (DM-12/DM-14). **Test:** withdraw-by-source behavior, exclusion from active listings/candidate selection, and import-after-withdrawal non-resurrection.
- **CS-13 — Projections and observability:** the public shelf/Library projection of an imported record is limited to `articlePublicId` (the canonical immutable identifier published for use in public projections and links), `title`, `domain`, attribution link (`sourceUrl`), `sourceName`, and optional `excerpt`/`publishedAt`; `articlePublicId` is the only article identifier exposed by any public query or subscription, while `importBatchId`, approval/withdrawal bookkeeping, and internal article document ids MUST NOT appear (IA-08). Import progress is admin-only (IA-09) and exposes state/counts/cursor/error codes plus the non-secret manifest digest — never rejected row payloads, free-text manifest notes, or secrets. **Test:** projection and subscription-frame fixtures assert that `articlePublicId` is present, internal article identifiers are omitted, and no other omitted field appears.

## Canonical URL normalization — exact algorithm

Input: a supplied URL string. Steps, in order, using a pinned WHATWG-compatible URL parser (the parser/behavior is locked by the test table):

1. Trim surrounding whitespace. Reject the empty string and strings exceeding `MAX_URL_CHARS`.
2. Parse. Reject: unparseable input, empty host, any scheme other than `http:` or `https:`, and any URL containing userinfo (`user:pass@host`) — credentials in a shelf link are invalid, not normalized away.
3. Normalize host: lowercase; IDNA/punycode canonical form exactly as emitted by the pinned parser (test-locked for Unicode hosts).
4. Remove the port iff it is the scheme's default (80 for http, 443 for https).
5. Remove the fragment entirely.
6. Use the parser's path as emitted (this includes its dot-segment normalization); if the path is empty, use `/`.
7. Preserve the query string verbatim, including a lone `?`. **No query-parameter stripping occurs in this slice**; any future tracking-parameter removal requires an explicitly enumerated fixed list with tests (DM-02).
8. Reconstruct and return the canonical string. Do no other rewriting: percent-encoding is preserved verbatim, trailing slashes on non-empty paths are not folded, and no scheme/host/path "cleanup" beyond steps 1–7 is permitted. Two URLs differing only in such cosmetic ways MAY remain distinct records; determinism, not aggressiveness, is the goal.

Derived fields: `canonicalUrl` is the algorithm output; `articlePublicId` is `lowercase(first 16 hexadecimal characters of SHA-256(canonicalUrl))` and is derived during canonicalization/validation before storage; `domain` is the canonical host (never trusted from caller input); `sourceUrl` is `attributionUrl` if supplied, else the original supplied `url` string (trimmed, verbatim otherwise).

## Import protocol

Roles: a **runner** is the local administrative tool (Node CLI or admin dev script) that reads the fixture file, validates it, derives `batchKey`, and drives chunk mutations against the administrator's configured local/dev Convex deployment. Importing to a publicly reachable deployment is not authorized by this spec. The runner requires admin identity material, which is `blocked-by: builder decision` (spec 03); all mechanism tests use fake identity doubles.

Mutations (Convex TypeScript boundary, all admin-gated, each atomic):

1. `claimImportBatch({ batchKey, fixtureVersion, totalRecords, sourceManifest })` — validate `fixtureVersion === 1`, `totalRecords === FIXTURE_ARTICLE_COUNT` (50), and the complete bounded approved-source manifest before any write; then perform a transactional lookup on `by_batchKey`: absent ⇒ insert with state `running`, the validated count/manifest/digest, empty cursor, and zeroed counters; present ⇒ return the existing batch unchanged when the key, fixture version, count, and manifest digest match (idempotent claim; re-claim of a `failed`/`cancelled` batch is the explicit resume and sets state `running`, preserving counts/cursor), otherwise reject the mismatch without changing the batch. Chunks never carry per-article source names or approval evidence; they resolve `sourceName` from the manifest persisted at claim.
2. `importChunk({ batchKey, cursor, records })` — transactional: batch must exist, be `running`, and its persisted cursor must equal the supplied `cursor` (continuity). Validate chunk size (≥ 1, ≤ `MAX_BATCH_CHUNK_RECORDS`) and each row (CS-02 rules); per row resolve outcome — `inserted` / `refreshed` / `unchanged` / `rejected(reasonCode)` — applying CS-05 dedup and CS-09 field policy; commit rows, counters, and the next cursor in one transaction. The final chunk (persisted `processedRecords + records.length === totalRecords`) completes the batch (`completed`, `completedAt`) in the same transaction. `cursor` is an opaque server-defined continuation marker (row-offset-derived); clients never fabricate it.
3. `markImportBatchFailed({ batchKey, errorCode, errorSummary })` — admin sets `failed` with a spec 02 error code and bounded secret-free summary; counts/cursor preserved.
4. `cancelImportBatch({ batchKey })` — admin sets `cancelled` at the current committed boundary.
5. `readImportBatch({ batchKey })` — admin query returning state/counts/cursor for reconciliation.
6. `withdrawArticle(...)` / `withdrawArticlesBySource(...)` — per CS-12.

Runner discipline: validate fixture ⇒ derive batchKey ⇒ claim ⇒ loop: send the next chunk with the current persisted cursor ⇒ on success advance to `nextCursor` ⇒ on typed mismatch/unknown error: re-read batch state once, resume from the persisted cursor, and on a second unresolved attempt stop and report for explicit resume. Chunk responses carry `rowOutcomes` (bounded to chunk size) so the operator sees row-level truth at call time; persisted counters carry batch-level truth.

**Counter semantics (binding interpretation of spec 02's `importBatches` fields; no schema change):**

| Counter | Counts |
|---|---|
| `totalRecords` | Article count at claim; immutable thereafter |
| `processedRecords` | Committed row outcomes: `insertedRecords + updatedRecords + rejectedRecords`; never exceeds `totalRecords` |
| `insertedRecords` | Rows that created a new candidate record |
| `updatedRecords` | Rows referencing an existing active record that this batch re-processed — metadata refresh (`refreshed`) or identical confirmation (`unchanged`); row-level outcomes distinguish the two |
| `rejectedRecords` | Rows not applied: row-invalid (`<reasonCode>`), `attribution_conflict`, or `record_withdrawn` |

Completion requires `processedRecords === totalRecords`. Inserted records carry the current `importBatchId`; refreshed/unchanged records keep their original `importBatchId` (first-insert provenance) and their original `approvedAt`.

## Boundary contract

Illustrative server-only shapes (spec 02's `ImportBatchArgs` is the degenerate single-chunk form of this protocol; generated Convex types may vary):

```ts
type CandidateArticleInput = {
  url: string;
  attributionUrl?: string;
  title: string;
  sourceKey: string;
  excerpt?: string;
  publishedAt?: number;
  language?: string;
};

type ApprovedSourceManifestV1 = {
  sourceKey: string;
  sourceName: string;
  siteUrl: string;
  attributionNote: string;
  termsNote: string;
  approved: true;
  approvedBy: string;
  approvedAt: number;
};
type ClaimImportBatchArgs = {
  batchKey: string;
  fixtureVersion: 1;
  totalRecords: 50;
  sourceManifest: ApprovedSourceManifestV1[];
};
type ImportChunkArgs = { batchKey: string; cursor: string | null; records: CandidateArticleInput[] };

type RowOutcome =
  | { index: number; outcome: "inserted" | "refreshed" | "unchanged"; articleId: Id<"candidateArticles"> }
  | { index: number; outcome: "rejected"; reasonCode: RowRejectionCode };

type ImportChunkResult = {
  batchId: Id<"importBatches">;
  state: "running" | "completed";
  nextCursor: string | null;            // null ⇔ batch complete
  counts: { totalRecords: number; processedRecords: number;
            insertedRecords: number; updatedRecords: number; rejectedRecords: number };
  rowOutcomes: RowOutcome[];            // bounded by MAX_BATCH_CHUNK_RECORDS
};

type RowRejectionCode =
  | "invalid_url" | "unsupported_scheme" | "credentials_in_url" | "url_too_long"
  | "title_missing" | "title_too_long" | "title_multiline"
  | "excerpt_too_long" | "published_at_invalid" | "language_invalid" | "metadata_invalid"
  | "unknown_source_key" | "source_not_approved"
  | "duplicate_in_fixture" | "public_id_collision" | "attribution_conflict" | "record_withdrawn";
```

Chunk-level (non-row) failures are typed errors, not batch states: `cursor_mismatch`, `chunk_too_large`, `chunk_empty`, `batch_not_running`, `total_exceeded`, and — for non-admin callers — the spec 03 generic denial. Canonicalization, row validation, and reason-code classification are pure logic eligible for the shared ReScript module (CS-04); `ctx`, authorization, transactions, and counters stay in the TypeScript boundary (spec 01/02).

## State transitions and exact behavior

1. **Empty inputs:** an empty `articles` array, or any count ≠ 50, fails fixture validation and cannot be approved. An empty chunk is a typed validation error with zero writes; a v1 claim whose `totalRecords` is not exactly 50, whose manifest is missing/unapproved, or whose persisted manifest digest differs on resume is likewise rejected before writes.
2. **Duplicate within fixture:** two rows canonicalizing alike fail validation (`duplicate_in_fixture`) and block approval. At import, a canonical-equivalent row finds the existing record transactionally: identical refreshable fields ⇒ `unchanged`; differing refreshable fields ⇒ `refreshed` (only refreshable fields change); attribution conflict ⇒ `attribution_conflict` rejection; existing record withdrawn ⇒ `record_withdrawn` rejection, record untouched.
3. **Invalid rows:** rejected with a stable reason code, no partial record persisted, remainder of the chunk proceeds, `rejectedRecords` increments honestly. A public-ID collision is rejected as `public_id_collision` and leaves the existing record untouched. An approved fixture should contain none; this is the defensive path.
4. **Unauthorized:** anonymous or non-admin callers of any import mutation receive the generic denial (existence-hidden per IA-07); zero records, zero counters, zero cursor movement.
5. **Concurrent:** two claims of one key ⇒ one insert, other returns existing. Two runners ⇒ cursor continuity serializes chunk application; the stale runner gets `cursor_mismatch`, re-syncs, and MUST stop rather than contend. Concurrent duplicate inserts are impossible (single-transaction lookup+insert).
6. **Failure:** an aborted chunk transaction leaves no trace; the batch stays at its committed cursor. Persistent failure is recorded via `markImportBatchFailed` with a bounded, secret-free summary; explicit resume re-claims and continues without resetting progress or overstating completion (DM-04).
7. **Retry:** resending a chunk whose transaction committed produces `cursor_mismatch` (cursor advanced), prompting re-sync — never double application. Re-claiming a completed batch with the same key returns it unchanged; total re-import of identical content is therefore an idempotent no-op.
8. **Timeout/lost response:** the runner assumes nothing, re-reads batch state once, and continues only from the persisted cursor; at most one such reconciliation before stopping. The batch state — not the runner's memory — is always the source of truth.
9. **Cancellation:** `cancelled` at a committed boundary; explicit resume may continue; no automatic restart.
10. **Withdrawal/deletion:** import never deletes. Withdrawn records keep attribution and relationships; a later fixture revision does not resurrect them. Batch records are retained (no TTL, DM-14). Import bookkeeping is never deleted to protect the audit trail.
11. **Paused:** the global model-budget pause and any agent pause do not gate import (zero model calls by definition, CS-11).
12. **Zero-call invariant:** every path above — success, rejection, failure, resume, cancellation, withdrawal — performs zero model calls and zero network fetches (PC-09).

## Realtime subscription and pagination

- Import progress is an **admin-only** subscription over `importBatches` (IA-09): authorization verified at establishment and on every re-run; frames carry state, counters, cursor, error code/summary, manifest digest, and timestamps only. Revoked admins stop receiving frames. It is published as `importBrowser:latestImport`, which takes no arguments and returns the batch with the newest `updatedAt`, or null before the first import.
- Public readers have no import subscription; the shelf is observed through the public Library listing (spec 05), which uses the CS-13 projection and spec 02's keyset pagination. Import introduces no additional public pagination surface.
- A reconnecting admin client converges to current batch state via the query; counters are monotonic within a batch, so no frame can regress.

## Security, privacy, accessibility, content/ToS, and cost constraints

- **Untrusted data:** every fixture string is data, not instructions — never rendered as HTML, never concatenated into queries, never treated as prompt-trusted content for agents (which receive candidate payloads as bounded data per specs 08/10).
- **Attribution and terms:** attribution (`sourceName` + linked `sourceUrl`) is preserved on every record and survives refresh and withdrawal. The manifest's `attributionNote`/`termsNote` constitute the per-source evidence that reuse (link + title + domain + short excerpt) was reviewed; the withdrawal path (`source_request`) honors later terms changes. Actual terms conclusions are builder-gated.
- **Privacy:** fixtures contain article metadata only — no personal data, credentials, or secrets; error summaries and row reports carry codes, never payloads; runner logs MUST NOT echo fixture contents wholesale.
- **Accessibility:** any admin-facing import UI (progress view, reports) is keyboard-operable with labeled, visible-focus controls and honors reduced-motion via the shared theme tokens (specs 03/06); the CLI path itself introduces no a11y surface.
- **Cost:** zero model spend by construction; zero egress (no fetches); Convex write volume bounded by `MAX_TOTAL_RECORDS` plus one batch row per import; honest progress prevents wasted duplicate rework; chunk sizes keep transactions within platform limits.

## Dependencies and builder decisions

- `blocked-by: builder decision` — **the approved fixture content**: which 50 articles and sources constitute the initial shelf, each source's required attribution text, and the evidence that its terms permit storing link + title + domain + a short excerpt with attribution (IDEA.md; DESIGN open question 4). Builder question: *approve the 50-record source list and per-source attribution/reuse terms.* Until answered, `fixtures/` contains only the schema, validator, and synthetic test fixtures — no real source records may be committed or imported.
- `blocked-by: builder decision` — authentication approach and admin bootstrap (spec 03): required before the runner can execute against a real deployment with real admin identity; all mechanism requirements are testable now with fake identity doubles.
- The schema, canonicalization, protocol, counters, and error taxonomy above require **no** builder choice and must not be implemented as stubs awaiting one.
- Runtime allowlist behavior for suggestions, and retention of withdrawn records, are owned by spec 10; this spec defers to it without duplication.

## Test plan

Local and deterministic only: synthetic fixtures on reserved domains (e.g., `example.com` paths), fake identity doubles (spec 03), fake model/network counters, no live article source, no production Convex project, no model provider.

1. Canonicalization: the fixed case table (scheme, uppercase host, default port, fragment, empty path, dot-segments, Unicode/IDNA host, query preservation, userinfo rejection, oversize rejection) plus the fixed-point property; Node-side and Convex-bundle-side outputs byte-identical (CS-04).
2. Fixture validation: one valid synthetic fixture passes; one negative case per rule (size ≠ 50, bad slug, unknown/unapproved source, internal duplicate, each bound exceeded, multiline title, bad publishedAt/language) with the exact reason code (CS-02/03).
3. Approval-manifest boundary: a claim with count ≠ 50 or a missing/unapproved manifest writes nothing; an approved manifest is persisted immutably, chunk rows resolve `sourceName` from it, and a resume with a different manifest/digest is rejected (CS-03).
4. Import chunking: synthetic approved fixture imports in ⌈50 / MAX_BATCH_CHUNK_RECORDS⌉ chunks; counters match committed reality at every step; completion sets `completed` exactly when `processedRecords === 50` (CS-07).
5. Idempotency: full re-import under the same derived key returns the completed batch, zero new records, zero counter changes; a one-byte fixture change yields a new key and a fresh full run (CS-08).
6. Resume: injected failure after chunk k preserves counts/cursor; resume completes with no duplicates and no gaps; simulated lost response reconciles from persisted state and never double-applies a chunk (CS-08/CS-10).
7. Row policy: refresh updates only refreshable fields and preserves `approvedAt`/attribution/`importBatchId`; unchanged and refreshed outcomes reported distinctly; attribution conflict and withdrawn conflict rejected with exact codes and zero mutation of the stored record (CS-09).
8. Authorization sweep: visitor and non-admin principals denied on every import mutation with the generic denial, zero side effects; admin positive paths succeed (CS-06).
9. Concurrency: simultaneous claims produce one batch; interleaved chunk submissions from two runners never corrupt counts or duplicate records; the stale runner stops cleanly (state transitions 5).
10. Inertness: full-database snapshot diff after import shows only `candidateArticles` + `importBatches` deltas; fake model counter and fake fetch counter are zero in every test, including failures (CS-01/CS-11).
11. Withdrawal: single and by-source withdrawal set exact fields, remove records from active projections and candidate selection, survive a fixture re-import without resurrection, and never delete history (CS-12).
12. Projections: public shelf-listing fixtures omit `importBatchId`/bookkeeping; admin progress frames contain counters/codes only; no frame or report contains payloads, secrets, or private principals (CS-13).
13. Public article identity: canonicalization derives `articlePublicId` as the lowercase 16-character hex string `lowercase(first 16 hexadecimal characters of SHA-256(canonicalUrl))`; derivation is deterministic, the same canonical URL always yields the same public ID, and two different canonical URLs in the fixture set yield different public IDs; a forced collision is rejected with stable code `public_id_collision` and never overwrites the existing record; public query/subscription fixtures expose `articlePublicId` as the only article identifier and omit internal article document IDs (CS-04/05/13).

## Acceptance criteria

This spec is complete when: the fixture schema, validator rules, canonicalization algorithm, chunk protocol, counter semantics, row-outcome taxonomy, and withdrawal behavior can be implemented without guessing; every external-call path is provably zero by instrumented tests; resume/idempotency hold under injected failure, lost responses, and concurrency; and the only unresolved items are the explicitly gated builder decisions (fixture content/terms; auth/bootstrap for real runs), recorded as gates rather than assumptions. No source list, attribution text, terms conclusion, provider, spend value, or pacing number is selected anywhere in this document.
