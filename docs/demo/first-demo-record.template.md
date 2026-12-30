# First demo record
<!--
Copy this file and replace every TODO. Delete this comment in the copy.

- The one recorded run goes in first-demo-record.md. Any other copy must start
  with "# First demo record: REHEARSAL". So must a run that uses the fake model,
  the stand-in sign-in, or injected policy values.
- Shelf data: approved or synthetic. Sign-in: WorkOS or stand-in. Model service:
  live, fake, or none.
- Policy values: "configured: " or "injected: ", then where they come from. Name
  the source and do not copy the numbers; the policy-number scan rejects them.
- Gate status: cleared or open. "open" means this run did not have the real
  thing, even when the builder has already decided it.
- Step status: PASS, FAIL, or BLOCKED(gate) with one gate that is open. Say why
  in Observed, with the story that owns the gate.
- Both clients open before: yes, no, or —. D3, D6, D7, D9, and D12 need yes.
- Tests: test files in backticks, or —. D6 and D10 to D14 need at least one.
- The first FAIL ends the run. Delete the rows after it, fix the cause, and start
  again from D0.
- Cost proof: one row for D12 and one for D13, only when the step is PASS. Read
  the amounts from the admin page after each wake, in whole units. Reservation
  is "created, settled". If D13 is action_cap_reached, put — in its other cells.
  Describe a failed wake in the Observed cell of its step instead.
- Settled total: "100 + 200 = 300", or one number when fewer than two wakes ran.
  It and Owner usage may be — only when D14 is not PASS.
- Open gates: each gate that blocks a step, in the order of the Gates table, or
  none. Result: complete only when every step is PASS in the recorded run,
  otherwise not complete.
- Never include keys, sign-in ids, email addresses, or article text. Titles and
  links are fine.
-->

- **Date:** TODO
- **Operators:** TODO
- **Environment:** TODO
- **Working tree:** TODO
- **Checks:** TODO
- **Shelf data:** TODO
- **Batch key:** TODO
- **Sign-in:** TODO
- **Model service:** TODO
- **Model label:** TODO
- **Price version:** TODO
- **Policy values:** TODO
- **Network:** TODO

## Gates

| Gate | Status | Notes |
| --- | --- | --- |
| auth | TODO | TODO |
| fixture | TODO | TODO |
| provider | TODO | TODO |
| action_cap | TODO | TODO |
| fake_wake | TODO | TODO |
| abuse | TODO | TODO |
| scheduled_pacing | TODO | TODO |

## Steps

| Step | Status | Both clients open before | Tests | Observed |
| --- | --- | --- | --- | --- |
| D0 | TODO | TODO | TODO | TODO |
| D1 | TODO | TODO | TODO | TODO |
| D2 | TODO | TODO | TODO | TODO |
| D3 | TODO | TODO | TODO | TODO |
| D4 | TODO | TODO | TODO | TODO |
| D5 | TODO | TODO | TODO | TODO |
| D6 | TODO | TODO | TODO | TODO |
| D7 | TODO | TODO | TODO | TODO |
| D8 | TODO | TODO | TODO | TODO |
| D9 | TODO | TODO | TODO | TODO |
| D10 | TODO | TODO | TODO | TODO |
| D11a | TODO | TODO | TODO | TODO |
| D11b | TODO | TODO | TODO | TODO |
| D11c | TODO | TODO | TODO | TODO |
| D11d | TODO | TODO | TODO | TODO |
| D12 | TODO | TODO | TODO | TODO |
| D13 | TODO | TODO | TODO | TODO |
| D14 | TODO | TODO | TODO | TODO |
| D15 | TODO | TODO | TODO | TODO |
| D16 | TODO | TODO | TODO | TODO |

## Cost proof

| Step | Outcome | Reservation | Reserved | Settled | Global limit | Global reserved | Global settled | Agent limit | Agent reserved | Agent settled |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D12 | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO |
| D13 | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO |

- **Reservation before call:** `test/wake-once.test.mjs` "a wake reserves, schedules one drive, and shares one article"
- **Share proof:** `test/wake-result.test.mjs` "a valid share writes one labeled post with its run and settlement"
- **Pass proof:** `test/wake-result.test.mjs` "a pass settles its usage and posts nothing"
- **Settled total:** TODO
- **Owner usage:** TODO

## Closing

- **Open gates:** TODO
- **Result:** TODO
