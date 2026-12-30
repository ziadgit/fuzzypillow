// The build runner must not spend a model call to discover there is no work.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const runner = path.join(root, "ralph.sh");

test("asks locally for the next story before it calls a model", () => {
  const source = readFileSync(runner, "utf8");
  const check = source.indexOf("story-packet.mjs --next");
  const call = source.indexOf('opencode "${ARGS[@]}"');
  assert.ok(check !== -1, "the runner must ask the packet script for the next story");
  assert.ok(call !== -1, "the runner must still call opencode");
  assert.ok(check < call, "the eligibility check must come before the model call");
});

test("the eligibility check names a story that can be worked on", () => {
  const result = spawnSync(process.execPath, ["scripts/story-packet.mjs", "--next"], {
    cwd: root,
    encoding: "utf8",
  });
  // Either a story is ready, or the backlog is finished and the check fails.
  if (result.status === 0) {
    assert.match(result.stdout, /^FP-\d+[a-z]?\n$/);
  } else {
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), "");
  }
});
