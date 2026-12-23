import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveFixtureBatchKey,
  prepareFixtureImport,
  runFixtureImport,
} from "../scripts/import-runner.mjs";
import { getCounters } from "./doubles/registry.mjs";

const now = 1_800_000_000_000;
const sourceManifest = [
  {
    sourceKey: "synthetic-source",
    sourceName: "Synthetic Source",
    siteUrl: "https://example.com/",
    attributionNote: "Synthetic attribution evidence for local tests only.",
    termsNote: "Synthetic reuse-terms evidence for local tests only.",
    approved: true,
    approvedBy: "synthetic-test-fixture",
    approvedAt: 1_730_000_000_000,
  },
];

const fixture = {
  fixtureVersion: 1,
  sources: sourceManifest,
  articles: Array.from({ length: 50 }, (_, index) => ({
    url: `https://example.com/import/${index}`,
    title: `Synthetic article ${index}`,
    sourceKey: "synthetic-source",
    excerpt: "A bounded synthetic excerpt.",
    publishedAt: 1_730_000_000_000,
    language: "en",
  })),
};

const bytesFor = (value) => new TextEncoder().encode(JSON.stringify(value));
const clone = (value) => structuredClone(value);

const progressFor = (state) => ({
  state: state.state,
  counts: {
    totalRecords: 50,
    processedRecords: state.processed,
    insertedRecords: state.inserted,
    updatedRecords: state.updated,
    rejectedRecords: state.rejected,
  },
  cursor: state.state === "completed" ? null : `offset:${state.processed}`,
  sourceManifestDigest: "a".repeat(64),
  ...(state.errorCode === undefined ? {} : { errorCode: state.errorCode }),
  ...(state.errorSummary === undefined
    ? {}
    : { errorSummary: state.errorSummary }),
  createdAt: 1,
  updatedAt: 2,
  ...(state.completedAt === undefined ? {} : { completedAt: state.completedAt }),
});

const createDriver = ({
  mode = "success",
  initial = null,
} = {}) => {
  let state = initial
    ? clone(initial)
    : {
        state: "running",
        processed: 0,
        inserted: 0,
        updated: 0,
        rejected: 0,
      };
  const calls = {
    read: 0,
    claim: 0,
    resume: 0,
    chunk: 0,
    markFailed: 0,
  };
  const applied = new Set();

  const commit = (records) => {
    for (const record of records) {
      assert.equal(applied.has(record.url), false, "row was applied twice");
      applied.add(record.url);
    }
    state.processed += records.length;
    state.inserted += records.length;
    if (state.processed === 50) {
      state.state = "completed";
      state.completedAt = 3;
    }
  };

  return {
    calls,
    applied,
    snapshot: () => clone(state),
    async read() {
      calls.read += 1;
      return state === null ? null : progressFor(state);
    },
    async claim() {
      calls.claim += 1;
      if (state === null) {
        state = {
          state: "running",
          processed: 0,
          inserted: 0,
          updated: 0,
          rejected: 0,
        };
      }
      return progressFor(state);
    },
    async resume() {
      calls.resume += 1;
      state.state = "running";
      return progressFor(state);
    },
    async chunk({ cursor, records }) {
      calls.chunk += 1;
      const expectedCursor =
        state.state === "completed" ? null : `offset:${state.processed}`;
      if (cursor !== expectedCursor) {
        const error = new Error("cursor mismatch");
        error.code = "cursor_mismatch";
        throw error;
      }
      if (mode === "cursor-mismatch") {
        const error = new Error("cursor mismatch");
        error.code = "cursor_mismatch";
        throw error;
      }
      if (mode === "always-fail" || (mode === "fail-once" && calls.chunk === 1)) {
        throw new Error("synthetic transport failure");
      }
      commit(records);
      if (mode === "commit-then-lose" && calls.chunk === 1) {
        throw new Error("synthetic lost response");
      }
      return { progress: progressFor(state) };
    },
    async markFailed() {
      calls.markFailed += 1;
      state.state = "failed";
      state.errorCode = "database";
      state.errorSummary =
        "Import stopped after the bounded reconciliation attempt.";
      return progressFor(state);
    },
  };
};

test("derives the batch key from exact fixture bytes", () => {
  assert.equal(
    deriveFixtureBatchKey(new TextEncoder().encode("{}")),
    "fixture-v1-44136fa355b3",
  );
  const compact = deriveFixtureBatchKey(
    new TextEncoder().encode('{"value":1}'),
  );
  const spaced = deriveFixtureBatchKey(
    new TextEncoder().encode('{ "value": 1 }'),
  );
  assert.notEqual(compact, spaced);
  assert.match(compact, /^fixture-v1-[0-9a-f]{12}$/);
});

