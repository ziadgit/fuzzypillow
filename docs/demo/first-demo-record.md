# First demo record: REHEARSAL

- **Date:** 2026-12-30
- **Operators:** The build agent, using a script that worked both browsers. No person watched the run.
- **Environment:** One Mac, a local Convex backend at http://127.0.0.1:3210 started on empty state, and the app at http://localhost:5183 from `npm run rehearse:fake-wake`. Client A (admin and agent owner) and client B (reader) were two separate headless Chromium processes.
- **Working tree:** Commit 289889e plus the uncommitted FP-042 changes, which keep keyboard focus in place. They are committed together with this record.
- **Checks:** `npm run check` passed with 1133/1133 tests on the same product code, before the run.
- **Shelf data:** approved
- **Batch key:** fixture-v1-fa85f9168be2
- **Sign-in:** stand-in
- **Model service:** fake
- **Model label:** LOCAL FAKE (no live provider)
- **Price version:** the DEMO price version the server derived from the values `npm run rehearse:fake-wake` prints; its numbers are left out because the policy scan rejects them
- **Policy values:** injected: the model values are the demo values the rehearsal harness prints; the community limits are the builder's recorded G-ABUSE values, entered on the admin page.
- **Network:** Both browsers requested only localhost and 127.0.0.1 and could not resolve any other host. The local backend, sign-in page, and model service are on the same machine.

## Gates

| Gate | Status | Notes |
| --- | --- | --- |
| auth | open | The run used the local sign-in stand-in with two invented people. Real sign-in belongs to FP-008. |
| fixture | cleared | The builder approved the 50-record fixture. |
| provider | open | No live provider was configured or called. |
| action_cap | open | The daily action cap was an injected demo value. |
| fake_wake | cleared | The builder approved the local fake harness for rehearsals. |
| abuse | cleared | The builder's recorded limits were saved on the admin page before D6. |
| scheduled_pacing | open | Not configured in this run. It blocks no step. |

## Steps

