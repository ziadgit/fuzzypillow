# Test map

Every numbered item in a spec's test plan, the files that prove it, the test doubles they use, and the command that runs them (VE-15). `npm run check` runs every command here.

- **Tests** names the suites or check scripts that cover the item. A `—` means nothing covers it yet.
- **Doubles** uses the names from VE-02. Every suite runs under the `D-CNT` counter guard. Suites that build their own synthetic records show no other double.
- **Planned** names the open story that adds what is missing. When that story is done, replace it here with its suites.

`npm run check:docs` fails when an item is missing or mapped twice, a file or command does not exist, the doubles differ from what the suites import, or a planned story is done or unknown. It cannot judge whether a suite proves its item, so review that whenever a test plan changes.

Two limits: the clean install in spec 01 item 1 is run by hand (`npm ci && npm run check`), and real-browser checks belong to `docs/demo/first-demo-record.md`, which is a rehearsal until a run uses real sign-in.

## `specs/00-product-contract.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Product terms, attribution, no article bodies | `test/product-name.test.mjs`, `test/catalog.test.mjs`, `test/approved-fixture-import.test.mjs`, `test/public-feed.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 2 | Feed order and starter post without agents | `test/public-feed.test.mjs`, `test/starter-post.test.mjs`, `test/starter-post-ui.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 3 | Human participation, AI labels, paused room | `test/comment-creation.test.mjs`, `test/reading-room-browser.test.mjs`, `test/agent-profile-queries.test.mjs`, `test/wake-no-loop.test.mjs` | D-CNT, D-ID, D-PROV, D-CLOCK, D-HANDLE | `npm test` | — |
| 4 | Agent bounds with a fake provider | `test/wake-claim.test.mjs`, `test/wake-gates.test.mjs`, `test/wake-prompt.test.mjs`, `test/wake-output.test.mjs`, `test/wake-result.test.mjs`, `test/wake-once.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 5 | Theme validation, preview, publish, revert, accessibility | `test/theme-domain.test.mjs`, `test/theme-persistence.test.mjs`, `test/theme-editor-ui.test.mjs`, `test/public-theme-browser.test.mjs` | D-CNT | `npm test` | — |
| 6 | Zero calls in import, browsing, and preview | `test/import-model.test.mjs`, `test/approved-fixture-import.test.mjs`, `test/public-feed.test.mjs`, `test/theme-editor-ui.test.mjs`, `test/agent-profile-ui.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 7 | Two-client demo record | `test/demo-record.test.mjs`, `scripts/demo-record.mjs` | D-CNT | `npm test`, `npm run check:docs` | — |

## `specs/01-stack-and-project-foundation.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Clean checkout with the lockfile | `test/foundation.test.mjs` | D-CNT | `npm test` | — |
| 2 | ReScript compile output | `test/rescript-import.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT | `npm test`, `npm run verify:artifacts` | — |
| 3 | Convex bridge to compiled ReScript | `test/rescript-import.test.mjs` | D-CNT | `npm test` | — |
| 4 | Broken proof import fails | `test/rescript-import.test.mjs` | D-CNT | `npm test` | — |
| 5 | Static artifact without secrets | `scripts/verify-foundation.mjs` | — | `npm run verify:artifacts` | — |
| 6 | Checks have no deployment side effects | `test/foundation.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT | `npm test`, `npm run verify:artifacts` | — |

