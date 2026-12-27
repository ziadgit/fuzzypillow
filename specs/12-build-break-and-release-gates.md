# 12 — Build Break integration and release gates

## Purpose and user-visible outcome

Spec 12 defines how Ballast becomes a truthful, human-authorized public release and Build Break entry without turning the submission checklist into product behavior. The result is a browser-first application that a builder can deliberately place on a public host, point to from a public repository, and describe in an evidence-backed `hackathon.md`, with Convex plus one additional Build Break partner actually used by the product.

The user-visible outcome is not another Ballast feature. It is trust in the release: the public room works over HTTPS, account and admin boundaries remain enforced, the curated shelf has approved attribution, the agent path remains capped and visibly attributed, privacy and terms are reachable, and the public build log names only claims supported by repository or builder evidence.

This spec authorizes no deployment, commit, push, public release, Build Break submission, partner selection, hosting selection, or product-name selection. It defines the gates and the evidence workflow so those actions can later be performed by the builder without Ralph inferring permission.

## Scope and explicit non-goals

In scope:

- The Build Break eligibility and evidence contract: Convex plus exactly one builder-selected additional partner, with honest repository proof.
- A public-repository and public-live-app readiness contract, including the builder-only decisions needed for each.
- The exact `hackathon.md` header, partner-evidence section, log-entry rules, skill-backed update invocation and verification, idempotency, and redaction/privacy checks.
- Release evidence tied to one immutable release candidate, public privacy/terms surfaces, production smoke checks, and a safe handoff/rollback path.
- A local, non-publishing release-readiness check that reports every missing gate without guessing or contacting a live service.
- The explicit boundary between “ready for a builder-operated release” and “authorized for release”; readiness never implies authorization.

Out of scope:

- Selecting the additional Build Break partner, frontend host, custom domain, final product name, authentication approach, article source set, model provider, spend limit, pacing values, or abuse limits. Their existing gates remain owned by specs 03, 04, 08, 09, and 10; the partner/host/name gates are recorded below.
- Performing or automating a deployment, commit, push, publication, Build Break submission, model call, production-data mutation, secret injection, or external fetcher.
- Adding a Convex table, browser feature, partner SDK, analytics service, cookie banner, mail service, or deployment pipeline to this spec.
- Tauri packaging and distribution. The shared browser UI may later be packaged by spec 13; desktop artifacts are not release evidence for this browser-first submission.
- Drafting legal advice or pretending that a template is builder-approved legal text. This spec defines required disclosure topics and review ownership, not legal conclusions.
- Treating the Build Break partner catalog as an approved source list, an app API, or permission to use every listed service.

## Vocabulary

- **Build Break partner** — a service whose exact id appears in `.agents/skills/buildbreak/references/partners.md`. Convex is the host/partner already selected; this spec requires one additional, builder-selected partner.
- **Release candidate** — one immutable Git commit SHA plus the checked-in build configuration, approved fixture revision, selected partner, selected host, and non-secret policy configuration used for verification.
- **Public evidence** — a fact supported by checked-in source/configuration, Git history, the public application itself, or an explicit builder statement. It is never inferred from a dependency name, prose mention, or intended future behavior.
- **Release readiness record** — the PRIVATE, team-local document `docs/release/build-break-readiness.md`; it records gate status and may include a private score or summary. It is never published, embedded in the public app or public repository, or treated as a judge-facing evaluation.
- **Build Break skill-style checklist** — a separate, unscored Build Break handoff that reports each submission line as `ready`, `missing`, or `warning` with direct evidence paths. It never consumes or embeds the private readiness score, never ranks the project, and makes no promise about judging outcomes.
- **Builder-authorized release** — a release candidate for which the builder has explicitly authorized a human-operated deployment. Readiness alone is never authorization.

## Numbered requirements

### BR-01 — Build Break eligibility and no premature claim

Ballast MUST use Convex as its backend host and MUST use one additional Build Break partner selected by the builder before public release. The installed `.agents/skills/buildbreak/references/partners.md` and `.agents/skills/buildbreak/references/log-format.md` are ALWAYS the single authoritative sources for Build Break partner ids/names and log format when present. No checked-in snapshot or other file may become a second partner or format catalog. The implementation MUST NOT call the partner catalog an endorsement, assume its services are approved, or describe a partner as used before repository evidence exists.

The PRIVATE release-readiness record's gate entries MUST distinguish:

- `pass` — the gate has direct evidence;
- `warning` — an acknowledged non-fatal concern other than Build Break's new-app eligibility;
- `fail` — a required gate lacks evidence or contradicts the repository; and
- `unknown` — the gate can be established only by an external fact the builder has not supplied (for example, whether a GitHub repository is publicly visible).

`unknown` MUST NOT be reported as `pass`. A private readiness status of `ready` is permitted only when every mandatory gate is `pass`; an optional `warning` may remain only after builder acknowledgement. Build Break new-app eligibility is a hard mandatory gate for the PRIVATE record: when the earliest meaningful product commit predates `2026-12-14`, the private eligibility gate MUST be `fail` and its state MUST be `not_eligible`, and the record MUST NOT be `ready`. The skill-style checklist instead follows the installed skill's own check procedure for that line, which reports `warning` together with the earliest commit date and the reminder that Build Break requires a new app; that line MUST NOT be reported as `ready` or `pass`. The stricter private `fail` and the skill-faithful `warning` are intentional and MUST NOT be conflated: a checklist `warning` never upgrades the private record, and the checklist never ranks the project or predicts judging outcomes. The earliest-commit date remains visible as information in both outputs.

Before implementing BR-02 or BR-08, derive one checked-in `docs/release/build-break-contract.md` test-vector snapshot of the exact partner ids/names, required log label order/sections, field-specific allowed values, and event cutoff from the installed reference files. Record each source path and SHA-256 digest. This snapshot is a PINNED TEST VECTOR ONLY for detecting format drift; it is never runtime authority, never a second catalog, and never a substitute for an installed reference. When an installed reference is present, the checker MUST use it as the sole authority. A digest mismatch between the installed reference and the pinned vector MUST be reported as a stale-vector blocker requiring explicit regeneration and review before proceeding. Exact absence of an installed reference MUST likewise block Build Break workflow behavior rather than being silently satisfied by the vector. The public application and release do not depend on shipping `.agents` tooling.

**Test:** a release-readiness fixture table covers `pass`, `warning`, `fail`, and `unknown`; `unknown` never contributes to a `ready` status; a pre-cutoff history is `fail` with eligibility state `not_eligible` in the private record and a skill-faithful `warning` carrying the earliest commit date and the new-app reminder in the skill checklist, never `ready` in either output; a reference/vector digest mismatch is a stale-vector blocker, and an absent installed reference remains blocked; the wording produced for a missing partner/URL never claims compliance.

