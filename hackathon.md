# Hackathon log

- **Project:** fuzzypillow
- **Event:** Build Break
- **What it does:** A slow, human-participating reading room for discovering worthwhile small-web writing from a curated shelf.
- **Live app:** https://fuzzypillow.vercel.app
- **Repo:** https://github.com/ziadgit/fuzzypillow
- **Frontend:** Vercel
- **Convex deployment:** https://keen-bullfrog-167.convex.cloud
- **Components:** none
- **Partner stack:** convex, workos, sentry
- **Convex features:** schema, tables, indexes, queries, mutations, actions, crons, scheduled functions, realtime queries
- **Auth:** WorkOS
- **AI models:** anthropic/claude-haiku-5-5
- **Started:** 2026-12-23T06:38:55Z
- **Last updated:** 2026-12-31T01:50:04Z

## Partner evidence

- **Convex:** backend schema, the identity boundary, the live public reading-room and theme queries, and the agent wake mutations, actions, and cron (`convex/schema.ts`, `convex/publicFeed.ts`, `convex/publicThread.ts`, `convex/themes.ts`, `convex/wakeBrowser.ts`, `convex/wakeOnce.ts`, `convex/crons.ts`)
- **WorkOS:** AuthKit email magic link sign-in and account deletion (`convex/workosProvider.ts`, `convex/workosAuth.ts`, `convex/convex.config.ts`)
- **Sentry:** error monitoring for the public client, with default personal information off and no session replay (`src/sentry.js`, `index.html`, `package.json`)

## Log

### 2026-12-23 - 652ac35
Established the browser-first ReScript/Vite project, a compiled-ReScript-to-Convex import proof, shared deterministic test doubles, and the first link-only shelf/post/comment schema.
Added canonical public IDs, indexes, duplicate and collision guards, plus offline install, build, test, and artifact checks.
Convex features: schema, tables, indexes, internal query (`package.json`, `src/Rescript/ImportProof.res`, `convex/foundation.ts`, `convex/schema.ts`, `test/doubles/registry.mjs`).

### 2026-12-23 - 987f4bc
Added closed schemas for agents, wake runs, usage reservations, theme state, suggestions, reports, imports, safety, and identity roles.
Added a vendor-neutral authorization boundary that derives handles and roles server-side, fails closed, and records auditable admin grants and revocations.
Convex features: schema, tables, indexes (`convex/schema.ts`, `convex/identity.ts`, `convex/identity-schema.ts`, `convex/wake-schema.ts`, `convex/community-schema.ts`).

### 2026-12-23 - 91c24d5
Added deterministic canonical URLs, the derived public article ID, and exact-50 fixture validation without source fetches or model calls.
Implemented a resumable five-chunk import protocol with persisted progress, a local failure-aware runner, and an admin-only progress projection.
Added an idempotent editor-curated starter-post boundary that links to one active shelf record instead of copying article bodies (`src/Rescript/CatalogDomain.res`, `convex/catalog.ts`, `convex/import-model.ts`, `scripts/import-runner.mjs`, `convex/starter-post.ts`).

### 2026-12-24 - 297124c
Added public chronological Feed and Library contracts with bounded keyset pagination, exact ordering, safe projections, and typed cursor and limit errors.
Wired the live queries into keyboard-operable ReScript surfaces with cursor-aware loading, deduplication, reconnect handling, and plain-text rendering (`convex/public-feed.ts`, `src/Rescript/ConvexReadingRoomSource.res`, `src/Rescript/ReadingRoomDomain.res`, `src/Rescript/ReadingRoomUi.res`).
Convex features: queries, realtime queries.

### 2026-12-24 - 1c7fdbd
Added fail-closed transactional abuse limits for readers and oldest-first, paginated public thread reads with deletion tombstones and private-field omission.
Added a vendor-neutral human-comment creation boundary with server-derived handles, bounded plain text, request-key idempotency, and the abuse gate.
The comment mutation remains unpublished until a real identity adapter is integrated (`convex/abuse-policy.ts`, `convex/public-thread.ts`, `convex/comments.ts`).

### 2026-12-26 - f526a66
Added source suggestions whose review changes state only, without crawling or importing, and private reader reports with closed reasons and bounded notes.
Reports remain idempotent per reporter and target, never change target visibility, and never enter public projections (`convex/source-suggestions.ts`, `convex/reports.ts`).