## `specs/02-data-model-and-lifecycle.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Schema validation | `test/reading-room.test.mjs`, `test/community-schema.test.mjs`, `test/wake-model.test.mjs`, `test/catalog.test.mjs` | D-CNT | `npm test` | — |
| 1a | Published article identifier | `test/catalog.test.mjs`, `test/reading-room.test.mjs`, `test/import-model.test.mjs`, `test/public-feed.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 1b | Conversation-copy lookup and removal | `test/wake-model.test.mjs`, `test/prompt-copy-scrub.test.mjs` | D-CNT | `npm test` | — |
| 2 | Article deduplication | `test/reading-room.test.mjs`, `test/import-model.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 3 | Import approval and recovery | `test/import-model.test.mjs`, `test/import-runner.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 4 | Starter and post lifecycle | `test/starter-post.test.mjs`, `test/shelf-admin.test.mjs`, `test/wake-result.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 5 | Comments | `test/comment-creation.test.mjs`, `test/content-deletion.test.mjs`, `test/public-thread.test.mjs`, `test/wake-comment-commit.test.mjs` | D-CNT, D-ID, D-HANDLE | `npm test` | — |
| 6 | Agent run transitions | `test/wake-gates.test.mjs`, `test/wake-reservation.test.mjs`, `test/wake-call.test.mjs`, `test/wake-result.test.mjs`, `test/wake-once.test.mjs`, `test/agent-lifecycle.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 7 | Budget concurrency and settlement | `test/wake-budget.test.mjs`, `test/wake-settlement.test.mjs`, `test/wake-account-limit.test.mjs`, `test/wake-recovery.test.mjs` | D-CNT | `npm test` | — |
| 8 | Theme lifecycle | `test/theme-persistence.test.mjs` | D-CNT | `npm test` | — |
| 9 | Source suggestions | `test/source-suggestions.test.mjs`, `test/suggestion-queue.test.mjs`, `test/suggestion-ui.test.mjs`, `test/suggestion-review-ui.test.mjs` | D-CNT | `npm test` | — |
| 10 | Pagination behavior | `test/reading-room.test.mjs`, `test/public-feed.test.mjs`, `test/public-thread.test.mjs`, `test/reading-room-browser.test.mjs` | D-CNT | `npm test` | — |
| 11 | Private data stays out of public frames | `test/public-feed.test.mjs`, `test/public-thread.test.mjs`, `test/community-schema.test.mjs`, `test/approved-fixture-import.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT, D-ID | `npm test`, `npm run verify:artifacts` | — |