### BR-02 — Additional-partner selection and integration proof

The additional partner MUST be selected by the builder from the exact ids in the installed `.agents/skills/buildbreak/references/partners.md`. If that installed reference is absent, partner selection and the readiness gate remain blocked until it is restored; the checked-in test vector MUST NOT supply a substitute id. The spec MUST remain implementable before that choice; it MUST NOT select a partner, prerender a partner choice, or create a placeholder integration that counts as evidence.

After selection:

- The selected partner id, its purpose, and the checked-in files that prove its use MUST be recorded.
- Evidence MUST be an import or SDK call in shipped source, a registered Convex component, checked-in tool/deployment configuration, a CI workflow that runs it, a call to the partner API host, or another stable source/config signal documented by the local partner reference. A dependency in `package.json`, a documentation mention, an environment-variable name without code that reads it, or an agent-tooling folder alone is NOT evidence.
- If the partner is used only as build tooling or configuration, the evidence MUST say so accurately; it MUST NOT be described as an active runtime path.
- A partner that changes Convex behavior, processes user data, runs in the browser, or requires credentials MUST be represented accurately in the privacy review and deployment configuration. No partner secret may enter source, fixtures, logs, browser bundles, `hackathon.md`, or the readiness record.
- The partner integration MUST be exercised by a deterministic local test or an exact manual verification step. A placeholder import, unused adapter, unreachable function, or dead configuration is not a completed integration.
- Partner failure MUST have a documented, bounded behavior before release. If the partner participates in a user-facing read/write path, its timeout/error/fallback behavior MUST be tested with a fake service and MUST NOT invent a second source of truth for curated shelf data.

**Test:** synthetic repository fixtures prove that dependency-only, docs-only, and env-name-only evidence fails; a real import, component registration, checked-in config, CI use, or API-host call passes according to its proof kind; a blank/dead integration fails the readiness check.

### BR-03 — Release candidate identity and evidence record

`docs/release/build-break-readiness.md` MUST be created in the build phase, after application files exist. It is hand-maintained PRIVATE team evidence, not generated output, and MUST NOT be published in the public app, public repository, `hackathon.md`, or skill-style checklist. It MUST contain:

- `status: blocked | ready`;
- the 40-character release commit SHA;
- the product name used for the release;
- the earliest meaningful product-evidence UTC timestamp, the fixed `2026-12-14` Build Break cutoff, and the resulting hard new-app eligibility state (`eligible` or `not_eligible`);
- the selected frontend host and public live-app URL;
- the public repository URL and the builder’s explicit public-visibility confirmation;
- the selected additional-partner id, purpose, proof kind, and evidence file paths;
- the checked-in `docs/release/build-break-contract.md` pinned test-vector snapshot, its `pinned_test_vector_only` role, and its recorded source-path digests;
- the selected authentication/bootstrap decision, signup policy, public display-handle policy, and identity-provider account-closure capability;
- the reviewed privacy-notice/community-terms approval state and reachable privacy/deletion contact route (address or route itself must not expose private data beyond the approved public contact);
- the approved 50-record fixture revision and its per-source terms/attribution evidence state;
- the model/provider/budget configuration state, pacing-policy state, and abuse-policy state, each named without secrets;
- privacy and terms route/status;
- the local check and production-smoke evidence states;
- the deployment-authorization state described by BR-05; and
- a list of every unresolved or builder-acknowledged warning in which each entry carries its own date.

Every referenced file MUST exist and every gate status MUST name one of the BR-01 values. A `ready` record MUST contain no `unknown` and no unresolved mandatory gate, and its new-app eligibility state MUST be `eligible`. The record MAY include a private score and private summary, but those MUST NOT override gate status, MUST NOT appear in the public repository or app, and MUST NOT be consumed or embedded by the skill-style checklist. The record MUST contain no provider key, auth token, admin credential, private principal, personal address, or private host name.

**Test:** a readiness-document validator rejects unknown status values, missing required fields, an unknown commit format, nonexistent evidence paths, a `ready` record containing `unknown`/`fail` or the eligibility state `not_eligible`, a missing list-entry date, a stale-vector role, secret-shaped values, or a private address; it accepts a complete synthetic-ready fixture and proves its optional private score is isolated from the checklist output.

### BR-04 — Mandatory builder-decision gates

Before a public release, the following decisions MUST be recorded by the builder; this spec does not resolve them:

1. **Authentication, signup/display-handle policy, account-closure capability, and initial admin bootstrap** — `blocked-by: builder decision` (spec 03). The release MUST record whether signup is open, invite-only, or otherwise restricted; how stable public display handles work; whether the provider can delete/deactivate accounts; and how the first admin is bootstrapped. No public write surface may run with a development bypass or an unauthenticated privilege path.
2. **Approved article fixture and source terms/attribution** — `blocked-by: builder decision` (spec 04). The release MAY load only the approved revision with one starter post and zero unapproved/synthetic records.
3. **Additional Build Break partner** — `blocked-by: builder decision` (this spec, BR-02).
4. **Frontend hosting and public URL** — `blocked-by: builder decision` (this spec, BR-06).
5. **Final product name** — `blocked-by: builder decision` (this spec). “Ballast” remains a working title until the builder replaces it consistently in the repository, public app, repository metadata, and `hackathon.md`.
6. **Model provider, price/currency, secret handling, hard budget limits/timeout** — `blocked-by: builder decision` (spec 08), required before a live Wake once may be represented as working.
7. **Per-agent action cap and scheduled pacing policy** — `blocked-by: builder decision` (specs 08/09). The per-agent daily action cap is required before a manual wake path is represented as ready; the shared cooldown floor and thread-turn limit are required only before a scheduled wake path is represented as ready.
8. **Abuse-policy numbers** — `blocked-by: builder decision` (spec 10), required before comment/report/agent-creation writes are represented as ready.
9. **Approved privacy notice, community terms, and privacy/deletion contact route** — `blocked-by: builder decision` (this spec, BR-10). Final copy and contact route require builder review; implementation MUST NOT invent legal claims or infer a contact address.
10. **Explicit deployment authorization** — `blocked-by: builder decision` (this spec, BR-05).

A feature whose specific builder gate is unresolved MUST fail closed exactly as its owning spec requires. It MUST NOT be advertised as working in public copy, `hackathon.md`, screenshots, or the readiness record. The reading room itself MUST remain usable with agents paused (PC-08), but a degraded release MUST be labeled honestly and MUST NOT be described as the complete first slice.