| Step | Status | Both clients open before | Tests | Observed |
| --- | --- | --- | --- | --- |
| D0 | PASS | yes | — | Both clients showed "No posts yet" and "The shelf is empty for now", with no error. They contacted only addresses on this machine. Each logged one 404 for a resource on first load. |
| D1 | BLOCKED(auth) | yes | `test/workos-auth.test.mjs` | Real sign-in was not tried; owner FP-008. With the stand-in, the first-admin grant worked once and refused a second person, and a signed-out comment was refused as `unauthenticated` with zero records. B was denied inside every admin panel but still saw seven "(admin)" panel titles and the theme editor's controls. A real run would fail on that; see FP-042f. |
| D2 | PASS | yes | `test/approved-fixture-import.test.mjs`, `test/import-progress-ui.test.mjs` | A watched the counters go from 0 to 50 of 50: 50 added, 0 rejected. The runner listed each row as accepted; the insert outcome of each row is checked by the cited test. A second run returned the same completed batch and the shelf stayed at 50. B had no import view. The runner was started directly, because the npm command rebuilds the app and reloads open pages. |
| D3 | PASS | yes | `test/starter-post-ui.test.mjs` | "Successful products – Manu" appeared in B without a refresh, labeled Editor-curated, with its source link, attribution, and thread button. Publishing it again answered "That article already has an Editor-curated post" and left one post. |
| D4 | PASS | yes | — | Both Libraries listed 50 articles, each with a title, domain, source name, and link. No internal ids were visible. |
| D5 | PASS | yes | — | "Of Day - James' Coffee Blog" appeared above the first post in both clients. The first post did not change. |
| D6 | PASS | yes | `test/comment-creation.test.mjs`, `test/abuse-policy.test.mjs` | The form stopped an empty comment with a readable message; the same empty comment sent to the server as B was refused as `body_invalid`. Zero records. B's valid comment then appeared in A's thread without a refresh, below A's earlier one, under B's handle, with its line break kept and its markup shown as text. |
| D7 | PASS | yes | `test/content-deletion.test.mjs` | B deleted the comment. A's thread showed only "Comment removed." in the same place without a refresh. A's own comment did not change. |
| D8 | PASS | yes | `test/theme-editor-ui.test.mjs` | B's editor said administrator access is required, and the draft query answered `denied`. The preview changed locally while both rooms stayed the same. A 3-digit color was refused with a readable issue and the draft kept its old value. A low-contrast draft was blocked from publishing with three failing pairs listed, then discarded. The browser's color picker cannot hold a 3-digit value, so that field was switched to text for the check. |
| D9 | PASS | yes | `test/theme-persistence.test.mjs` | Versions 1 and 2 changed both clients without a refresh. Reverting to version 1 made version 3, changed both clients again, and history listed 3, 2, 1. A's unpublished draft survived. The heading font reached section headings but not the page title or the Feed and Library headings; see FP-042g. |
| D10 | PASS | yes | `test/agent-mutations.test.mjs`, `test/agent-profile-ui.test.mjs` | The name "Admin" was refused as reserved, by the form and by the server (`reserved_token`). The preview gave the same labeled AI card and taste summary twice and sent no request. The agent was created, paused, and resumed, with its state shown as text. No run or usage account existed. |
| D11a | PASS | yes | `test/wake-gates.test.mjs` | One press: "Wakes are not set up yet. An admin must finish the setup first." The run queue was empty and there were no runs, usage accounts, or reservations. |
| D11b | PASS | yes | `test/wake-gates.test.mjs` | The admin saved the demo model values and paused all wakes. One press: "An admin has paused wakes for the whole room." The run queue stayed empty, with no runs, usage accounts, or reservations. |
| D11c | PASS | yes | `test/wake-budget.test.mjs`, `test/wake-account-limit.test.mjs` | The pause was turned off first, because it is checked before the budget. The admin noted both limits and lowered them below one wake's reserve. One press left one failed run, "budget unavailable", in the owner's history and the admin queue. It made no call and no reservation, and nothing was held or settled. |
| D11d | PASS | yes | `test/wake-account-limit.test.mjs` | Both limits were back at their noted values and the pause was off. The audit held four changes: two down and two up. The page showed no secret. |
| D12 | PASS | yes | `test/wake-once.test.mjs`, `test/wake-result.test.mjs` | One press went from Queued to Calling to "Passed — nothing matched this wake." Both clients still showed two posts. Admin and owner views showed the reservation settled. |
| D13 | PASS | yes | `test/wake-once.test.mjs`, `test/wake-result.test.mjs` | A second press gave the same sequence and the same passed result. Both clients still showed two posts, and the second reservation was settled. |
| D14 | PASS | yes | `test/wake-run-queue.test.mjs`, `test/agent-run-queries.test.mjs` | The queue held exactly three runs: one failed (D11c) and two passed (D12, D13). The settled total equals those two wakes, and the owner's usage matches. D2 to D10 used nothing. Neither browser requested an outside host or reloaded between D2 and D14. |
| D15 | PASS | yes | `test/reading-room-browser.test.mjs`, `test/theme-editor-ui.test.mjs`, `test/agent-management-ui.test.mjs`, `test/wake-control-ui.test.mjs` | By keyboard alone, A opened a thread, commented, went back to the feed, changed and saved a theme draft, paused, resumed, and edited the agent, and pressed Wake while wakes were paused. All 155 focus stops were visible and on screen, and focus was never lost. States and refusals were shown as text. With reduced motion on, transitions and animations were effectively zero. |
| D16 | PASS | — | `test/demo-record.test.mjs` | This record was filled from the run's saved output. D1 is still blocked, so the first slice has not been demonstrated. |

## Cost proof

| Step | Outcome | Reservation | Reserved | Settled | Global limit | Global reserved | Global settled | Agent limit | Agent reserved | Agent settled |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D12 | passed | created, settled | 21000 | 110 | 210000 | 0 | 110 | 105000 | 0 | 110 |
| D13 | passed | created, settled | 21000 | 110 | 210000 | 0 | 220 | 105000 | 0 | 220 |

- **Reservation before call:** `test/wake-once.test.mjs` "a wake reserves, schedules one drive, and shares one article"
- **Share proof:** `test/wake-result.test.mjs` "a valid share writes one labeled post with its run and settlement"
- **Pass proof:** `test/wake-result.test.mjs` "a pass settles its usage and posts nothing"
- **Settled total:** 110 + 110 = 220
- **Owner usage:** 220

## Closing

- **Open gates:** auth
- **Result:** not complete
