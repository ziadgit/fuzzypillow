#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { importLimits, validateFixture } = await import(
  "../.artifacts/convex/catalog.mjs"
);

export class ImportRunnerError extends Error {
  constructor(code) {
    super(code);
    this.name = "ImportRunnerError";
    this.code = code;
  }
}

export const deriveFixtureBatchKey = (bytes, fixtureVersion = 1) => {
  if (!(bytes instanceof Uint8Array) || fixtureVersion !== 1) {
    throw new ImportRunnerError("invalid_fixture_key_input");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  return `fixture-v${fixtureVersion}-${digest.slice(0, 12)}`;
};

export const summarizeFixtureValidation = (report) => ({
  valid: report.valid,
  issues: report.issues.map(({ code, path }) => ({ code, path })),
  rows: report.rowReports.map((row) => ({
    index: row.index,
    outcome: row.outcome,
    reasonCodes: [...row.reasonCodes],
  })),
});

const invalidReport = (code, path = "") => ({
  valid: false,
  issues: [{ code, path }],
  rows: [],
});

export const prepareFixtureImport = async (bytes, now = Date.now()) => {
  if (!(bytes instanceof Uint8Array)) {
    return {
      report: invalidReport("fixture_bytes_invalid"),
      sourceManifest: [],
      records: [],
    };
  }

  let fixture;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    fixture = JSON.parse(text);
  } catch {
    return {
      report: invalidReport("fixture_json_invalid"),
      sourceManifest: [],
      records: [],
    };
  }

  const validation = await validateFixture(fixture, now);
  const report = summarizeFixtureValidation(validation);
  if (!validation.valid) {
    return { report, sourceManifest: [], records: [] };
  }
  if (validation.rows.length !== importLimits.FIXTURE_ARTICLE_COUNT) {
    return {
      report: invalidReport("fixture_row_count_mismatch"),
      sourceManifest: [],
      records: [],
    };
  }

  const records = validation.rows.map((row) => ({
    url: row.url,
    ...(row.attributionUrl === undefined
      ? {}
      : { attributionUrl: row.attributionUrl }),
    title: row.title,
    sourceKey: row.sourceKey,
    ...(row.excerpt === undefined ? {} : { excerpt: row.excerpt }),
    ...(row.publishedAt === undefined
      ? {}
      : { publishedAt: row.publishedAt }),
    ...(row.language === undefined ? {} : { language: row.language }),
  }));
  report.batchKey = deriveFixtureBatchKey(bytes, 1);
  return {
    report,
    sourceManifest: validation.approvedSourceManifest,
    records,
  };
};

const requireProgress = (progress) => {
  const states = new Set(["pending", "running", "completed", "failed", "cancelled"]);
  const counts = progress?.counts;
  if (
    !progress ||
    !states.has(progress.state) ||
    !counts ||
    counts.totalRecords !== importLimits.FIXTURE_ARTICLE_COUNT ||
    !Number.isInteger(counts.processedRecords) ||
    counts.processedRecords < 0 ||
    counts.processedRecords > counts.totalRecords ||
    !Number.isInteger(counts.insertedRecords) ||
    !Number.isInteger(counts.updatedRecords) ||
    !Number.isInteger(counts.rejectedRecords) ||
    counts.insertedRecords < 0 ||
    counts.updatedRecords < 0 ||
    counts.rejectedRecords < 0 ||
    counts.insertedRecords + counts.updatedRecords + counts.rejectedRecords !==
      counts.processedRecords
  ) {
    throw new ImportRunnerError("invalid_persisted_progress");
  }
  if (
    progress.state === "completed" &&
    counts.processedRecords !== counts.totalRecords
  ) {
    throw new ImportRunnerError("invalid_persisted_progress");
  }
};

const stop = async (driver, batchKey, code, markFailed = true) => {
  if (markFailed && typeof driver.markFailed === "function") {
    try {
      await driver.markFailed({
        batchKey,
        errorCode: "database",
        errorSummary: "Import stopped after the bounded reconciliation attempt.",
      });
    } catch {
      // The original bounded-stop reason remains authoritative.
    }
  }
  throw new ImportRunnerError(code);
};