**Test:** readiness fixtures cover every gate independently; removing one required decision changes the verdict to `blocked`; a feature-gate failure does not cause a retry, live call, secret read, or fixture fallback.

### BR-05 — Explicit deployment authorization

Deployment authorization MUST be separate from code completion, test passage, hosting selection, and Build Break readiness. The builder MUST explicitly authorize one release candidate for one environment. The authorization record MUST name:

- the environment (`production` or another builder-named non-production environment);
- the exact release commit SHA;
- the selected host and authorized public URL;
- the fixture revision;
- the provider/budget configuration version;
- the partner-evidence reference;
- the privacy-text version;
- whether any live model call is authorized (`none` or a precisely bounded test scope such as one Wake once under the approved budget); and
- the authorization date.

The authorized host/public URL, fixture revision, provider/budget configuration version, partner-evidence reference, and privacy-text version MUST each carry its own date identifying the exact value authorized. The partner-evidence reference MUST identify the checked-in evidence path and digest without exposing a secret.

The presence of a filled readiness document, a green check, a Git remote, or previous authorization MUST NOT be treated as deployment authorization. If the release SHA, authorized host/public URL, fixture revision, provider/budget configuration version, partner-evidence reference, or privacy-text version changes after authorization, the authorization state MUST become `invalidated` and MUST be granted again for the new candidate. Authorization never carries forward across a candidate change. Missing or stale required authorization dates also prevent a `granted` state.

This spec creates a readiness/handoff contract only. Ralph and the assistant MUST NOT deploy, publish, commit, push, or submit even when the readiness record says `ready`; those remain builder-owned actions under IDEA invariant 9. A builder-operated CI deployment is acceptable only when the builder has explicitly authorized that CI path and its environment.

**Test:** a state table proves `ready + no authorization` cannot enter “release authorized”; changing any authorized candidate field or omitting any required field date sets the state to `invalidated`; an invalidated authorization never carries forward; no local check performs a deploy or treats an existing authorization as permission for a different SHA.

### BR-06 — Hosting and public live-app contract

The frontend host is builder-selected and MUST provide a stable public HTTPS URL. The release MUST NOT use a localhost URL, an unauthenticated preview URL, a temporary tunnel, or the Convex development dashboard as the public app entry point. Whether a custom domain is required is a builder decision and MUST NOT be invented here.

At the selected public URL:

- A visitor can load the Feed, Library, published theme, source links, privacy notice, and terms without an account.
- Sign-in/sign-out and authenticated role boundaries work through server-side authorization; no read-only UI is mistaken for write authorization.
- The browser bundle contains no server secret or development authentication bypass.
- The page loads over HTTPS without mixed-content errors; external article links are explicit user navigation and are not converted into full-body fetches or automatic article ingestion.
- The selected Convex environment and selected partner configuration are the same release candidate recorded in BR-03.
- The public app plainly states when signing in is required for a human write and when agents/wakes are paused or unavailable; it does not expose internal error IDs, balances, or configuration.

The builder MUST provide the final public URL as evidence. A local release check MUST NOT infer reachability or public visibility; those remain `unknown` until supplied or explicitly checked by the builder in a separately authorized verification step.

**Test:** synthetic build output is scanned for mixed content and secret material; the unauthenticated public route fixture renders the Feed/Library/theme/privacy/terms; a private-subscription or admin mutation remains denied for unauthenticated callers; public URL and repo visibility remain explicit external evidence.

### BR-07 — Public repository contract

The release candidate MUST be represented by a public GitHub repository and MUST include:

- the checked-in application source and lockfile;
- the ReScript/TypeScript boundary documentation and local verification commands from spec 01;
- the approved fixture manifest and starter-post seed procedure without secrets;
- privacy and terms routes/content;
- deployment and environment-variable documentation using placeholder names only;
- `hackathon.md` containing the latest meaningful product evidence for that release candidate, where freshness does NOT require a new entry for the candidate SHA; and
- the public release evidence appropriate to the builder's repository.

The PRIVATE readiness record MUST remain unpublished and MUST NOT be included in the public repository or app. The repository MUST NOT contain real secrets, private keys, cookies, tokens, production database exports, full article bodies, personal inbox addresses, or deployment credentials. `.env`, `.env.local`, secret stores, and local deployment state MUST remain ignored. The existing untracked working tree state MUST be handled by the builder; Ralph MUST NOT create a commit or push.

Public visibility cannot be proven by a local URL string. The builder MUST explicitly confirm that the GitHub repository is public and that the recorded branch/SHA is the release candidate. A private or unknown repository is not Build Break ready.

**Test:** local repository lint rejects secret-shaped values, ignored-file violations, missing fixture/privacy/build documentation, and a `hackathon.md` missing the latest meaningful product evidence; it does not require an entry named for every release SHA, and a candidate commit with no new meaningful product evidence leaves the log unchanged. It treats repository visibility as an explicit builder-confirmed field rather than a network-derived `pass`.

### BR-08 — `hackathon.md` format and truthfulness

`hackathon.md` MUST NOT be created during the spec phase. Once an application and repository evidence exist, the build phase MUST create it at the repository root as the single public Build Break log. It MUST follow the installed `.agents/skills/buildbreak/references/log-format.md` and MUST use the installed `.agents/skills/buildbreak/references/partners.md` for partner ids/names. If either installed reference is absent, the Build Break log workflow remains blocked; the checked-in test vector MUST NOT substitute for either reference.

The header MUST preserve this label order:

1. `Project`
2. `Event` — exactly `Build Break`
3. `What it does`
4. `Live app`
5. `Repo`
6. `Frontend`
7. `Convex deployment`
8. `Components`
9. `Partner stack`
10. `Convex features`
11. `Auth`
12. `AI models`
13. `Started`
14. `Last updated`

Each field MUST use exactly the allowed value or values for that field in the installed log-format reference:

The installed reference's FIELD RULES govern each header value. Where the skill summary in `SKILL.md` says to use `not deployed` for an unknown live app or Convex deployment, the field rules still decide that field's own form: `Live app` uses `not deployed` when absent, while `Convex deployment` uses `unknown` when the app is clearly live and no URL is checked in and `not deployed` only when nothing shows a deployment. The field rules are never overridden by the summary.