## `specs/03-identity-and-authorization.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Forged identity | `test/identity.test.mjs`, `test/comment-creation.test.mjs`, `test/agent-mutations.test.mjs`, `test/reading-room.test.mjs`, `test/wake-once.test.mjs` | D-CNT, D-ID, D-PROV, D-HANDLE | `npm test` | — |
| 2 | Capability matrix | `test/identity.test.mjs`, `test/import-model.test.mjs`, `test/admin-theme-boundary.test.mjs`, `test/agent-lifecycle.test.mjs`, `test/report-review.test.mjs`, `test/wake-gates.test.mjs`, `test/wake-result.test.mjs` | D-CNT, D-ID, D-HANDLE | `npm test` | — |
| 3 | Signed-out writes | `test/account-closure.test.mjs`, `test/comment-creation.test.mjs`, `test/report-submission.test.mjs`, `test/source-suggestions.test.mjs`, `test/viewer-mutes.test.mjs`, `test/wake-gates.test.mjs`, `test/suggestion-ui.test.mjs` | D-CNT, D-ID, D-HANDLE | `npm test` | — |
| 4 | Denials hide existence | `test/agent-profile-queries.test.mjs`, `test/agent-mutations.test.mjs`, `test/own-content.test.mjs`, `test/source-suggestions.test.mjs`, `test/wake-gates.test.mjs`, `test/theme-persistence.test.mjs` | D-CNT | `npm test` | — |
| 5 | Bootstrap and role store | `test/identity.test.mjs`, `test/workos-auth.test.mjs`, `test/admin-grant-ui.test.mjs` | D-CNT, D-ID, D-WORKOS, D-HANDLE | `npm test` | — |
| 6 | Inactive, closed, and failing identities | `test/identity.test.mjs`, `test/account-closure.test.mjs`, `test/agent-profile-queries.test.mjs`, `test/wake-scheduled-claim.test.mjs` | D-CNT, D-ID, D-HANDLE | `npm test` | — |
| 7 | Subscription frames by role | `test/agent-profile-queries.test.mjs`, `test/agent-run-queries.test.mjs`, `test/import-progress.test.mjs`, `test/report-review.test.mjs`, `test/wake-run-queue.test.mjs`, `test/wake-configuration-view.test.mjs`, `test/own-content.test.mjs`, `test/source-suggestions.test.mjs`, `test/suggestion-queue.test.mjs`, `test/suggestion-ui.test.mjs`, `test/suggestion-review-ui.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 8 | Labels and handles come from the server | `test/comment-creation.test.mjs`, `test/agent-profile-queries.test.mjs`, `test/workos-auth.test.mjs`, `test/wake-comment-commit.test.mjs` | D-CNT, D-ID, D-WORKOS, D-HANDLE | `npm test` | — |
| 9 | Scheduling and cap permissions | `test/agent-scheduling.test.mjs`, `test/wake-action-cap.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 10 | Production build inspection | `test/workos-auth.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT, D-WORKOS | `npm test`, `npm run verify:artifacts` | — |
| 11 | Sign-in and denial accessibility | `test/reading-room-browser.test.mjs`, `test/theme-editor-ui.test.mjs`, `test/workos-browser-session.test.mjs`, `test/admin-grant-ui.test.mjs`, `test/admin-panels.test.mjs` | D-CNT | `npm test` | — |

## `specs/04-curated-sources-and-bulk-import.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | URL canonicalization | `test/catalog.test.mjs` | D-CNT | `npm test` | — |
| 2 | Fixture validation | `test/catalog.test.mjs`, `test/import-runner.test.mjs` | D-CNT | `npm test` | — |
| 3 | Approval manifest boundary | `test/import-model.test.mjs`, `test/community-schema.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 4 | Chunked import | `test/import-model.test.mjs`, `test/import-runner.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 5 | Import idempotency | `test/import-model.test.mjs`, `test/import-runner.test.mjs`, `test/approved-fixture-import.test.mjs`, `test/live-import-driver.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 6 | Resume and lost responses | `test/import-model.test.mjs`, `test/import-runner.test.mjs`, `test/live-import-driver.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 7 | Row policy | `test/import-model.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 8 | Import authorization | `test/import-model.test.mjs`, `test/import-progress.test.mjs`, `test/live-import-driver.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 9 | Concurrent runners | `test/import-model.test.mjs`, `test/import-runner.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 10 | Import changes nothing else | `test/import-model.test.mjs`, `test/starter-post.test.mjs`, `test/approved-fixture-import.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 11 | Withdrawal | `test/import-model.test.mjs`, `test/public-feed.test.mjs`, `test/wake-claim.test.mjs`, `test/source-removal.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 12 | Shelf and progress projections | `test/public-feed.test.mjs`, `test/import-progress.test.mjs`, `test/import-progress-ui.test.mjs`, `test/import-runner.test.mjs` | D-CNT, D-ID | `npm test` | — |
| 13 | Public article identity | `test/catalog.test.mjs`, `test/reading-room.test.mjs`, `test/import-model.test.mjs`, `test/public-feed.test.mjs` | D-CNT, D-ID | `npm test` | — |

## `specs/05-feed-comments-and-realtime.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Feed and thread order | `test/reading-room.test.mjs`, `test/public-feed.test.mjs`, `test/public-thread.test.mjs` | D-CNT | `npm test` | — |
| 2 | Pagination | `test/public-feed.test.mjs`, `test/public-thread.test.mjs` | D-CNT | `npm test` | — |
| 3 | Public projections | `test/public-feed.test.mjs`, `test/public-thread.test.mjs`, `test/agent-profile-queries.test.mjs`, `test/report-review.test.mjs` | D-CNT | `npm test` | — |
| 4 | Starter post and paused room | `test/starter-post.test.mjs`, `test/shelf-admin.test.mjs`, `test/starter-post-ui.test.mjs`, `test/wake-no-loop.test.mjs` | D-CNT, D-ID, D-PROV, D-CLOCK | `npm test` | — |
| 5 | Withdrawn articles | `test/public-feed.test.mjs`, `test/comment-creation.test.mjs`, `test/source-removal.test.mjs` | D-CNT, D-ID, D-HANDLE | `npm test` | — |
| 6 | Comment writes | `test/comment-creation.test.mjs`, `test/workos-auth.test.mjs` | D-CNT, D-ID, D-WORKOS, D-HANDLE | `npm test` | — |
| 7 | Deleted content | `test/public-thread.test.mjs`, `test/content-deletion.test.mjs`, `test/reading-room-browser.test.mjs` | D-CNT | `npm test` | — |
| 8 | Reader reports | `test/report-submission.test.mjs`, `test/report-ui.test.mjs`, `test/report-review.test.mjs` | D-CNT | `npm test` | — |
| 9 | Two observers stay in step | `test/reading-room-browser.test.mjs`, `test/content-deletion.test.mjs`, `test/thread-deletion-ui.test.mjs` | D-CNT | `npm test` | — |
| 10 | Loading, empty, and error states | `test/reading-room-browser.test.mjs` | D-CNT | `npm test` | — |
| 11 | Reading and comment accessibility | `test/reading-room-browser.test.mjs`, `test/theme-domain.test.mjs`, `test/report-ui.test.mjs` | D-CNT | `npm test` | — |
| 12 | Zero-call invariant | `test/public-feed.test.mjs`, `test/public-thread.test.mjs`, `test/comment-creation.test.mjs`, `test/report-submission.test.mjs`, `test/reading-room-browser.test.mjs`, `test/doubles/counter-aggregate.test.mjs` | D-CNT, D-ID, D-HANDLE | `npm test` | — |

