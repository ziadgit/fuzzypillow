// A compact reporter for `node --test`.
//
// The default reporter prints one line per passing test, which is most of the
// output of a full suite: about 92 KB for this repository. A build agent reads
// that output on every iteration, so this reporter adds only what the default
// reporter leaves out:
//
//   - every failure, with its file, line, name, message, and stack;
//   - any output a test writes itself, because it can hold evidence a failure
//     message does not.
//
// Node still prints its own totals (tests, suites, pass, fail), so this
// reporter does not repeat them.
//
// Use it with:
//   node --test --test-reporter=./scripts/test-reporter.mjs <files>

import { Transform } from "node:stream";

// Test output a suite writes itself is forwarded, because it can hold evidence
// a failure message does not. The cap keeps a runaway suite from filling the
// agent's context.
const maxForwardedBytes = 20_000;
const maxStackLines = 4;

const failures = [];
let forwardedBytes = 0;

const relativeFile = (file) =>
  typeof file === "string" ? file.replace(`${process.cwd()}/`, "") : "unknown file";

const failureText = (failure) => {
  const error = failure.details?.error ?? {};
  const cause = error.cause ?? error;
  const message = String(cause.message ?? error.message ?? "failed").trim();
  const stack = String(cause.stack ?? error.stack ?? "")
    .split("\n")
    .filter((line) => line.trim().startsWith("at "))
    .slice(0, maxStackLines)
    .map((line) => `  ${line.trim()}`);
  return [
    `FAIL ${relativeFile(failure.file)}:${failure.line ?? "?"} ${failure.name}`,
    `  ${message.split("\n").join("\n  ")}`,
    ...stack,
  ].join("\n");
};

const forward = (data) => {
  const text = String(data?.message ?? data?.chunk ?? "").trimEnd();
  if (text === "" || forwardedBytes >= maxForwardedBytes) return;
  forwardedBytes += text.length;
  process.stdout.write(`${text}\n`);
};

export default new Transform({
  writableObjectMode: true,
  transform(chunk, encoding, callback) {
    const type = chunk.type;
    const data = chunk.data ?? {};
    if (type === "test:fail") failures.push(data);
    else if (type === "test:stdout" || type === "test:stderr" || type === "test:diagnostic") {
      forward(data);
    }
    callback();
  },
  flush(callback) {
    for (const failure of failures) process.stdout.write(`${failureText(failure)}\n`);
    callback();
  },
});