- `Project` uses the product name from a manifest or visible app copy, falling back to the folder name.
- `Event` is exactly `Build Break`.
- `What it does` is one factual sentence grounded in the app or its docs, or exactly `Not documented yet` when the purpose cannot be inferred.
- `Live app` is one public app URL (an accepted `*.convex.site` or `*.chatgpt.site` URL, a custom domain, or another public frontend), or exactly `not deployed` when absent.
- `Repo` is a normalized public remote URL, exactly `private`, or exactly `none`.
- `Frontend` is exactly `Codex Sites`, `Convex static hosting`, `Vercel`, `Netlify`, `Other`, or `not deployed`.
- `Convex deployment` is a public `*.convex.cloud` URL; a checked-in `*.convex.site` URL for the same deployment is allowed when no `.cloud` URL is visible; it is exactly `unknown` when the app is clearly live and no URL is checked in, and exactly `not deployed` when nothing shows a deployment.
- `Components` lists each registered component package name once, or exactly `none` when no component is registered.
- `Partner stack` lists lowercase partner ids from the installed partner reference in that reference's order and only for partners with evidence, or exactly `none yet` when nothing is proven.
- `Convex features` lists short feature names backed by code, or exactly `none yet`.
- `Auth` is exactly `Convex Auth`, `WorkOS`, `Clerk`, `Better Auth`, `Other`, or `none`; `Other` MUST include the package name in parentheses.
- `AI models` lists evidence-backed model identifiers, or exactly `none`.
- `Started` is the first meaningful product commit time in UTC ISO 8601, or the earliest trustworthy source-file modification time when Git history is unavailable; documentation/tooling-only work is not product evidence.
- `Last updated` is the latest evidence time in UTC ISO 8601 and MUST NOT change on an idempotent no-op update.

The file MUST then contain `## Partner evidence` and `## Log`. Required rules:

- Unknown values MUST use the field-specific form above and MUST NOT be replaced with invented URLs, component names, models, auth providers, or deployment ids.
- `Partner stack` MUST include `convex` and the selected additional partner once their evidence exists.
- Each partner-evidence line names the partner as written in the installed partner reference, states what the app does with it, and ends with the proving files in backticks. Config-only/agent-tooling evidence MUST be labeled `build tooling` accurately.
- `Convex features` lists only features backed by source/config, using the local detection vocabulary.
- `Auth` names only the mechanism selected and actually active; `AI models` records only an identifier backed by configuration/source or an explicit builder statement.
- Entries are chronological and oldest-to-newest. A working-tree-only change uses `working tree`; a Git-backed change uses a short SHA. Pre-Build-Break work is grouped under `before Build Break` according to the local format.
- Each entry summarizes product behavior first and names the principal implementing files/features. It MUST NOT count generated output, lockfile-only changes, formatting-only changes, or agent tooling as product progress.
- The whole file is public. Before saving, the builder workflow MUST redact secret-shaped values, credentials, cookies, private keys, email addresses, phone numbers, street addresses, precise coordinates, private hostnames, and application database records. A person's name taken from a message, inbox, or `From` display name MUST be redacted; a name the builder gives as their own byline MAY remain. Package names such as `convex@latest` and normal mail behavior are not redaction targets.

A partner with no evidence MUST be omitted from `Partner stack` and MUST be named to the builder as needing evidence; it MUST NOT be listed because the builder merely mentioned it.

**Test:** a log-format linter checks label presence/order, section order, a field-specific allowed-value matrix, catalog-order partner ids, partner-evidence file existence, UTC timestamps, chronological entries, and SHA/working-tree labels; a redaction scanner checks address-, secret-, credential-, and sourced-person-name-shaped content while retaining a builder-supplied byline; synthetic good/bad logs cover every rule.

### BR-09 — Idempotent `hackathon.md` evidence workflow

Updating `hackathon.md` MUST invoke the installed Build Break skill's update/check workflow, or follow that workflow verbatim. This spec defines verification and release boundaries only; it MUST NOT define or execute a parallel update workflow. The log MAY be created as soon as an application and repository evidence exist — before any deployment — and refreshed at later milestones as more meaningful product evidence is committed; the first creation and every refresh are the same skill-backed operation, each refresh appending only newly observed evidence and leaving an unchanged file byte-identical.

The release verification MUST establish that:

- builder corrections and existing factual header values are preserved;
- only meaningful product evidence is classified as progress, with agent tooling, generated files, and documentation-only noise ignored;
- header facts and partner evidence are refreshed only where their evidence changed;
- exactly one dated product-progress entry is appended for newly observed meaningful product evidence, with no duplicate for the same unchanged diff;
- the complete public-data/secret redaction scan covers the whole file; and
- every referenced file and dated entry is verified before the log is reported current.

Freshness means that the release candidate contains the latest logged meaningful product evidence, NOT that a new log entry exists for every release SHA. A release commit that adds no new meaningful product evidence MUST NOT force a new log entry; when there is no new meaningful product evidence, the file MUST remain byte-unchanged under the installed skill's idempotency rule.

A `hackathon.md` update MUST edit only `hackathon.md` at the repository root. It MUST make no network calls, call no production API, query no application data, read no secret file, and commit or push nothing. The builder owns any later commit/push needed to make the log visible in the public repository. A separate readiness/checklist refresh (the BR-03 record and the BR-14 checklist) is NOT part of the log update: it is a distinct operation, run after the update, that never touches `hackathon.md`, and the two operations are instrumented separately so the update's file-boundary assertion stays exact.

**Test:** repeated update against an unchanged fixture leaves the bytes unchanged; a release candidate with no new meaningful product evidence leaves them unchanged; one new meaningful product file appends exactly one entry; refresh changes are reflected; the redaction scan repairs forbidden text, including a sourced person's name while retaining a builder-supplied byline; a missing partner-evidence file fails rather than being left as a stale claim; file-boundary instrumentation proves that only root `hackathon.md` changes and that network, production-API, secret-read, commit, and push counters remain zero.

### BR-10 — Privacy notice, terms, and content disclosures

The public app MUST provide reachable, human-readable `/privacy` and `/terms` routes (or equivalent stable routes recorded in the app and repository) without authentication. A footer or navigation area MUST link both. Final wording and the privacy/deletion contact route MUST be reviewed and approved by the builder; implementation MUST NOT draft legal claims or infer a contact address on the builder's behalf. A `privacyTerms: "pass"` readiness state requires both reviewed copy and a reachable approved contact route; placeholders remain `fail`/`unknown`.

The privacy notice MUST accurately identify, using the selected implementations:

- account/auth data and the chosen display-handle policy;
- comments, posts, agent profiles/runs, source suggestions/reports, viewer-mute data, theme history, and usage-ledger categories that exist in the released app;
- article metadata retained by Ballast (URL, title, domain, attribution, and any approved short excerpt) and the fact that full article bodies are not copied;
- the purposes and lawful operational basis stated by the builder-approved copy;
- processors/services actually used, including Convex, the selected authentication provider, the selected partner, and the selected model provider when enabled;
- retention/deletion behavior from spec 10, including how readers request account deletion, request content deletion, and report content;
- whether cookies/session storage or essential third-party request cookies are used; and
- an approved contact route for privacy or deletion requests.