test("validates the whole fixture before any transport call", async () => {
  const invalid = clone(fixture);
  invalid.articles.pop();
  const driver = createDriver();
  const result = await runFixtureImport({
    bytes: bytesFor(invalid),
    driver,
    now,
  });

  assert.equal(result.status, "invalid");
  assert.equal(result.validation.valid, false);
  assert.equal(
    result.validation.issues.some((issue) => issue.code === "article_count_invalid"),
    true,
  );
  assert.deepEqual(driver.calls, {
    read: 0,
    claim: 0,
    resume: 0,
    chunk: 0,
    markFailed: 0,
  });
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("returns a payload-free validation report", async () => {
  const prepared = await prepareFixtureImport(bytesFor(fixture), now);
  assert.equal(prepared.report.valid, true);
  assert.match(prepared.report.batchKey, /^fixture-v1-[0-9a-f]{12}$/);
  assert.equal(prepared.report.rows.length, 50);
  const serialized = JSON.stringify(prepared.report);
  for (const forbidden of [
    "Synthetic Source",
    "attributionNote",
    "termsNote",
    "approvedBy",
    "example.com/import",
    "Synthetic article",
    "bounded synthetic excerpt",
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test("imports fifty validated rows in five bounded chunks", async () => {
  const driver = createDriver();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network access is forbidden");
  };
  try {
    const result = await runFixtureImport({
      bytes: bytesFor(fixture),
      driver,
      now,
    });
    assert.equal(result.status, "completed");
    assert.equal(driver.calls.chunk, 5);
    assert.equal(driver.calls.read, 2);
    assert.equal(driver.applied.size, 50);
    assert.equal(result.progress.state, "completed");
    assert.equal(result.progress.counts.processedRecords, 50);
    assert.equal(result.progress.counts.insertedRecords, 50);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("resumes from persisted cursor and count", async () => {
  const driver = createDriver({
    initial: {
      state: "running",
      processed: 20,
      inserted: 20,
      updated: 0,
      rejected: 0,
    },
  });
  const result = await runFixtureImport({
    bytes: bytesFor(fixture),
    driver,
    now,
  });
  assert.equal(result.status, "completed");
  assert.equal(driver.calls.chunk, 3);
  assert.equal(driver.calls.resume, 0);
  assert.equal(driver.applied.size, 30);
});

test("reconciles a lost response from persisted progress without replaying rows", async () => {
  const driver = createDriver({ mode: "commit-then-lose" });
  const result = await runFixtureImport({
    bytes: bytesFor(fixture),
    driver,
    now,
  });
  assert.equal(result.status, "completed");
  assert.equal(driver.calls.chunk, 5);
  assert.equal(driver.calls.read, 3);
  assert.equal(driver.applied.size, 50);
});

test("resends once after a pre-commit failure and then stops cleanly on another failure", async () => {
  const recoverable = createDriver({ mode: "fail-once" });
  const completed = await runFixtureImport({
    bytes: bytesFor(fixture),
    driver: recoverable,
    now,
  });
  assert.equal(completed.status, "completed");
  assert.equal(recoverable.calls.chunk, 6);
  assert.equal(recoverable.calls.read, 3);
  assert.equal(recoverable.applied.size, 50);

  const exhausted = createDriver({ mode: "always-fail" });
  await assert.rejects(
    runFixtureImport({ bytes: bytesFor(fixture), driver: exhausted, now }),
    (error) => {
      assert.equal(error.code, "reconciliation_exhausted");
      assert.doesNotMatch(error.message, /synthetic transport failure/);
      return true;
    },
  );
  assert.equal(exhausted.calls.chunk, 2);
  assert.equal(exhausted.calls.read, 3);
  assert.equal(exhausted.calls.markFailed, 1);
});

test("stops a stale runner after one synchronized read", async () => {
  const driver = createDriver({ mode: "cursor-mismatch" });
  await assert.rejects(
    runFixtureImport({ bytes: bytesFor(fixture), driver, now }),
    (error) => {
      assert.equal(error.code, "stale_runner");
      return true;
    },
  );
  assert.equal(driver.calls.chunk, 1);
  assert.equal(driver.calls.read, 3);
  assert.equal(driver.calls.markFailed, 0);
});

test("treats a completed keyed batch as an idempotent no-op", async () => {
  const driver = createDriver({
    initial: {
      state: "completed",
      processed: 50,
      inserted: 50,
      updated: 0,
      rejected: 0,
      completedAt: 3,
    },
  });
  const result = await runFixtureImport({
    bytes: bytesFor(fixture),
    driver,
    now,
  });
  assert.equal(result.status, "completed");
  assert.equal(driver.calls.chunk, 0);
  assert.equal(driver.calls.claim, 1);
  assert.equal(driver.calls.read, 2);
});