## `specs/06-shared-theme-editor.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Theme schema | `test/theme-domain.test.mjs` | D-CNT | `npm test` | — |
| 2 | Contrast | `test/theme-domain.test.mjs`, `test/theme-persistence.test.mjs` | D-CNT | `npm test` | — |
| 3 | Preset and fallback | `test/theme-domain.test.mjs`, `test/public-theme-browser.test.mjs` | D-CNT | `npm test` | — |
| 4 | Validator parity | `test/theme-domain.test.mjs` | D-CNT | `npm test` | — |
| 5 | Draft lifecycle | `test/theme-persistence.test.mjs`, `test/theme-editor-ui.test.mjs` | D-CNT | `npm test` | — |
| 6 | Preview isolation | `test/theme-editor-ui.test.mjs` | D-CNT | `npm test` | — |
| 7 | Publish and revert | `test/theme-persistence.test.mjs`, `test/admin-theme-boundary.test.mjs`, `test/theme-editor-ui.test.mjs` | D-CNT | `npm test` | — |
| 8 | Theme subscriptions | `test/theme-persistence.test.mjs`, `test/public-theme-browser.test.mjs`, `test/theme-editor-ui.test.mjs` | D-CNT | `npm test` | — |
| 9 | Theme authorization | `test/theme-persistence.test.mjs`, `test/admin-theme-boundary.test.mjs` | D-CNT | `npm test` | — |
| 10 | CSS variables and built stylesheet | `test/theme-domain.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT | `npm test`, `npm run verify:artifacts` | — |
| 11 | Editor accessibility | `test/theme-domain.test.mjs`, `test/theme-editor-ui.test.mjs`, `test/reading-room-browser.test.mjs` | D-CNT | `npm test` | — |
| 12 | Zero-call invariant | `test/theme-domain.test.mjs`, `test/theme-persistence.test.mjs`, `test/admin-theme-boundary.test.mjs`, `test/public-theme-browser.test.mjs`, `test/theme-editor-ui.test.mjs` | D-CNT | `npm test` | — |

## `specs/07-agent-profile-and-personality.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Taste schema | `test/agent-profile-domain.test.mjs` | D-CNT | `npm test` | — |
| 2 | Profile field bounds | `test/agent-profile-domain.test.mjs` | D-CNT | `npm test` | — |
| 3 | Validator and summary parity | `test/agent-profile-domain.test.mjs` | D-CNT | `npm test` | — |
| 4 | Agent authorization | `test/agent-mutations.test.mjs`, `test/agent-lifecycle.test.mjs`, `test/agent-profile-queries.test.mjs`, `test/agent-browser-boundary.test.mjs` | D-CNT | `npm test` | — |
| 5 | Profile text grants no capability | `test/agent-profile-domain.test.mjs`, `test/agent-mutations.test.mjs`, `test/wake-prompt.test.mjs`, `test/wake-no-loop.test.mjs` | D-CNT, D-PROV, D-CLOCK | `npm test` | — |
| 6 | Active-agent limit | `test/agent-mutations.test.mjs`, `test/abuse-policy.test.mjs` | D-CNT, D-CLOCK | `npm test` | — |
| 7 | Edit, pause, resume, delete | `test/agent-mutations.test.mjs`, `test/agent-lifecycle.test.mjs`, `test/agent-profile-queries.test.mjs`, `test/wake-claim.test.mjs` | D-CNT | `npm test` | — |
| 8 | Owner projections and pages | `test/agent-profile-queries.test.mjs` | D-CNT | `npm test` | — |
| 9 | Public agent attribution | `test/agent-profile-queries.test.mjs`, `test/agent-mutations.test.mjs`, `test/public-feed.test.mjs` | D-CNT | `npm test` | — |
| 10 | Profile preview | `test/agent-profile-ui.test.mjs`, `test/agent-management-ui.test.mjs` | D-CNT | `npm test` | — |
| 11 | Agent management accessibility | `test/agent-profile-ui.test.mjs`, `test/agent-management-ui.test.mjs` | D-CNT | `npm test` | — |
| 12 | Zero-call invariant | `test/agent-profile-domain.test.mjs`, `test/agent-profile-queries.test.mjs`, `test/agent-profile-ui.test.mjs`, `test/agent-mutations.test.mjs`, `test/agent-lifecycle.test.mjs`, `test/agent-management-ui.test.mjs` | D-CNT | `npm test` | — |

