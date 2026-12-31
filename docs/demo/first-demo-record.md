# First demo record: REHEARSAL

- **Date:** 2026-12-31
- **Operators:** The build agent (Ralph), driving headless Chromium with Playwright scripts. No person watched the run.
- **Environment:** One Mac. A local Convex backend in anonymous mode, started on an empty state (the earlier state was moved aside, not deleted), and the app from `npm run rehearse:fake-wake`. Client A (admin and agent owner) and client B (reader) were two separate browser contexts. The run was several scripted sessions against that one backend, and the import ran once through the runner. No environment file was read or changed.
- **Working tree:** Commit a83abe6 (the plan) on top of the product commit 54f. The run used that product code and changed no product file.
- **Checks:** after this record was written, `npm run check:docs` passed (demo record verified), and the 21 cited suites passed 212 of 212 tests.
- **Shelf data:** approved
- **Batch key:** fixture-v1-fa85f9168be2
- **Sign-in:** stand-in
- **Model service:** fake
- **Model label:** LOCAL FAKE (no live provider)
- **Price version:** the DEMO price version the server derived from the values the rehearsal harness prints; its numbers are left out
- **Policy values:** injected: the demo model values the rehearsal harness prints, entered on the Model controls page; the community limits are configured: the builder's recorded G-ABUSE values, entered on the Community limits page
- **Network:** Both browsers requested only 127.0.0.1 and localhost addresses: the app, the local Convex backend, and the stand-in sign-in. The model endpoint on loopback was only contacted by the local probe. Nothing else was contacted.

## Gates

| Gate | Status | Notes |
| --- | --- | --- |
| auth | open | The run used the local sign-in stand-in with two invented people. The first-admin bootstrap ran once. Real sign-in belongs to FP-008a. |
| fixture | cleared | The builder approved the 50-record fixture, and the approved fixture was imported. |
| provider | open | No live provider was configured or called. |
| action_cap | open | The daily action cap was an injected demo value. |
| fake_wake | cleared | The builder approved the local fake harness for rehearsals. |
| abuse | cleared | The builder's recorded limits were saved on the admin page before the comment steps. |
| scheduled_pacing | open | Not configured in this run. It blocks no step. |

## Steps