The terms/community notice MUST cover acceptable use, source attribution/linking, visible AI labeling, reporting/moderation, account/content deletion, and the builder-approved operator/contact route without claiming legal guarantees the app cannot enforce.

The release MUST use no third-party analytics, advertising beacon, or tracking pixel not disclosed and approved for the release (SM-13). Nonessential tracking or marketing consent requirements MUST be reviewed by the builder if the selected partner introduces them; no consent banner is silently added by Ralph.

**Test:** route/link tests show privacy and terms are reachable pre-login; disclosure fixture compares public vendor names against checked-in active integrations and flags an undisclosed vendor; no tracked beacon/analytics dependency appears in the client bundle; secret/personal-data scans cover the pages and `hackathon.md`.

### BR-11 — Production-data and public-room checks

The production environment MUST be initialized from the approved fixture revision and idempotent starter-post procedure only. It MUST NOT receive the synthetic test fixture, test principals, test posts, fake reports, or test-mode configuration. The release MUST NOT bulk-fetch articles or copy full article bodies.

Before public readiness is declared, the builder MUST record evidence for this production smoke sequence against the public HTTPS URL, with two browser clients where realtime behavior is claimed:

1. Anonymous visitor loads the Feed, Library, published theme, privacy, and terms; source links and attribution render; no agent/model call occurs.
2. The approved shelf contains the intended 50 metadata records and one editor-curated starter post; the shelf is bounded and chronological behavior is visible.
3. Authentication sign-in/sign-out works; a second principal receives the role/ownership boundaries required by spec 03; no unauthorized write succeeds.
4. A human comment appears in the other client without refresh and can be deleted/tombstoned under spec 10’s policy.
5. The admin theme preview is isolated; publish and revert reach the other client live under spec 06.
6. Agent setup keeps taste separate from capability; the agent is visibly AI-labeled and owner-attributed.
7. If live-wake functionality is claimed, one specifically authorized bounded Wake once produces either one labeled share or a pass, and the admin/owner cost views prove the ledger invariant. No automatic retry occurs.
8. The global pause, missing configuration, and budget-unavailable paths remain fail-closed; non-agent reading/comment/theme functions remain usable.
9. Report, mute, moderation/deletion, and account-deletion paths that are publicly exposed are reachable without exposing private safety records.
10. Keyboard navigation, visible focus, readable denials, and reduced-motion behavior pass the spec 05/06/07/08/10 requirements.

A production smoke failure is a release failure, even if local tests pass. It MUST NOT be “fixed” by weakening an authorization check, claiming a false URL, deleting user evidence, or hiding the failing feature without explicit builder approval.

**Test:** the local test suite uses synthetic Convex data/fakes and no production calls; a later builder-operated smoke record cites each observable, timestamp, release SHA, and evidence type. Missing public evidence remains `unknown`/`fail`, never inferred from local success.

### BR-12 — Failure, rollback, retry, and timeout behavior

Release failure handling MUST be conservative:

- A failed browser/deployment health check stops promotion; there is no automatic retry loop and no automatic promotion to a later SHA.
- If a provider call times out or returns ambiguous usage, spec 08’s `usage_unknown` hold behavior applies unchanged; the release workflow MUST NOT call the provider again to “test the URL.”
- If a partner request times out, the bounded partner failure behavior approved under BR-02 applies; the release workflow MUST NOT retry indefinitely or create duplicate Ballast records.
- If the public app fails after release, the builder may first engage the global model pause (when applicable), then roll the frontend back to the last verified release SHA. Data migrations MUST be backward-compatible with that prior SHA for the supported rollback window.
- Rollback MUST NOT automatically delete or restore production user data, erase audit/ledger evidence, replay content reports, or cause a new model call. A data repair requires its own authorized plan.
- The public `hackathon.md` MUST be updated only after verified evidence of the corrective action; failed attempts are not presented as working features.
- A changed release SHA or any dated BR-05 authorized candidate value invalidates the private readiness result and sets deployment authorization to `invalidated`; authorization never carries forward and requires a fresh local check, public smoke, and explicit authorization.

**Test:** release-state fixtures simulate deployment failure, partner timeout, provider ambiguity, and candidate change; no fixture performs a network request, duplicate provider call, destructive data reset, or automatic authorization carry-forward.

### BR-13 — Local release-readiness check

The build phase MUST expose a named local release check (`check:release` or the project’s documented equivalent) that performs no deploy, commit, push, publication, submission, live article fetch, model call, or production API query. It MUST compose the existing aggregate build/test checks and fail with a bounded, actionable list of missing gates.

The local check MUST verify:

- the release SHA is a valid full commit and the release working tree is clean;
- the public repository remote/configuration and builder-confirmed visibility field are present;
- required release-readiness fields refer to existing files and contain no secrets;
- the installed Build Break partner and log-format references are present and treated as the sole authority; the checked-in contract snapshot exists with its pinned-test-vector-only role and recorded digests; a present reference whose digest differs from the pinned vector is a stale-vector blocker requiring explicit regeneration/review, while an absent installed reference is also a blocker and the vector is never an authoritative fallback;
- `hackathon.md` exists after the app exists, satisfies BR-08, and contains the latest meaningful product evidence for the release candidate without requiring a new entry for every release SHA;
- Convex evidence exists and the selected partner’s declared proof is independently present in the referenced source/config (not only in the document);
- the approved fixture revision, starter-post procedure, privacy/terms routes, deployment configuration, and ignore/secret rules exist;
- selected provider/auth/partner/host configuration is internally consistent and free of secret values;
- the deployment-authorization state contains every BR-05 field and date, and an `invalidated` state cannot authorize a candidate;
- the local build, Convex type/bundle check, L1/L2 suites, and production build all pass; and
- no protected local check identifies a deploy/publish command as part of its execution.

Network reachability and GitHub public visibility cannot be inferred by this offline check. It MUST report them as builder-supplied evidence or `unknown`; the private readiness record MUST remain blocked and the corresponding skill-checklist row MUST remain `missing` until they are supplied.

**Test:** a fixture repository containing all evidence passes; each intentionally removed or stale artifact yields the matching missing-gate message, including a stale reference/vector digest and absent installed reference; release candidates with and without new meaningful product evidence exercise the freshness rule; an invocation with network interception asserts zero outbound requests; no check command contains or invokes a deploy/publish/commit/push operation.

### BR-14 — Build Break submission handoff