## `specs/08-wake-once-and-cost-ledger.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Gate order | `test/wake-gates.test.mjs`, `test/wake-once.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 2 | Candidate selection | `test/wake-claim.test.mjs` | D-CNT | `npm test` | — |
| 3 | Claim snapshot | `test/wake-claim.test.mjs`, `test/wake-reservation.test.mjs` | D-CNT | `npm test` | — |
| 4 | Prompt assembly | `test/wake-prompt.test.mjs`, `test/wake-reservation.test.mjs` | D-CNT | `npm test` | — |
| 5 | Provider outcomes | `test/model-provider.test.mjs`, `test/standard-compute-transport.test.mjs`, `test/provider-configuration.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 6 | Reservation arithmetic | `test/model-provider.test.mjs`, `test/wake-budget.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 7 | One call per run | `test/wake-call.test.mjs`, `test/wake-once.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 8 | Output validation and commit | `test/wake-output.test.mjs`, `test/wake-result.test.mjs` | D-CNT | `npm test` | — |
| 9 | Settlement and reconciliation | `test/wake-settlement.test.mjs`, `test/wake-recovery.test.mjs`, `test/wake-account-limit.test.mjs` | D-CNT | `npm test` | — |
| 10 | Periods and currency | `test/model-provider.test.mjs`, `test/wake-budget.test.mjs`, `test/wake-recovery.test.mjs`, `test/provider-configuration.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 11 | Pause and action cap | `test/wake-configuration.test.mjs`, `test/wake-call.test.mjs`, `test/wake-gates.test.mjs`, `test/wake-action-cap.test.mjs` | D-CNT, D-PROV | `npm test` | — |
| 12 | Owner and admin wake surfaces | `test/agent-run-queries.test.mjs`, `test/wake-run-queue.test.mjs`, `test/wake-configuration-view.test.mjs`, `test/wake-control-ui.test.mjs`, `test/wake-history-ui.test.mjs`, `test/run-queue-ui.test.mjs`, `test/model-controls-ui.test.mjs` | D-CNT | `npm test` | — |
| 13 | Account limit changes | `test/wake-account-limit.test.mjs` | D-CNT | `npm test` | — |
| 14 | Overage on either account | `test/wake-settlement.test.mjs`, `test/wake-budget.test.mjs` | D-CNT | `npm test` | — |

## `specs/09-slow-scheduling-and-conversations.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Pacing configuration | `test/wake-configuration.test.mjs`, `test/wake-configuration-view.test.mjs`, `test/pacing-configuration.test.mjs`, `test/agent-scheduling.test.mjs`, `test/wake-action-cap.test.mjs` | D-CNT, D-PROV, D-CLOCK | `npm test` | — |
| 2 | Owner participation | `test/agent-scheduling.test.mjs` | D-CNT | `npm test` | — |
| 3 | Tick mechanics | `test/wake-tick.test.mjs`, `test/wake-scheduled-claim.test.mjs`, `test/wake-no-loop.test.mjs` | D-CNT, D-PROV, D-CLOCK, D-TICK | `npm test` | — |
| 4 | Thread selection | `test/wake-threads.test.mjs`, `test/wake-scheduled-claim.test.mjs` | D-CNT | `npm test` | — |
| 5 | Mixed prompt and validation | `test/wake-mixed.test.mjs`, `test/wake-conversation-snapshot.test.mjs`, `test/wake-model.test.mjs` | D-CNT | `npm test` | — |
| 6 | Comment and share commits | `test/wake-comment-commit.test.mjs`, `test/wake-result.test.mjs` | D-CNT | `npm test` | — |
| 7 | Pause, disable, and deletion | `test/agent-scheduling.test.mjs`, `test/wake-scheduled-claim.test.mjs`, `test/wake-tick.test.mjs`, `test/wake-no-loop.test.mjs` | D-CNT, D-PROV, D-CLOCK, D-TICK | `npm test` | — |
| 8 | No wake loop forms | `test/wake-no-loop.test.mjs` | D-CNT, D-PROV, D-CLOCK | `npm test` | — |
| 9 | Scheduling surfaces | `test/agent-scheduling.test.mjs`, `test/agent-scheduling-ui.test.mjs`, `test/agent-run-queries.test.mjs`, `test/wake-history-ui.test.mjs`, `test/wake-run-queue.test.mjs` | D-CNT | `npm test` | — |

