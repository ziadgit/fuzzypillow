import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build as bundle } from "esbuild";
import { build as viteBuild } from "vite";
import { findSentryDsn } from "../scripts/sentry-dsn.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFile(path.join(root, file), "utf8");

// Assembled here so that no DSN-shaped text is checked in.
const dsn = ["https://", "0123456789abcdef".repeat(2), "@o1.ingest.example.com/42"].join("");
const userAgent = "SampleAgent/1.0";

const start = async (env, respond = async () => new Response("{}")) => {
  const { outputFiles } = await bundle({
    entryPoints: [path.join(root, "src/sentry.js")],
    bundle: true,
    write: false,
    format: "iife",
    define: { "import.meta.env": JSON.stringify({ MODE: "development", ...env }) },
  });
  const sent = [];
  const page = {
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Headers,
    Request,
    Response,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    crypto: globalThis.crypto,
    navigator: { userAgent, language: "en" },
    location: new URL("https://app.example.com/callback?code=one-time-code&state=sign-in-state"),
    document: {
      referrer: "https://mail.example.com/?token=referrer-token",
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
    },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    fetch: async (url, options) => {
      sent.push({ url: String(url), body: new TextDecoder().decode(new TextEncoder().encode(options.body)) });
      return respond();
    },
  };
  page.document.location = page.location;
  page.window = page;
  page.self = page;
  vm.runInNewContext(outputFiles[0].text, page);
  return { page, sent, sentry: page.__sentry, options: page.__sentry?.getClient().getOptions() };
};

const capture = async ({ page, sentry }) => {
  // The app removes the sign-in parameters from the address while it loads.
  page.history.replaceState({}, "", "/");
  sentry.captureException(new Error("sample failure"));
  return sentry.close(2000);
};

test("without a DSN nothing starts and nothing is sent", async () => {
  for (const env of [{}, { VITE_SENTRY_DSN: "" }]) {
    const { sent, sentry } = await start(env);
    assert.equal(sentry, undefined);
    assert.deepEqual(sent, []);
  }
});

test("the DSN, environment, release, and sample rate come from the build environment", async () => {
  const production = await start({
    VITE_SENTRY_DSN: dsn,
    VITE_SENTRY_ENVIRONMENT: "production",
    VITE_SENTRY_RELEASE: "abc123",
  });
  assert.equal(production.options.dsn, dsn);
  assert.equal(production.options.environment, "production");
  assert.equal(production.options.release, "abc123");
  assert.equal(production.options.tracesSampleRate, 0.1);

  const local = await start({ VITE_SENTRY_DSN: dsn, VITE_SENTRY_ENVIRONMENT: "", VITE_SENTRY_TRACES_SAMPLE_RATE: "" });
  assert.equal(local.options.environment, "development");
  assert.equal(local.options.tracesSampleRate, 1);

  const unnamed = await start({ VITE_SENTRY_DSN: dsn, MODE: "production" });
  assert.equal(unnamed.options.environment, "production");
  assert.equal(unnamed.options.tracesSampleRate, 0.1);

  const chosen = await start({ VITE_SENTRY_DSN: dsn, VITE_SENTRY_TRACES_SAMPLE_RATE: "0.5" });
  assert.equal(chosen.options.tracesSampleRate, 0.5);
});

test("a reported error carries no personal information, sign-in code, or replay", async () => {
  const run = await start({ VITE_SENTRY_DSN: dsn, VITE_SENTRY_ENVIRONMENT: "production", VITE_SENTRY_RELEASE: "abc123" });
  assert.equal(run.options.sendDefaultPii, false);
  const names = run.options.integrations.map(({ name }) => name);
  assert.ok(names.includes("GlobalHandlers"));
  assert.ok(!names.some((name) => /replay|feedback/i.test(name)));

  await capture(run);
  const events = run.sent.filter(({ body }) => body.includes("sample failure"));
  assert.equal(events.length, 1);
  const event = JSON.parse(events[0].body.split("\n")[2]);
  assert.equal(event.environment, "production");
  assert.equal(event.release, "abc123");
  assert.equal(event.request.url, "https://app.example.com/callback");
  assert.ok(event.breadcrumbs.some(({ category }) => category === "navigation"));
  assert.equal(event.sdk.settings.infer_ip, "never");
  assert.equal(event.user, undefined);

  const everything = run.sent.map(({ url, body }) => `${url}\n${body}`).join("\n");
  for (const secret of [userAgent, "one-time-code", "sign-in-state", "referrer-token", '"auto"', "{{auto}}"]) {
    assert.ok(!everything.includes(secret), secret);
  }
});