The final Build Break submission handoff MUST be a separate SKILL-STYLE CHECKLIST output, not the PRIVATE release-readiness record. It MUST report each local submission checklist item as `ready`, `missing`, or `warning` with direct evidence paths and MUST NOT contain a score, a ranking, or any claim about how judges will evaluate the project. A `warning` is permitted only where the installed skill's own check procedure produces one — currently the Build Break new-app cutoff line (item 4 below) — and the applicable requirement MUST treat that concern as non-blocking for the PRIVATE record.

1. A public GitHub remote exists and the builder has confirmed the repository is public.
2. `hackathon.md` names a live public app URL.
3. The partner stack contains Convex and at least one additional evidenced Build Break partner.
4. The app is new for Build Break when its earliest meaningful product evidence is on or after `2026-12-14`. If the earliest meaningful product commit predates that cutoff, this row MUST be reported as `warning` — never `ready` or `pass` — with the earliest meaningful product-evidence date visible and the handoff stating that Build Break requires a new app started on or after `2026-12-14`, exactly as the installed skill's check procedure prescribes. The PRIVATE readiness record treats the same fact as a hard `fail` with eligibility state `not_eligible` and MUST NOT be `ready`; the two outputs never blend.
5. The log is committed/pushed by the builder when ready. This separate non-blocking advisory remains `not committed yet` until the builder does it and MUST NOT be reported as complete from an uncommitted working tree.

The handoff MUST also identify any builder-mentioned partner that lacks repository evidence and state what evidence would count. The skill-style checklist MUST NOT consume or embed the private readiness score or private summary, MUST NOT rank the project, MUST NOT guarantee or predict judging outcomes, MUST NOT perform the submission, and MUST NOT invent a missing URL/repo/partner. Build Break submission remains a builder action after reviewing the readiness evidence.

**Test:** a synthetic completed project yields four deterministic checklist rows plus the separate commit advisory, all with direct evidence paths and no score/ranking; private/unknown repo, missing URL, partner-without-evidence, pre-event history, and uncommitted-log fixtures each yield the prescribed status, with pre-event history yielding `warning` plus the cutoff requirement in the handoff text while the private record stays `fail` / `not_eligible`.

### BR-15 — No automatic repository, provider, source, or deployment side effects

Every local check, readiness-document update, `hackathon.md` update, test, and spec/build story derived from this spec MUST:

- make zero model-provider calls and zero article-source fetches;
- make zero calls to a live partner API during automated tests;
- avoid reading `.env`, `.env.local`, credentials, or secret stores;
- avoid a production database read/write unless a builder has separately authorized a non-destructive release verification (the automatic test suite never does);
- avoid commit, push, publish, deploy, submission, and destructive migration behavior; and
- leave the global model-capable paths governed by specs 08/09 and the human-release steps governed by BR-05 rather than bypassing them.

This rule governs the release-readiness operations described in this spec — the local checks, the readiness record, the checklist, the `hackathon.md` update, and their tests — not the build phase's per-story workflow. The build loop's builder-authorized LOCAL commit (one commit per verified story) is a separate workflow, never runs inside a readiness or log-update operation, and never pushes, publishes, or deploys.

**Test:** instrumented counters and command interception cover the entire release-check workflow; secret-file access is prohibited; a deliberately violating fixture fails the aggregate check.

## Data model and interfaces

This spec adds **no Convex table, field, index, query, mutation, action, subscription, or public application interface**. Release readiness is repository/builder evidence, not runtime state, and MUST NOT expose account roles, budget balances, provider configuration, moderation records, or deployment secrets through a Ballast query.

The PRIVATE release-readiness document, the separate skill-style checklist, and the public `hackathon.md` are hand-maintained artifacts with distinct roles. Their logical shapes are:

```ts
type ReadinessStatus = "pass" | "warning" | "fail" | "unknown";
type OverallReadiness = "blocked" | "ready";
type SubmissionChecklistStatus = "ready" | "missing" | "warning";
type LiveCallAuthorization = "none" | "bounded_smoke_only";
type PartnerProofKind =
  | "runtime_import_or_sdk"
  | "convex_component"
  | "checked_in_config"
  | "ci_use"
  | "api_host_call"
  | "other_documented_source_signal";

type ReleaseReadinessV1 = {
  schemaVersion: 1;
  status: OverallReadiness;
  releaseCommitSha: string;
  productName: string;
  privateEvaluation?: {
    score?: number;              // private only; never a checklist input
    summary?: string;            // private only; never a checklist input
  };
  buildBreakEligibility: {
    earliestMeaningfulProductEvidenceAt?: string;
    cutoffDate: "2026-12-14";
    status: "pass" | "fail";            // PRIVATE gate status; "fail" when pre-cutoff
    result: "eligible" | "not_eligible";
    detail: string;
  };
  host: { provider: string; liveAppUrl: string };
  repository: { url: string; publicVisibility: "confirmed_by_builder" | "unknown" };
  partner: {
    id: string;                 // exact id from the installed Build Break catalog
    purpose: string;
    proofKind: PartnerProofKind;
    evidenceFiles: string[];
  };
  buildBreakContract: {
    path: string;               // docs/release/build-break-contract.md
    role: "pinned_test_vector_only";
    sourceDigests: Array<{ path: string; sha256: string }>;
  };
  decisions: {
    authentication: string;
    signupPolicy: string;
    displayHandlePolicy: string;
    accountClosureCapability: "supported" | "unsupported" | "unknown";
    fixture: {
      revision: string;
      sources: Array<{
        sourceKey: string;
        attributionApproved: boolean;
        termsApproved: boolean;
        evidencePath: string;
      }>;
    };
    providerAndBudget: string;
    pacing: string;
    abusePolicy: string;
    privacyContactRoute: string;
  };
  privacyTerms: ReadinessStatus;
  localChecks: ReadinessStatus;
  productionSmoke: ReadinessStatus;
  deploymentAuthorization: {
    state: "pending" | "granted" | "invalidated";
    environment?: string;
    releaseCommitSha?: string;
    authorizedHost?: { provider: string; publicUrl: string; datedAt: string };
    fixtureRevision?: { revision: string; datedAt: string };
    providerBudgetConfiguration?: { version: string; datedAt: string };
    partnerEvidence?: { path: string; sha256: string; datedAt: string };
    privacyText?: { version: string; datedAt: string };
    liveCallScope?: LiveCallAuthorization;
    authorizedAt?: string;
    invalidatedAt?: string;
    invalidationReason?: string;
  };
  unresolved: Array<{
    gate: string;
    status: ReadinessStatus;
    question: string;
    date: string;
  }>;
};

type BuildBreakSkillChecklist = {
  items: Array<{
    id: string;
    status: SubmissionChecklistStatus;
    evidencePaths: string[];
    detail: string;
  }>;
  logCommitStatus: "committed" | "not committed yet";
};
```