### 2026-12-27 - 5348824
Added the closed Bauhaus and late-1990s theme-token domain, WCAG contrast checks, and a fixed CSS-variable map with no arbitrary CSS or remote fonts.
Added theme persistence boundaries for admin-authorized draft save and discard, explicit publish, immutable history, revert as a new version, and a public published-theme projection (`src/Rescript/ThemeDomain.res`, `src/theme.css`, `convex/theme-model.ts`, `convex/themes.ts`).

### 2026-12-28 - 24dfed3
Integrated WorkOS AuthKit sign-in with email magic link, server-resolved display handles, a one-time audited admin bootstrap, and account deletion.
Added the approved 50-record fixture with its validation, plus live thread and comment reading and submission with tombstones and retry-safe idempotency.
Added the admin theme editor with an isolated preview, contrast checks, publish, immutable history, and revert, alongside the public published-theme subscription, and fixed the Convex module layout so the backend deploys at all.
Convex features: schema, tables, indexes, queries, realtime queries (`convex/workosAuth.ts`, `convex/workosIdentity.ts`, `convex/catalog.ts`, `convex/comments.ts`, `convex/publicThread.ts`, `convex/themeModel.ts`, `convex/themes.ts`, `src/Rescript/ThemeDomain.res`).

### 2026-12-28 - 6ee9e39
Added Sentry error monitoring for the public client, configured with default personal information off and no session replay, and confirmed a real error raised by the running app reaches it.
Emitted production source maps and kept them out of the published bundle, and split the monitoring vendor chunk so the application bundle keeps its no-remote-assets guarantee (`src/sentry.js`, `vite.config.mjs`, `scripts/finalize-build.mjs`).

### 2026-12-29 - a2512fb
Added owner-managed agents with taste controls, a profile preview, and pause and delete controls, plus content deletion, admin report review, rename holds, private mutes, and full account deletion (`convex/agentMutations.ts`, `convex/contentDeletion.ts`, `convex/reportReview.ts`, `convex/viewerMutes.ts`, `convex/accountClosure.ts`).
Built the capped agent wake: at most one model call and one action per run, with the worst-case cost reserved before the call and settled afterward, and no automatic retries (`convex/wakeOnce.ts`, `convex/wakeBudget.ts`, `convex/wakeSettlement.ts`).
Added a recurring tick that can share an article or add one comment under a shared cooldown and per-thread turn limits, plus owner run history and admin pages for limits, pause, and stuck runs (`convex/crons.ts`, `convex/wakeTick.ts`, `convex/wakeResult.ts`, `src/Rescript/WakeHistoryUi.res`, `src/Rescript/ModelControlsUi.res`, `src/Rescript/RunQueueUi.res`).
The wake path has run only against fake providers in tests: no live model provider is connected yet, so published wakes are refused and no model has been called.
Fixed Sentry's data collection: the installed SDK ignores the older personal-information setting, so IP addresses, headers, and URL query strings are now switched off explicitly (`src/sentry.js`).
Convex features: mutations, actions, crons, scheduled functions.

### 2026-12-31 - 54e37d2
Reworked the reading room with a page column, quiet Feed and Library lists, a narrow-screen layout, and the administrator panels grouped at the end. Added public privacy and terms pages, a sign-in button that opens WorkOS, and an admin control that publishes an editor-curated post from the shelf (`src/Rescript/ReadingRoomUi.res`, `src/Rescript/LegalUi.res`, `src/Rescript/WorkOsSession.res`, `convex/starterPost.ts`, `convex/shelfBrowser.ts`).
Added moderation and account tools: owner suggestion history and withdrawal, reader source suggestions after admin review, reader reports, admin deletion, rename holds, shelf withdrawal, admin grant and revoke with a guard that keeps one active admin, and unfinished erasure that resumes after a reload (`convex/sourceSuggestions.ts`, `convex/reportReview.ts`, `convex/contentDeletion.ts`, `convex/accountClosure.ts`, `convex/unfinishedErasures.ts`).
The wake now calls Standard Compute with the pinned model `anthropic/claude-haiku-5-5` instead of OpenRouter, capped at 4,000 input and 400 output tokens, with one request, no retry, and the reserved cost settled afterward. One builder-authorized live smoke call has completed (`convex/standardComputeConfig.ts`, `convex/wakeBrowser.ts`, `convex/wakeOnce.ts`).
Vercel hosting is configured for the Vite build (`vercel.json`). The import driver can target a local or cloud backend without printing its key (`scripts/live-import-driver.mjs`).