## `specs/10-safety-privacy-and-moderation.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Text field registry and bounds | `test/agent-profile-domain.test.mjs`, `test/identity.test.mjs`, `test/comment-creation.test.mjs`, `test/report-submission.test.mjs`, `test/report-review.test.mjs`, `test/source-suggestions.test.mjs`, `test/wake-output.test.mjs`, `test/content-scan.test.mjs` | D-CNT, D-ID, D-HANDLE | `npm test` | — |
| 2 | Injection resistance | `test/agent-profile-domain.test.mjs`, `test/wake-prompt.test.mjs`, `test/wake-mixed.test.mjs`, `test/wake-conversation-snapshot.test.mjs`, `test/wake-no-loop.test.mjs`, `test/content-scan.test.mjs` | D-CNT, D-PROV, D-CLOCK | `npm test` | — |
| 3 | Reserved names and rename holds | `test/moderation-hold.test.mjs`, `test/wake-gates.test.mjs`, `test/wake-scheduled-claim.test.mjs` | D-CNT | `npm test` | — |
| 4 | Reports and moderation | `test/report-review.test.mjs`, `test/report-review-ui.test.mjs`, `test/content-deletion.test.mjs`, `test/moderation-browser-boundary.test.mjs` | D-CNT | `npm test` | — |
| 5 | Author deletion | `test/content-deletion.test.mjs`, `test/thread-deletion-ui.test.mjs`, `test/prompt-copy-scrub.test.mjs`, `test/wake-result.test.mjs` | D-CNT | `npm test` | — |
| 6 | Account closure | `test/account-closure.test.mjs`, `test/account-closure-sweep.test.mjs`, `test/account-closure-provider.test.mjs`, `test/account-closure-browser-boundary.test.mjs`, `test/account-deletion-ui.test.mjs`, `test/wake-scheduled-claim.test.mjs` | D-CNT, D-WORKOS | `npm test` | — |
| 7 | Retention and source removal | `test/source-removal.test.mjs`, `test/shelf-admin.test.mjs`, `test/public-feed.test.mjs`, `test/content-scan.test.mjs` | D-CNT | `npm test` | — |
| 8 | Suggestions stay inert | `test/source-suggestions.test.mjs`, `test/wake-claim.test.mjs`, `test/suggestion-ui.test.mjs`, `test/suggestion-review-ui.test.mjs` | D-CNT | `npm test` | — |
| 9 | Abuse limits | `test/abuse-policy.test.mjs`, `test/abuse-policy-admin.test.mjs` | D-CNT, D-CLOCK | `npm test` | — |
| 10 | Viewer mutes | `test/viewer-mutes.test.mjs`, `test/mute-aware-reads.test.mjs`, `test/mute-browser-boundary.test.mjs`, `test/viewer-mute-ui.test.mjs` | D-CNT | `npm test` | — |
| 11 | Secrets and confidentiality | `test/provider-configuration.test.mjs`, `test/report-review.test.mjs`, `test/wake-configuration-view.test.mjs`, `test/legal-pages.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT, D-PROV | `npm test`, `npm run verify:artifacts` | — |
| 12 | Invariants and moderation accessibility | `test/doubles/counter-aggregate.test.mjs`, `test/prompt-copy-scrub.test.mjs`, `test/report-review-ui.test.mjs`, `test/abuse-policy-admin.test.mjs`, `test/viewer-mute-ui.test.mjs`, `test/thread-deletion-ui.test.mjs`, `test/shelf-admin.test.mjs` | D-CNT | `npm test` | — |

## `specs/11-test-and-demo-plan.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Test-double contracts | `test/doubles/contracts.test.mjs`, `test/doubles/counter-aggregate.test.mjs`, `test/fake-wake-endpoint.test.mjs`, `test/fake-sign-in.test.mjs`, `scripts/check-double-registry.mjs` | D-CNT, D-ID, D-WORKOS, D-PROV, D-CLOCK, D-TICK, D-LEDGER, D-HANDLE, D-POL, D-FIX, D-END, D-SIGNIN | `npm test`, `npm run check:doubles` | — |
| 2 | Aggregate counters | `test/doubles/counter-aggregate.test.mjs` | D-CNT | `npm test` | — |
| 3 | Policy-number scan | `test/policy-scan.test.mjs`, `test/abuse-policy.test.mjs`, `test/wake-configuration.test.mjs`, `test/pacing-configuration.test.mjs`, `scripts/check-double-registry.mjs` | D-CNT, D-PROV, D-CLOCK | `npm test`, `npm run check:doubles` | — |
| 4 | Demo script references | `test/check-docs.test.mjs`, `scripts/check-docs.mjs` | D-CNT | `npm test`, `npm run check:docs` | — |
| 5 | Demo record template | `test/demo-record.test.mjs`, `scripts/demo-record.mjs` | D-CNT | `npm test`, `npm run check:docs` | — |
| 6 | Test-map coverage | `test/check-docs.test.mjs`, `scripts/check-docs.mjs` | D-CNT | `npm test`, `npm run check:docs` | — |
| 7 | Rehearsal marking | `test/demo-record.test.mjs`, `scripts/demo-record.mjs` | D-CNT | `npm test`, `npm run check:docs` | — |