export const runFixtureImport = async ({ bytes, driver, now = Date.now() }) => {
  const prepared = await prepareFixtureImport(bytes, now);
  if (!prepared.report.valid || prepared.report.batchKey === undefined) {
    return {
      status: "invalid",
      batchKey: null,
      validation: prepared.report,
    };
  }

  const batchKey = prepared.report.batchKey;
  const claimArgs = {
    batchKey,
    fixtureVersion: 1,
    totalRecords: importLimits.FIXTURE_ARTICLE_COUNT,
    sourceManifest: prepared.sourceManifest,
  };

  await driver.announce?.({ batchKey, totalRecords: claimArgs.totalRecords });

  let persisted = await driver.read({ batchKey });
  if (persisted === null || persisted?.state === "pending") {
    await driver.claim(claimArgs);
    persisted = await driver.read({ batchKey });
  } else if (persisted.state === "failed" || persisted.state === "cancelled") {
    await driver.resume(claimArgs);
    persisted = await driver.read({ batchKey });
  } else {
    await driver.claim(claimArgs);
    persisted = await driver.read({ batchKey });
  }
  if (persisted === null) {
    throw new ImportRunnerError("batch_not_found");
  }
  requireProgress(persisted);

  let reconciliationUsed = false;
  while (persisted.state !== "completed") {
    if (persisted.state !== "running") {
      await stop(driver, batchKey, "batch_not_running", false);
    }

    const offset = persisted.counts.processedRecords;
    const records = prepared.records.slice(
      offset,
      offset + importLimits.MAX_BATCH_CHUNK_RECORDS,
    );
    if (records.length === 0) {
      await stop(driver, batchKey, "invalid_persisted_progress", false);
    }

    let chunk;
    try {
      chunk = await driver.chunk({
        batchKey,
        cursor: persisted.cursor,
        records,
      });
      persisted = chunk.progress;
      requireProgress(persisted);
    } catch (cause) {
      if (reconciliationUsed) {
        await stop(driver, batchKey, "reconciliation_exhausted");
      }
      reconciliationUsed = true;

      let reconciled;
      try {
        reconciled = await driver.read({ batchKey });
      } catch {
        await stop(driver, batchKey, "reconciliation_read_failed");
      }
      if (reconciled === null) {
        await stop(driver, batchKey, "batch_not_found");
      }
      requireProgress(reconciled);
      if (cause?.code === "cursor_mismatch") {
        await stop(driver, batchKey, "stale_runner", false);
      }
      if (reconciled.counts.processedRecords < offset) {
        await stop(driver, batchKey, "invalid_persisted_progress");
      }
      if (reconciled.counts.processedRecords > offset) {
        persisted = reconciled;
        continue;
      }

      try {
        chunk = await driver.chunk({
          batchKey,
          cursor: reconciled.cursor,
          records,
        });
        persisted = chunk.progress;
        requireProgress(persisted);
      } catch {
        await stop(driver, batchKey, "reconciliation_exhausted");
      }
    }
  }

  return {
    status: "completed",
    batchKey,
    validation: prepared.report,
    progress: persisted,
  };
};

const usage = () => {
  console.error(
    "Usage: import:local validate <fixture.json> | import:local run <fixture.json> --driver <module> [driver options]",
  );
};

const fail = (code, report) => {
  console.error(
    JSON.stringify({
      error: code,
      ...(report === undefined ? {} : { report }),
    }),
  );
  process.exitCode = 1;
};

const main = async () => {
  const args = process.argv.slice(2);
  const mode = args[0];
  const fixturePath = args[1];
  if ((mode !== "validate" && mode !== "run") || fixturePath === undefined) {
    usage();
    process.exit(2);
  }

  try {
    const bytes = await readFile(path.resolve(fixturePath));
    if (mode === "validate") {
      const prepared = await prepareFixtureImport(bytes);
      console.log(JSON.stringify(prepared.report));
      if (!prepared.report.valid) process.exitCode = 1;
    } else {
      const driverFlag = args.indexOf("--driver");
      const driverPath = driverFlag === -1 ? undefined : args[driverFlag + 1];
      if (driverPath === undefined) {
        usage();
        process.exit(2);
      }
      const module = await import(pathToFileURL(path.resolve(driverPath)).href);
      const factory = module.createDriver ?? module.default;
      const driver =
        typeof factory === "function"
          ? await factory({
              fixturePath: path.resolve(fixturePath),
              options: [...args.slice(2, driverFlag), ...args.slice(driverFlag + 2)],
            })
          : factory;
      const result = await runFixtureImport({ bytes, driver });
      console.log(JSON.stringify(result));
      if (result.status === "invalid") process.exitCode = 1;
    }
  } catch (error) {
    // A driver reports its own stable snake_case codes; Node's are uppercase.
    if (/^[a-z]+(?:_[a-z]+)*$/.test(error?.code ?? "")) {
      fail(error.code);
    } else {
      fail("runner_failed");
    }
  }
};

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
