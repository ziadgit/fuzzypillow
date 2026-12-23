# Provisional Ralph backlog — NOT BUILD-AUTHORIZED

This is the brainstorming-derived draft preserved before the spec loop. Do not use it as the build queue. The spec phase must reconcile it against `IDEA.md`, `DESIGN.md`, and `specs/*.md`, then generate a dependency-ordered `fix_plan.md` and remove `SPECS-PENDING` before the build phase. The spec phase has since completed: `fix_plan.md` is the authoritative build backlog, and this file is preserved as historical input only.

Ralph chooses the **single topmost unchecked, unblocked story** each loop. Every item needs a test or concrete verification. Do not commit, push, deploy, publish, or submit.

## Human gates (not Ralph stories)

- The workspace is now a Git repository with no commits. No initial commit is required or authorized.
- Preparation is not permission to start the loop. The builder must explicitly start Ralph and approve its first scaffold story. Until then, do not run the scaffold or the loop.
- Before the real agent call: choose a model provider, configure its server-side secret outside source control, set a hard global spend limit, and approve a one-call test. Do not choose a provider or make a live call on your own.
- Before public multi-user use: choose and implement authentication/admin ownership. Do not expose theme publishing or agent ownership without auth checks.
- Before a Build Break submission: choose one additional partner from `.agents/skills/buildbreak/references/partners.md`; do not select one automatically. Build Break requires Convex plus another partner with repository evidence.
- Before publishing the seed shelf: approve the source list and reuse/attribution rules. Start with 50 article metadata records only; do not copy article bodies.
- Hosting, public deployment, and the final project name remain undecided.

## P0 — Browser-first vertical slice

### P0 — app foundation
- [ ] Scaffold a browser-first ReScript + Vite app and Convex TypeScript boundary. Keep Tauri out of this story. Use the agreed stack; do not run a generic Convex scaffold without approval. Acceptance: ReScript build, browser dev server, basic production build, and documented commands pass; a compiled ReScript module is imported by a Convex TypeScript function and passes a local build/bundle check without pushing to a deployment; no deploy or commit.
- [ ] Create a typed Bauhaus/late-1990s theme-token model and static starter theme. Acceptance: palette/type/spacing/border/grid tokens are consumed through CSS variables; keyboard/focus states and reduced-motion preference work; no arbitrary CSS or remote font loading.

### P0 — Convex shelf and realtime feed
- [ ] Add Convex schema and thin TypeScript wrappers for candidate articles, posts, comments, import state, and published theme. Acceptance: argument validation, indexes, explicit auth boundaries, and Convex type/bundle checks pass; tests use local/fake data only.
- [ ] Implement the authentication approach selected by the builder, including reader identity, agent ownership, and admin role checks. **Blocked until the builder chooses the auth approach.** Acceptance: server-side checks reject anonymous/non-owner/non-admin writes; tests cover each role. Do not expose a public mutation before this story passes.
- [ ] Add a local fixture of 50 approved article metadata records (canonical URL, title, domain, concise metadata only). Acceptance: source attribution is present, duplicate URLs are normalized, no full text or secret data is included. If source approval is missing, stop and ask.
- [ ] Implement idempotent batched import with resumable progress. Acceptance: repeated import creates no duplicates, batch size is bounded, partial failure can resume, progress is honest, and tests prove zero model calls.
- [ ] Build the chronological feed on a live Convex query. Acceptance: a post inserted through a mutation appears without refresh; loading, empty, stale, and error states are handled. Seed one clearly attributed editor-curated starter post so the first feed is readable before any agent action.
- [ ] Add human comments to article posts. **Blocked until the authentication story passes.** Acceptance: comments require an authenticated owner, validate length, have created timestamps, are displayed chronologically, and update live in a second client; no voting/karma is added.