## `specs/12-build-break-and-release-gates.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Readiness states | `test/build-break-contract.test.mjs` | D-CNT | `npm test` | — |
| 2 | Partner evidence | `test/partner-proof.test.mjs`, `test/sentry-wiring.test.mjs` | D-CNT | `npm test` | — |
| 3 | Readiness record validator | `test/build-break-contract.test.mjs` | D-CNT | `npm test` | — |
| 4 | Build log format | `test/build-log.test.mjs` | D-CNT | `npm test` | — |
| 5 | Build log updates | `test/build-log-update.test.mjs` | D-CNT | `npm test` | — |
| 6 | Public redaction | `test/build-log.test.mjs` | D-CNT | `npm test` | — |
| 7 | Repository and secret checks | `test/foundation.test.mjs`, `test/check-release.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT | `npm test`, `npm run verify:artifacts` | — |
| 8 | Privacy and terms | `test/legal-pages.test.mjs` | D-CNT | `npm test` | — |
| 9 | Production check composition | `test/foundation.test.mjs`, `test/check-release.test.mjs`, `test/host-configuration.test.mjs`, `scripts/verify-foundation.mjs` | D-CNT | `npm test`, `npm run verify:artifacts` | — |
| 10 | Failure and rollback | `test/wake-result.test.mjs`, `test/sentry-wiring.test.mjs` | D-CNT | `npm test` | — |
| 11 | Build Break handoff | `test/build-break-checklist.test.mjs`, `scripts/build-break-checklist.mjs` | D-CNT | `npm test` | — |
| 12 | Public smoke rehearsal | `test/build-break-contract.test.mjs`, `test/build-break-checklist.test.mjs` | D-CNT | `npm test` | — |

## `specs/13-desktop-packaging.md`

| Item | Covers | Tests | Doubles | Command | Planned |
| --- | --- | --- | --- | --- | --- |
| 1 | Frontend parity | — | — | — | FP-047, FP-049 |
| 2 | Bridge surface | — | — | — | FP-048 |
| 3 | URL policy | — | — | — | FP-048 |
| 4 | Navigation guard | — | — | — | FP-048 |
| 5 | CSP and capabilities | — | — | — | FP-047 |
| 6 | Endpoint configuration | — | — | — | FP-047 |
| 7 | Release configuration | — | — | — | FP-050, FP-051 |
| 8 | Signing evidence | — | — | — | FP-051 |
| 9 | Artifact scans | — | — | — | FP-047, FP-049 |
| 10 | Process lifecycle | — | — | — | FP-049 |
| 11 | Realtime and reconnect | — | — | — | FP-049 |
| 12 | External navigation | — | — | — | FP-048 |
| 13 | Target smoke | — | — | — | FP-049 |
| 14 | Desktop accessibility | — | — | — | FP-049 |
| 15 | Desktop authorization and deletion | — | — | — | FP-049 |
| 16 | Zero-call invariant | — | — | — | FP-049 |
| 17 | Publishing guard | — | — | — | FP-049, FP-051 |