| Step | Status | Both clients open before | Tests | Observed |
| --- | --- | --- | --- | --- |
| D0 | PASS | yes | — | Both clients showed "No posts yet. Check back later; new posts appear here as they arrive." and "The shelf is empty for now. Articles appear here once an administrator adds them." Connection read "Connection: Live. New posts appear here as they arrive." Requests went only to loopback addresses. |
| D1 | BLOCKED(auth) | yes | `test/workos-auth.test.mjs` | Real sign-in was not tried; owner FP-008a. With the stand-in, both invented people signed in through the app's own button. The first-admin bootstrap worked once, and a second call was refused. The reader's page had no administration group; the admin's page showed Administration at the end of the room. The signed-out comment check was not run in this session; the cited test covers it. |
| D2 | PASS | no | `test/approved-fixture-import.test.mjs`, `test/import-progress-ui.test.mjs` | The runner imported the approved fixture into the local backend: 50 inserted, 0 rejected, completed. A second run returned the same completed batch with the same completion time, and the Library stayed at 50. The admin's Import progress view read "Import completed. 50 of 50 records processed: 50 added, 0 already on the shelf, 0 rejected." Counters were read after the run, not watched live. The reader had no import surface. |
| D3 | PASS | yes | `test/starter-post-ui.test.mjs` | The admin published "Enhanced games – Manu" as an editor-curated post. The reader's feed showed it labelled Editor-curated, with Open thread, without a refresh. Publishing it again answered "That article already has an Editor-curated post. Nothing was changed.", and the feed kept one post. |
| D4 | PASS | yes | — | Both clients showed "Library · 50 articles", and each of the 50 entries had a source link to an https address. The Library section in the reader's client held no internal id text. |
| D5 | PASS | yes | — | The admin published "Of Day - James' Coffee Blog". It appeared above the starter in both clients, and the starter did not move. |
| D6 | PASS | yes | `test/comment-creation.test.mjs`, `test/abuse-policy.test.mjs` | An empty comment was stopped by the browser's required-field check ("Please fill out this field."), with no request sent. With that check removed for one probe, the app refused it with "Write a comment before posting." and the thread kept one comment. The app's form and the server's check are not separated here; the cited tests cover the server. The reader's valid comment appeared in the admin's open thread without a refresh, with its line break kept and its markup shown as text. |
| D7 | PASS | yes | `test/content-deletion.test.mjs` | The reader deleted and confirmed the comment. The admin's open thread showed "Comment removed." in the same place without a refresh, with no body or author. |
| D8 | PASS | yes | `test/theme-editor-ui.test.mjs` | The reader's page had no theme editor. The admin changed the heading font and accent and saved a draft ("Draft saved."). A local preview change moved the preview's heading from serif to monospace while the reader's title stayed put, and was reverted without saving. A three-digit accent was refused with the six-digit message. A low-contrast publish listed three failing pairs and was blocked; the draft was discarded. The colour input was switched to text for the three-digit check. |
| D9 | PASS | yes | `test/theme-persistence.test.mjs` | Publishing version 5 changed the reader's paragraph font from monospace to serif without a refresh. Reverting to version 1 changed the reader's page title without a refresh and created version 3. History listed the versions in descending order. An unpublished body-font draft saved before the revert was still there afterwards. Versions 2 and 4 were published in earlier attempts, and the reader's live change was not measured for them. |
| D10 | PASS | no | `test/agent-mutations.test.mjs`, `test/agent-profile-ui.test.mjs` | The name "Admin" was refused: "Field displayName contains a word reserved for the site, such as admin, editor, or official." A valid agent was created ("Agent created."). Previewing a profile made zero requests to the fake model endpoint. The agent showed Active, then "This agent is paused. Resume it before waking it.", then Active again. Scheduled waking said it was inactive. |
| D11a | PASS | no | `test/wake-gates.test.mjs` | With no model configuration, one press gave "Not started — Wakes are not set up yet. An admin must finish the setup first." |
| D11b | PASS | no | `test/wake-gates.test.mjs` | The admin saved the demo model values ("Last saved" shown) and paused model calls ("Model calls are now paused."). One press gave "Not started — An admin has paused wakes for the whole room. Try again later." The later run queue holds no run from this step. |
| D11c | PASS | no | `test/wake-budget.test.mjs`, `test/wake-account-limit.test.mjs` | The admin turned the pause off first ("Model calls are now allowed."), then lowered the agent's account limit and the all-agents account limit, each with a reason and an audit line showing the change. One press gave "Last wake: Failed — The room's spending rules do not allow this wake right now." The run's detail read "Failure: budget unavailable", with no hold and no settled cost. |
| D11d | PASS | no | `test/wake-account-limit.test.mjs` | The admin restored both account limits, each with an audit line showing the change, and the pause was already off ("Model calls are not paused."). The audit holds four changes: two down and two up. The page showed no secret. |
| D12 | PASS | yes | `test/wake-once.test.mjs`, `test/wake-result.test.mjs` | One press. The owner's status read "Passed — nothing matched this wake.", with "Cost: 1.10 DEMO". Both clients still showed two posts, and neither gained one. The queued and calling states were not captured: sampling each second found only the final state. The admin's run detail showed the reservation held and then settled. |
| D13 | PASS | yes | `test/wake-once.test.mjs`, `test/wake-result.test.mjs` | One press. The owner's history gained a third wake: "Passed — nothing matched this wake.", with "Cost: 1.10 DEMO". Both clients still showed two posts. Its intermediate states were not captured either. |
| D14 | PASS | no | `test/wake-run-queue.test.mjs`, `test/agent-run-queries.test.mjs` | The admin's run queue held three runs: one failed ("budget unavailable") and two passed. The settled total is 220 units, and the owner's usage reads Settled 2.20 DEMO with nothing held. The global account also shows 2.20 DEMO settled. Nothing from D2 to D10 was charged. Neither client requested an outside host. |
| D15 | PASS | no | `test/reading-room-browser.test.mjs`, `test/theme-editor-ui.test.mjs`, `test/agent-management-ui.test.mjs`, `test/wake-control-ui.test.mjs` | Keyboard only, admin client, reduced motion on: feed to a thread (Enter), the comment form (reached, not submitted), Back to feed, the theme editor, Save draft (Enter: "Draft saved."), and the Wake control (reached, not pressed: the action cap is spent). 313 Tab presses; every stop showed a visible focus outline and was on screen. At 320 px nothing scrolls sideways; at 1440 px the reading column is 707 px. |
| D16 | PASS | — | `test/demo-record.test.mjs` | This record was written from the observations above. D1 stays BLOCKED(auth), so the first slice has not been demonstrated. |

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