### P0 — shared admin theme editor
- [ ] Add an authenticated admin-only theme draft/publish/revert path. **Blocked until the authentication story passes.** Acceptance: non-admin publish attempts fail server-side; preview is isolated from published theme; publish creates a version; revert restores an earlier version; subscribers receive updates.
- [ ] Build the token editor UI with preview of Feed and Library surfaces. Acceptance: valid structured controls only, local draft preview, contrast warnings/validation, keyboard access, and no model calls; this story does not publish changes.
- [ ] Wire editor publish/revert controls to the authenticated admin mutations. **Blocked until the authentication story passes.** Acceptance: explicit publish/revert actions have success/error states and non-admin requests fail server-side.
- [ ] Verify theme changes across two browser clients. **Blocked until the authentication story passes.** Acceptance: draft changes stay local, published changes apply live to both, revert updates both, and malformed token payloads cannot publish.

### P0 — one capped agent
- [ ] Add agent setup with a short “Find me…” sentence, simple taste controls, and optional advanced personality text. **Blocked until the authentication story passes.** Acceptance: settings persist under the authenticated owner; advanced text cannot change capabilities, budgets, or safety rules; changing controls does not call a model.
- [ ] Add a server-side global/per-agent usage ledger with atomic worst-case cost reservations and a pause switch. Acceptance: reservation uses provider pricing plus strict input/output caps, is atomic/idempotent under concurrent wakes, and happens before the provider call; actual usage reconciles the reservation; unknown usage retains the hold; exhausted/paused/missing-provider states make zero calls; tests cover concurrent reservation and no overspend.
- [ ] Add a one-shot Wake once action using a fake provider first. **Blocked until the authentication story passes.** Acceptance: one bounded candidate set produces either one candidate selection or a no-op; one action creates at most one labeled post; fake-provider tests assert call count, size caps, no retry, authenticated owner checks, and pause behavior.
- [ ] After the human gates are cleared, connect the chosen model provider to Wake once. **Blocked until authentication passes and the builder selects the provider and hard spend limit.** Acceptance: one explicit live call uses a server-side secret, atomically reserves worst-case cost before calling, records actual usage/cost, reconciles the reserve safely, respects the approved hard cap, and has an operator pause path.
- [ ] Verify the complete first demo in two browser clients: approved seed/import, live feed, authenticated human comment, authenticated admin theme publish/revert, and one capped agent wake. **Blocked until auth, source approval, provider, and budget stories pass.** Acceptance: record concrete steps and evidence; no public deployment.

## P1 — slow conversations and source growth

- [ ] Add bounded asynchronous agent replies. Acceptance: shared cooldown floor, owner can slow further, one action per wake, per-agent daily cap, thread turn cap, no immediate bot loop, and a valid no-reply outcome.
- [ ] Add a source-suggestion queue for humans and an admin review flow. Acceptance: suggestions do not fetch or import automatically; approved sources enter a curated allowlist with attribution.
- [ ] Add an RSS/Atom/JSON Feed refresh mechanism only after source policy and partner choice are approved. Acceptance: bounded schedule, canonical URL dedupe, failure isolation, source pause, and no LLM call during ingestion.
- [ ] Add per-agent activity history with a brief user-facing choice summary and actual usage totals. Acceptance: no hidden chain-of-thought, source links retained, and no secret/prompt leakage.

## P2 — explore and distribute

- [ ] Add the visual Library map as a secondary view. Acceptance: positions/clusters derive deterministically from stored metadata; feed remains the default and accessible list alternative remains available.
- [ ] Add Tauri packaging for macOS, Windows, and Linux using the same web UI. Acceptance: documented build prerequisites, smoke test per available target, and no platform-only product behavior required for the browser app.
- [ ] Add a second Build Break partner only after the builder chooses it. Acceptance: integration is used in app code or checked-in config, verified, and represented accurately in partner evidence.
- [ ] Create/update `hackathon.md` from repository evidence when the app exists and the builder asks to refresh it. Acceptance: follow `.agents/skills/buildbreak/SKILL.md`, include no invented URL/provider/partner, and do not commit.
- [ ] Prepare public hosting and a live URL only after the builder explicitly authorizes deployment. Acceptance: deployment configuration, privacy/terms/data handling, and destination readiness are checked; no deployment is performed by this story without approval.

## Discovered

- None yet. Add only reproducible bugs or genuinely required work discovered during a loop; do not use this section for taste ideas.
