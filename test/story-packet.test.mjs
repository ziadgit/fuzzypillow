import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPacket,
  eligibleStories,
  expandRequirementIds,
  loadInputs,
  parseBacklog,
} from "../scripts/story-packet.mjs";

const backlog = [
  "## Build rules",
  "",
  "- One story.",
  "",
  "## Builder gates",
  "",
  "- **G-ONE:** decided.",
  "",
  "## Stories",
  "",
  "- [x] FP-001 — Done (SM-01). **Depends on:** none.",
  "- [ ] FP-002 — Gated. **Depends on:** FP-001. **blocked-by: builder decision (G-TWO).**",
  "- [ ] FP-003 — Waits. **Depends on:** FP-002.",
  "- [ ] FP-004 — Ready (SM-02). **Depends on:** FP-001.",
  "- **Debt for FP-004** — validate units.",
].join("\n");
const specs = {
  "specs/10-safety.md": [
    "## Scope",
    "Always here.",
    "## Requirements",
    "- **SM-01 — First:** unrelated rule.",
    "- **SM-02 — Second:** cited rule on `reports`, see SM-01.",
    "- **SM-03 — Zero-call invariant:** binds every story.",
    "## Boundary contract",
    "type ReviewArgs = {};",
    "## Test plan",
    "1. Covers SM-01.",
    "2. Covers SM-01/02.",
  ].join("\n"),
  "specs/05-feed.md": "## Data model\n### `reports`\n- `note`: bounded.\n### `drafts`\n- `body`: private.",
};
const progress = "2026-01-01 — FP-001 — PASS";

test("expands slash lists and ranges of requirement ids", () => {
  assert.deepEqual(expandRequirementIds("FC-07/10/14 and SM-05/SM-06"), [
    "FC-07", "FC-10", "FC-14", "SM-05", "SM-06",
  ]);
  assert.deepEqual(expandRequirementIds("WK-01/WK-06 through WK-08/WK-14"), [
    "WK-01", "WK-06", "WK-07", "WK-08", "WK-14",
  ]);
  assert.throws(() => expandRequirementIds("FC-01 through SM-03"), /crosses prefixes/);
});

test("selects the topmost story whose dependencies are complete", () => {
  const { stories } = parseBacklog(backlog);
  assert.deepEqual(eligibleStories(stories).map(({ id }) => id), ["FP-004"]);
});

test("includes cited rules, shared sections, and notes but not unrelated rules", () => {
  const { story, text } = buildPacket({ backlog, progress, specs });
  assert.equal(story.id, "FP-004");
  for (const expected of ["Always here.", "type ReviewArgs", "binds every story", "`note`: bounded.", "cited rule", "Covers SM-01/02.", "G-ONE", "validate units", "FP-001 — PASS"]) {
    assert.ok(text.includes(expected), `packet omits ${expected}`);
  }
  assert.ok(!text.includes("unrelated rule"));
  assert.ok(!text.includes("`body`: private."));
  assert.ok(!text.includes("Covers SM-01.\n"));
  assert.match(text, /SM-01 specs\/10-safety\.md:4/);
});

test("fails when a cited requirement is undefined or no story is eligible", () => {
  assert.throws(
    () => buildPacket({ backlog: backlog.replace("(SM-02)", "(SM-99)"), progress, specs }),
    /SM-99/,
  );
  assert.throws(
    () => buildPacket({ backlog: backlog.replace("- [ ] FP-004", "- [x] FP-004"), progress, specs }),
    /no eligible story/,
  );
});

test("requires full specs for high-risk stories and the stories split from them", () => {
  for (const id of ["FP-027", "FP-027a"]) {
    const { text } = buildPacket({ backlog: backlog.replaceAll("FP-004", id), progress, specs });
    assert.match(text, /10-safety\.md \(READ IN FULL\)/);
  }
  assert.doesNotMatch(buildPacket({ backlog, progress, specs }).text, /READ IN FULL/);
});

test("resolves every requirement cited by the real backlog", async () => {
  const inputs = await loadInputs();
  for (const { id } of parseBacklog(inputs.backlog).stories) {
    assert.equal(buildPacket({ ...inputs, storyId: id }).story.id, id);
  }
});