test("a Sentry outage never reaches the app", async () => {
  const outages = [
    async () => {
      throw new TypeError("Failed to fetch");
    },
    async () => new Response("", { status: 500 }),
    async () => new Response("", { status: 429, headers: { "Retry-After": "60" } }),
  ];
  for (const respond of outages) {
    const run = await start({ VITE_SENTRY_DSN: dsn }, respond);
    await assert.doesNotReject(capture(run));
    // A failed report is dropped, not sent again.
    assert.equal(run.sent.filter(({ body }) => body.includes("sample failure")).length, 1);
  }
});

test("the page loads Sentry before the application", async () => {
  const scripts = [...(await read("index.html")).matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g)].map(([, src]) => src);
  assert.deepEqual(scripts, ["/src/sentry.js", "/lib/es6/src/Rescript/App.res.mjs"]);
  assert.ok(JSON.parse(await read("package.json")).dependencies["@sentry/browser"]);
});

test("a DSN is recognized in checked-in text", async () => {
  assert.equal(findSentryDsn(`const dsn = "${dsn.replace("example.com", "sentry.io")}";`), true);
  assert.equal(findSentryDsn(`SENTRY_DSN=${dsn.replace("o1.ingest.example.com", "o1.ingest.us.sentry.io")}`), true);
  for (const text of ["SENTRY_DSN=", "https://docs.sentry.io/platforms/42", "https://key@sentry.io/42"]) {
    assert.equal(findSentryDsn(text), false, text);
  }
  for (const file of ["src/sentry.js", "index.html", ".env.example", "vite.config.mjs"]) {
    assert.equal(findSentryDsn(await read(file)), false, file);
  }
});

test("the production build takes its values from the environment and emits source maps", async () => {
  const names = ["VITE_SENTRY_DSN", "VITE_SENTRY_ENVIRONMENT", "VITE_SENTRY_RELEASE", "VERCEL_GIT_COMMIT_SHA"];
  const before = new Map(names.map((name) => [name, process.env[name]]));
  // An empty folder keeps the builder's own `.env.local` out of this build.
  const envDir = await mkdtemp(path.join(os.tmpdir(), "sentry-env-"));
  const commit = "c0ffee".repeat(6) + "abcd";
  const run = async (values) => {
    for (const name of names) delete process.env[name];
    Object.assign(process.env, values);
    const configFile = path.join(root, "vite.config.mjs");
    const { output } = await viteBuild({ root, configFile, envDir, logLevel: "silent", build: { write: false } });
    return output;
  };
  const codeOf = (output) => output.filter(({ type }) => type === "chunk").map(({ code }) => code).join("\n");
  try {
    const output = await run({ VITE_SENTRY_DSN: dsn, VERCEL_GIT_COMMIT_SHA: commit });
    assert.ok(codeOf(output).includes(dsn));
    assert.ok(codeOf(output).includes(commit));
    const files = output.map(({ fileName }) => fileName);
    for (const { fileName } of output.filter(({ type }) => type === "chunk")) {
      assert.ok(files.includes(`${fileName}.map`), fileName);
    }
    const maps = output.filter(({ fileName }) => fileName.endsWith(".map")).map(({ source }) => JSON.parse(source));
    assert.ok(maps.some(({ sources }) => sources.some((file) => file.endsWith("src/sentry.js"))));

    assert.ok(!codeOf(await run({})).includes("ingest.example.com"));
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(envDir, { recursive: true, force: true });
  }
});