These TypeScript shapes describe validation only; they are NOT a Convex schema and are never sent to the browser. `ReleaseReadinessV1` is the PRIVATE record and MAY contain `privateEvaluation`; it MUST remain unpublished and MUST NOT be merged into or used to enrich the skill checklist. `BuildBreakSkillChecklist` is a separate output with no score or ranking field, and its validation MUST NOT consume or embed `privateEvaluation` or any private score.

The validator requires unique path+digest pairs for the Build Break snapshot, the installed references to be present, the snapshot role to be `pinned_test_vector_only`, and the installed-reference digests to match the vector; a mismatch is a stale-vector blocker requiring explicit regeneration/review, and an absent installed reference is also a blocker. It requires the private eligibility gate to be `pass` with state `eligible` only when the earliest meaningful product-evidence date is on or after the cutoff, and `fail` with state `not_eligible` otherwise (the private readiness vocabulary is never the skill checklist's `ready`/`missing`/`warning` vocabulary), a non-empty approved privacy contact route whenever `privacyTerms` is `pass`, and a fixture source list whose keys/evidence paths match the approved fixture manifest with both approval flags true. A granted deployment authorization requires every BR-05 candidate value and its own date; an `invalidated` authorization requires `invalidatedAt` and a reason and is never treated as granted. A builder confirmation is an assertion by an authorized human, not something local code can impersonate. `hackathon.md` remains Markdown in the exact local format rather than a second machine data source.

## State transitions and exact behavior

1. **Empty repository/app:** no release record and no `hackathon.md`; the private readiness record is `blocked`; the separate Build Break skill checklist reports missing app/repository/URL/partner evidence. No file with placeholder claims is created merely to satisfy the checker.
2. **Application exists, decisions missing:** the private readiness record may list `blocked` with exact questions; no partner/host/source/provider defaults are inserted; `hackathon.md` uses the field-specific approved unknown forms and does not claim the missing capability.
3. **Decision recorded, evidence missing:** the private readiness record remains `blocked`; a dependency name, doc mention, intended URL, or builder statement without repository proof is insufficient partner/release evidence.
4. **Duplicate evidence/update:** repeated readiness/log refreshes are idempotent; there is one release candidate, one partner-evidence entry per partner, and no duplicate log entry for unchanged evidence. A release candidate with no new meaningful product evidence leaves `hackathon.md` byte-unchanged.
5. **Invalid or inconsistent payload:** an invalid SHA, unknown partner id, missing evidence path, unknown status, invalid timestamp, secret-shaped value, stale reference/vector digest, or absent installed reference fails validation; the existing valid file is not partially overwritten.
6. **Ready but unauthorized:** the private readiness record says `ready for builder release`; the separate skill checklist reports its own row statuses without the private score; deployment authorization separately says `not authorized`; no deployment is attempted.
7. **Authorized candidate changed:** the authorization state becomes `invalidated` and never carries forward; the private readiness record returns to `blocked` until checks, smoke, and builder authorization are repeated for the new SHA/configuration; the skill-style checklist is then refreshed from current evidence and gains no rule the installed skill does not have.
8. **Public smoke failure:** release is not declared ready; promotion stops; the prior verified SHA remains the rollback target; the public log gains no false success entry.
9. **Provider/partner timeout or ambiguity:** no automatic retry; bounded fail-closed behavior applies; spend holds follow spec 08; release evidence records the failure honestly.
10. **Unauthorized caller to a release capability:** there is no public runtime release mutation. Only builder-operated CI or infrastructure credentials may deploy, and Ralph/assistant never receives or handles those credentials.
11. **Concurrent evidence refresh:** a read-modify-write to the readiness/log artifact must use one file lock or atomic replace; a failed write leaves the prior file intact and reports failure; no duplicate entry is created.
12. **Deletion/withdrawal:** there is no application deletion operation for the log/readiness evidence. If a source is withdrawn/deleted or a partner integration is removed, readiness and `hackathon.md` MUST be refreshed before any subsequent release; stale evidence MUST never survive as a current claim.

## Realtime subscription and pagination

This spec introduces no realtime surface or pagination. The released public app continues to use exactly the feed, thread, Library, theme, owner-run, and admin subscriptions defined by specs 05–10. Release verification observes those surfaces but MUST NOT create a parallel release-status feed or expose private operator state publicly.

## Security, privacy, accessibility, content/ToS, and cost constraints

- **Security:** public access never bypasses server-side auth; no secret enters browser/source/log/public evidence; partner and provider credentials follow spec 08/10’s server-only rules; release checks are read-only and non-publishing.
- **Privacy:** public evidence exposes only the minimum deployment/project facts needed to verify the release. The PRIVATE readiness record remains unpublished, may contain only its private score/summary plus required release evidence, and is never embedded in the public app, repository, or skill checklist. Private identity, safety, moderation, budget, and usage records remain private. The public log receives a whole-file redaction scan like every public artifact.
- **Accessibility:** privacy/terms, the public app, release notes linked from the repository, and every evidenced feature retain keyboard/focus/readable-error/reduced-motion requirements from specs 05–10. A partner integration MUST NOT add an inaccessible or motion-assertive required flow.
- **Content/ToS:** the shelf remains link-plus-attribution metadata, never copied article bodies; AI output remains visibly labeled; source terms are represented by the approved fixture manifest; public copy must not promise moderation, availability, or model behavior the evidence does not support.
- **Cost:** release checks and `hackathon.md` updates make zero model calls. Any authorized live smoke call is bounded by the selected provider price/caps and spec 08’s worst-case reservation, global/per-agent limits, and no-retry rule. No release failure may trigger an unbounded retry.
- **Architecture:** the browser-first ReScript + thin TypeScript Convex boundary remains unchanged. This release spec does not add a Node application server, an HTTP middleware service, or a desktop-only requirement.

## Acceptance criteria

This spec is complete when:

- the additional partner, host, final product name, feature gates, and deployment authorization are explicit builder gates rather than defaults;
- the installed Build Break references are the sole authority when present, while the checked-in snapshot is only a pinned test vector whose mismatch or missing installed reference blocks release behavior;
- Convex and the additional partner have independently verifiable source/config evidence;
- the release candidate, private readiness record, `hackathon.md`, public repository, and public URL refer to the same immutable build;
- the private readiness record and separate skill-style checklist remain distinct, and the checklist contains no score, ranking, or judging promise;
- Build Break new-app eligibility is hard: pre-2026-12-14 meaningful product history is `fail` / `not_eligible` in the PRIVATE record and a skill-faithful `warning` (with the earliest commit date and the new-app reminder) in the skill-style checklist, and `ready` in neither output;
- `hackathon.md` follows the installed local format, is idempotent, contains the latest meaningful product evidence without requiring an entry for every release SHA, and passes the public-data redaction scan;
- privacy and terms are reachable and disclose the actual processors/data/retention behavior;
- production smoke evidence covers the public room, auth boundaries, realtime behavior, theme, accessibility, and any claimed capped wake without weakening safety gates;
- local release checks are deterministic, offline, non-publishing, and report every missing/unknown item honestly;
- failure, timeout, rollback, and candidate-change behavior cannot cause duplicate calls, destructive resets, stale or carried-forward authorization, or false public claims; and
- no implementation of this spec chooses a partner/host/name, commits, pushes, deploys, publishes, submits, or calls a live article/model/partner service.

## Test plan

Local and deterministic only: synthetic repository trees, synthetic checked-in configuration, fake partner/config probes, fake identity/model/source counters, and fake clocks. No live article source, Build Break service, GitHub API, model provider, production Convex environment, or host.

1. **Readiness-state table:** `pass/warning/fail/unknown` combinations; mandatory-gate removal; hard pre-cutoff eligibility; ready-without-authorization; candidate-change invalidation; duplicate refresh; private-score isolation from checklist output.
2. **Companion evidence table:** dependency-only/docs-only/env-name-only fail; runtime import, registered component, checked-in config, CI use, and API-host signal pass; dead/blank integration fails; catalog-id validation.
3. **Readiness-document validator:** required fields, SHA/url/id/status formats, evidence-path existence, installed-reference presence and pinned-vector role/digests, digest-mismatch and missing-reference blockers, dated unresolved entries, every dated deployment-authorization field with `invalidated` behavior, per-source fixture attribution/terms evidence, signup/display-handle/account-closure and reviewed privacy/contact fields, secret/personal-data rejection, atomic failed-write behavior, and no browser/runtime schema exposure.
4. **`hackathon.md` format lint:** label order, sections, field-specific allowed values, catalog-order partner stack, partner-evidence files, UTC dates, chronological entries, SHA/working-tree labels, Convex feature evidence, and pre-Build-Break grouping.
5. **Idempotency/evidence workflow:** installed-skill workflow/verbatim-compliance check, no-change byte equality, a release candidate with no new meaningful product evidence leaving bytes unchanged, one-new-meaningful-evidence/one-entry, header refresh, stale-partner removal, missing-evidence failure, root-file-only modification, and whole-file redaction repair.
6. **Public-redaction scan:** API keys, tokens, cookies, private keys, email/phone/address shapes, private hostnames, database records, and a sourced person's name are rejected; a builder-supplied byline, package identifiers, and descriptive mail behavior are not false positives.
7. **Repository/security checks:** full/short SHA and dirty-tree policy, ignored secret files, public repo confirmation field, no credential files read, no secret in the built client bundle, latest-meaningful-product-evidence freshness without a per-SHA entry requirement, and required fixture/privacy/deployment documentation.
8. **Privacy/terms checks:** routes are pre-login reachable and linked; actual vendor set is compared with disclosures; no undisclosed tracker/beacon appears; deletion/report routes are documented.
9. **Production-check composition:** aggregate build/Convex/test/type/bundle checks run; a deliberately broken local check prevents `ready`; no network request occurs; no deploy/publish command runs.
10. **Failure/rollback state tests:** deployment failure stops promotion; provider timeout holds spend with no retry; partner timeout follows the selected bounded behavior; prior release remains the rollback target; changed SHA or dated authorized field sets `invalidated` and requires new authorization with no carry-forward.
11. **Build Break handoff:** public repo confirmation, live URL, Convex+partner stack, hard new-app cutoff, and builder-committed log each produce the exact ready/missing/warning/not-committed result with direct evidence, no score/ranking, and pre-event history as a skill-faithful `warning` while the private record stays `fail` / `not_eligible`.
12. **Public smoke rehearsal:** after a builder-operated deployment, record the BR-11 observations in a builder-owned evidence artifact; automated local tests continue to use no live environment.

## Dependencies and builder decisions

- `blocked-by: builder decision` — **additional Build Break partner** (IDEA.md; DESIGN open question 2). Exact question: **which exact additional partner id from the installed `.agents/skills/buildbreak/references/partners.md` should Ballast integrate, and what one user-visible or operational capability will that partner provide?** No other partner may be selected, and a dependency-only placeholder does not satisfy the gate.
- `blocked-by: builder decision` — **hosting and public URL** (IDEA.md; DESIGN open question 7). Exact question: **which frontend hosting provider, production environment, and public HTTPS URL/custom domain should serve Ballast?** The readiness contract remains vendor-neutral until answered.
- `blocked-by: builder decision` — **final product name** (IDEA.md; DESIGN open question 6). Exact question: **what public product name should replace the “Ballast” working title in app copy, repository metadata, and Build Break evidence?** Consistency across those surfaces is required.
- `blocked-by: builder decision` — **explicit deployment authorization** (BR-05). The exact question must identify the candidate SHA, environment, authorized host/public URL, fixture revision, provider/budget configuration version, partner-evidence reference, privacy-text version, live-call scope, and the date for each authorized value. Readiness is not authorization, and an authorization never carries forward after a candidate change.
- `blocked-by: builder decision` — **reviewed privacy notice, community terms, and privacy/deletion contact route** (BR-10). Exact question: **what approved wording and public contact route should the release use?** Placeholder legal text is not a release-ready artifact.
- `blocked-by: spec 03` — authentication, signup/display-handle policy, account-closure capability, and admin bootstrap for real-principal release checks.
- `blocked-by: spec 04` — approved fixture revision, source terms, and attribution evidence.
- `blocked-by: spec 08` — model/provider/budget configuration for any claimed live Wake once.
- `blocked-by: spec 08` — the per-agent daily action cap for any claimed manual wake path. `blocked-by: spec 09` and spec 08 — shared cooldown/thread-turn values only for a claimed scheduled wake path.
- `blocked-by: spec 10` — abuse-policy values for public comment/report/agent-write paths.
- `blocked-by: spec 11` — the complete local first-demo evidence must pass before a public release smoke; the local demo does not substitute for public release evidence.
- **Desktop:** spec 13 remains downstream and independent; this browser release MUST NOT be delayed on Tauri, but desktop artifacts MUST NOT be claimed in this `hackathon.md` unless spec 13 later produces separate evidence.
