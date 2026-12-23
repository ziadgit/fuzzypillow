import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import {
  canonicalizeUrl,
  deriveArticlePublicId,
  fixtureReasonCodes,
  importLimits,
  validateFixture,
} from "../.artifacts/convex/catalog.mjs";
import { canonicalizeUrl as canonicalizeReScript } from "../lib/es6/src/Rescript/CatalogDomain.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in fixture validation");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(blockedNetworkCalls, 0);
});

const approvedSource = {
  sourceKey: "synthetic-source",
  sourceName: "Synthetic Source",
  siteUrl: "https://example.com/",
  attributionNote: "Synthetic attribution evidence for local tests only.",
  termsNote: "Synthetic reuse-terms evidence for local tests only.",
  approved: true,
  approvedBy: "synthetic-test-fixture",
  approvedAt: 1_730_000_000_000,
};

const makeFixture = () => ({
  fixtureVersion: 1,
  sources: [{ ...approvedSource }],
  articles: Array.from(
    { length: importLimits.FIXTURE_ARTICLE_COUNT },
    (_, index) => ({
      url: `https://example.com/posts/${index}`,
      title: `Synthetic article ${index}`,
      sourceKey: approvedSource.sourceKey,
      excerpt: "A bounded synthetic excerpt.",
      publishedAt: approvedSource.approvedAt,
      language: "en",
    }),
  ),
});

const invalidFixtureCases = [
  ["under 50 articles", "article_count_invalid", (fixture) => fixture.articles.pop()],
  ["over 50 articles", "article_count_invalid", (fixture) =>
    fixture.articles.push({
      ...fixture.articles[0],
      url: "https://example.com/posts/extra",
    })],
  ["unknown source", "unknown_source_key", (fixture) => {
    fixture.articles[0].sourceKey = "missing-source";
  }],
  ["unapproved source", "source_not_approved", (fixture) => {
    fixture.sources[0].approved = false;
  }],
  ["duplicate canonical URL", "duplicate_in_fixture", (fixture) => {
    fixture.articles[1].url = fixture.articles[0].url;
  }],
  ["invalid URL", "invalid_url", (fixture) => {
    fixture.articles[0].url = "not a URL";
  }],
  ["unsupported URL scheme", "unsupported_scheme", (fixture) => {
    fixture.articles[0].url = "ftp://example.com/article";
  }],
  ["credentials in URL", "credentials_in_url", (fixture) => {
    fixture.articles[0].url = "https://reader:secret@example.com/article";
  }],
  ["oversized URL", "url_too_long", (fixture) => {
    fixture.articles[0].url = `https://example.com/${"x".repeat(importLimits.MAX_URL_CHARS)}`;
  }],
  ["missing title", "title_missing", (fixture) => {
    fixture.articles[0].title = " ";
  }],
  ["oversized title", "title_too_long", (fixture) => {
    fixture.articles[0].title = "x".repeat(importLimits.MAX_TITLE_CHARS + 1);
  }],
  ["multiline title", "title_multiline", (fixture) => {
    fixture.articles[0].title = "one\ntwo";
  }],
  ["oversized excerpt", "excerpt_too_long", (fixture) => {
    fixture.articles[0].excerpt = "x".repeat(importLimits.MAX_EXCERPT_CHARS + 1);
  }],
  ["invalid published date", "published_at_invalid", (fixture) => {
    fixture.articles[0].publishedAt = Number.NaN;
  }],
  ["invalid language", "language_invalid", (fixture) => {
    fixture.articles[0].language = "not a language!";
  }],
  ["overlong language", "language_invalid", (fixture) => {
    fixture.articles[0].language = `en-${"x".repeat(importLimits.MAX_LANGUAGE_CHARS)}`;
  }],
  ["future published date", "published_at_invalid", (fixture) => {
    fixture.articles[0].publishedAt = approvedSource.approvedAt + importLimits.MAX_PUBLISHED_AT_FUTURE_MS + 1;
  }],
  ["non-string excerpt", "metadata_invalid", (fixture) => {
    fixture.articles[0].excerpt = 42;
  }],
  ["invalid attribution URL", "invalid_url", (fixture) => {
    fixture.articles[0].attributionUrl = "not a URL";
  }],
  ["oversized attribution URL", "url_too_long", (fixture) => {
    fixture.articles[0].attributionUrl = `https://example.com/${"x".repeat(importLimits.MAX_URL_CHARS)}`;
  }],
  ["missing source name", "source_name_missing", (fixture) => {
    fixture.sources[0].sourceName = " ";
  }],
  ["oversized source name", "source_name_too_long", (fixture) => {
    fixture.sources[0].sourceName = "x".repeat(importLimits.MAX_SOURCE_NAME_CHARS + 1);
  }],
  ["invalid source site URL", "invalid_url", (fixture) => {
    fixture.sources[0].siteUrl = "not a URL";
  }],
  ["oversized source site URL", "url_too_long", (fixture) => {
    fixture.sources[0].siteUrl = `https://example.com/${"x".repeat(importLimits.MAX_URL_CHARS)}`;
  }],
  ["missing attribution evidence", "attribution_note_missing", (fixture) => {
    fixture.sources[0].attributionNote = "";
  }],
  ["missing terms evidence", "terms_note_missing", (fixture) => {
    fixture.sources[0].termsNote = "";
  }],
  ["oversized attribution evidence", "attribution_note_too_long", (fixture) => {
    fixture.sources[0].attributionNote = "x".repeat(importLimits.MAX_NOTE_CHARS + 1);
  }],
  ["oversized terms evidence", "terms_note_too_long", (fixture) => {
    fixture.sources[0].termsNote = "x".repeat(importLimits.MAX_NOTE_CHARS + 1);
  }],
  ["invalid approval date", "approved_at_invalid", (fixture) => {
    fixture.sources[0].approvedAt = Number.NaN;
  }],
  ["empty source manifest", "source_manifest_invalid", (fixture) => {
    fixture.sources = [];
  }],
  ["missing source manifest", "source_manifest_invalid", (fixture) => {
    delete fixture.sources;
  }],
  ["disallowed source field", "metadata_invalid", (fixture) => {
    fixture.sources[0].extra = "not allowed";
  }],
  ["disallowed article field", "metadata_invalid", (fixture) => {
    fixture.articles[0].body = "not allowed";
  }],
  ["missing approver", "approved_by_missing", (fixture) => {
    fixture.sources[0].approvedBy = "";
  }],
  ["oversized approver", "approved_by_too_long", (fixture) => {
    fixture.sources[0].approvedBy = "x".repeat(importLimits.MAX_NOTE_CHARS + 1);
  }],
  ["oversized source manifest", "source_manifest_invalid", (fixture) => {
    fixture.sources = Array.from(
      { length: importLimits.MAX_SOURCE_MANIFEST_ENTRIES + 1 },
      (_, index) => ({
        ...approvedSource,
        sourceKey: `synthetic-${index}`,
      }),
    );
  }],
  ["invalid source key", "source_key_invalid", (fixture) => {
    fixture.sources[0].sourceKey = "Not A Slug";
  }],
  ["oversized source key", "source_key_invalid", (fixture) => {
    fixture.sources[0].sourceKey = "s".repeat(importLimits.MAX_SOURCE_KEY_CHARS + 1);
  }],
  ["duplicate source key", "duplicate_source_key", (fixture) => {
    fixture.sources.push({ ...fixture.sources[0] });
  }],
  ["invalid fixture version", "fixture_version_invalid", (fixture) => {
    fixture.fixtureVersion = 2;
  }],
];

test("canonicalizes the pinned URL table identically in ReScript and the Convex bundle", async () => {
  const cases = [
    [" HTTPS://EXAMPLE.COM:443/a/../b#fragment ", "https://example.com/b"],
    ["http://example.com:80/a", "http://example.com/a"],
    ["https://example.com", "https://example.com/"],
    ["https://example.com/a/b/../c", "https://example.com/a/c"],
    ["https://example.com/a?x=1&y=2", "https://example.com/a?x=1&y=2"],
    ["https://example.com/a%2Fb?x=%2F", "https://example.com/a%2Fb?x=%2F"],
    ["https://example.com/a?email=reader@example.com", "https://example.com/a?email=reader@example.com"],
    ["https://example.com/a#fragment?not-a-query", "https://example.com/a"],
    ["https://example.com\\@evil.com/path", "https://example.com/@evil.com/path"],
    ["https://example.com/a?", "https://example.com/a?"],
    ["https://example.com/a/", "https://example.com/a/"],
    ["https://bücher.example/", "https://xn--bcher-kva.example/"],
  ];
  for (const [input, expected] of cases) {
    const boundary = canonicalizeUrl(input);
    const rescript = canonicalizeReScript(input, importLimits.MAX_URL_CHARS);
    assert.deepEqual(boundary, {
      ok: true,
      canonicalUrl: expected,
      domain: new URL(expected).hostname,
    });
    assert.equal(rescript.ok, true);
    assert.equal(rescript.canonicalUrl, expected);
    assert.equal(rescript.domain, new URL(expected).hostname);
    assert.equal(canonicalizeUrl(expected).canonicalUrl, expected);
  }

  const failures = [
    ["", "invalid_url"],
    ["ftp://example.com/article", "unsupported_scheme"],
    ["https://reader:secret@example.com/article", "credentials_in_url"],
    ["https://@example.com/article", "credentials_in_url"],
    [`https://example.com/${"x".repeat(importLimits.MAX_URL_CHARS)}`, "url_too_long"],
  ];
  for (const [input, code] of failures) {
    const boundary = canonicalizeUrl(input);
    const rescript = canonicalizeReScript(input, importLimits.MAX_URL_CHARS);
    assert.deepEqual(boundary, { ok: false, code });
    assert.equal(rescript.ok, false);
    assert.equal(rescript.errorCode, code);
  }

  const generated = await readFile(
    new URL("../lib/es6/src/Rescript/CatalogDomain.res.mjs", import.meta.url),
    "utf8",
  );
  const boundarySource = await readFile(
    new URL("../convex/catalog.ts", import.meta.url),
    "utf8",
  );
  assert.match(generated, /Generated by ReScript/);
  assert.doesNotMatch(
    generated,
    /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|from ["']node:https?["']/,
  );
  assert.match(
    boundarySource,
    /from "\.\.\/lib\/es6\/src\/Rescript\/CatalogDomain\.res\.mjs"/,
  );
  assert.doesNotMatch(
    boundarySource,
    /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|from ["']node:https?["']/,
  );
});

test("validates a complete synthetic fixture and derives one public id per row", async () => {
  const fixture = makeFixture();
  const report = await validateFixture(fixture, approvedSource.approvedAt);
  assert.equal(report.valid, true);
  assert.deepEqual(report.issues, []);
  assert.equal(report.approvedSourceManifest.length, 1);
  assert.equal(report.rows.length, importLimits.FIXTURE_ARTICLE_COUNT);
  assert.equal(report.rowReports.length, importLimits.FIXTURE_ARTICLE_COUNT);
  assert.equal(report.rowReports.every((row) => row.outcome === "accepted"), true);
  assert.equal(report.rows[0].sourceName, approvedSource.sourceName);
  assert.equal(report.rows[0].sourceUrl, report.rows[0].url);
  assert.match(report.rows[0].articlePublicId, /^[0-9a-f]{16}$/);
  assert.equal(
    new Set(report.rows.map((row) => row.articlePublicId)).size,
    importLimits.FIXTURE_ARTICLE_COUNT,
  );
  assert.equal(report.rows[0].articlePublicId.includes("example.com"), false);

  const repeated = await validateFixture(fixture, approvedSource.approvedAt);
  assert.deepEqual(
    repeated.rows.map((row) => row.articlePublicId),
    report.rows.map((row) => row.articlePublicId),
  );
  assert.equal(await deriveArticlePublicId(report.rows[0].canonicalUrl), report.rows[0].articlePublicId);
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

test("accepts exact upper-bound fixture values read from importLimits", async () => {
  const fixture = makeFixture();
  const exactUrl = `https://example.com/${"x".repeat(
    importLimits.MAX_URL_CHARS - "https://example.com/".length,
  )}`;
  const sourceKey = "s".repeat(importLimits.MAX_SOURCE_KEY_CHARS);
  const boundarySource = {
    ...fixture.sources[0],
    sourceKey,
    sourceName: "S".repeat(importLimits.MAX_SOURCE_NAME_CHARS),
    siteUrl: exactUrl,
    attributionNote: "A".repeat(importLimits.MAX_NOTE_CHARS),
    termsNote: "T".repeat(importLimits.MAX_NOTE_CHARS),
    approvedBy: "B".repeat(importLimits.MAX_NOTE_CHARS),
  };
  fixture.sources = Array.from(
    { length: importLimits.MAX_SOURCE_MANIFEST_ENTRIES },
    (_, index) => ({
      ...boundarySource,
      sourceKey: index === 0 ? sourceKey : `synthetic-${index}`,
    }),
  );
  fixture.articles = fixture.articles.map((article) => ({
    ...article,
    sourceKey,
  }));
  fixture.articles[0] = {
    ...fixture.articles[0],
    url: exactUrl,
    attributionUrl: exactUrl,
    title: "T".repeat(importLimits.MAX_TITLE_CHARS),
    excerpt: "E".repeat(importLimits.MAX_EXCERPT_CHARS),
    publishedAt:
      approvedSource.approvedAt + importLimits.MAX_PUBLISHED_AT_FUTURE_MS,
    language: "en-abcdefgh-abcdefgh-abcdefgh-abcde",
  };

  const report = await validateFixture(fixture, approvedSource.approvedAt);
  assert.equal(report.valid, true);
  assert.equal(report.rows.length, importLimits.FIXTURE_ARTICLE_COUNT);
  assert.equal(
    report.approvedSourceManifest.length,
    importLimits.MAX_SOURCE_MANIFEST_ENTRIES,
  );
  assert.equal(report.rows[0].url.length, importLimits.MAX_URL_CHARS);
  assert.equal(report.rows[0].title.length, importLimits.MAX_TITLE_CHARS);
  assert.equal(report.rows[0].excerpt.length, importLimits.MAX_EXCERPT_CHARS);
  assert.equal(report.rows[0].language.length, importLimits.MAX_LANGUAGE_CHARS);
  assert.equal(
    report.approvedSourceManifest[0].sourceKey.length,
    importLimits.MAX_SOURCE_KEY_CHARS,
  );
  assert.equal(
    report.approvedSourceManifest[0].sourceName.length,
    importLimits.MAX_SOURCE_NAME_CHARS,
  );
});

test("rejects disallowed fields and reports every offending row and path", async () => {
  const articleFixture = makeFixture();
  articleFixture.articles[0].body = "not allowed";
  const articleReport = await validateFixture(
    articleFixture,
    approvedSource.approvedAt,
  );
  assert.equal(articleReport.valid, false);
  assert.equal(articleReport.rows.length, importLimits.FIXTURE_ARTICLE_COUNT - 1);
  assert.equal(articleReport.rowReports[0].outcome, "rejected");
  assert.equal(articleReport.rowReports[0].reasonCodes.includes("metadata_invalid"), true);

  const sourceFixture = makeFixture();
  sourceFixture.sources[0].extra = "not allowed";
  const sourceReport = await validateFixture(
    sourceFixture,
    approvedSource.approvedAt,
  );
  assert.equal(sourceReport.valid, false);
  assert.deepEqual(sourceReport.approvedSourceManifest, []);

  const multipleFixture = makeFixture();
  multipleFixture.articles[0].title = "";
  multipleFixture.articles[1].excerpt = "x".repeat(
    importLimits.MAX_EXCERPT_CHARS + 1,
  );
  const multipleReport = await validateFixture(
    multipleFixture,
    approvedSource.approvedAt,
  );
  assert.equal(multipleReport.rowReports[0].outcome, "rejected");
  assert.equal(multipleReport.rowReports[1].outcome, "rejected");
  assert.equal(
    multipleReport.issues.some(
      (entry) => entry.path === "articles[0].title" && entry.code === "title_missing",
    ),
    true,
  );
  assert.equal(
    multipleReport.issues.some(
      (entry) =>
        entry.path === "articles[1].excerpt" && entry.code === "excerpt_too_long",
    ),
    true,
  );
});

test("rejects a derived public-id collision without retaining the colliding row", async () => {
  const originalDigest = globalThis.crypto.subtle.digest;
  globalThis.crypto.subtle.digest = async () =>
    Uint8Array.from(Buffer.from("00".repeat(32), "hex")).buffer;
  try {
    const report = await validateFixture(makeFixture(), approvedSource.approvedAt);
    assert.equal(report.valid, false);
    assert.equal(
      report.issues.some((entry) => entry.code === "public_id_collision"),
      true,
    );
    assert.equal(report.rows.length, 1);
    assert.equal(
      report.rowReports.filter((row) => row.outcome === "rejected").length,
      importLimits.FIXTURE_ARTICLE_COUNT - 1,
    );
  } finally {
    globalThis.crypto.subtle.digest = originalDigest;
  }
});

test("reports stable fixture reason codes for every invalid row class", async () => {
  for (const [label, code, mutate] of invalidFixtureCases) {
    const fixture = makeFixture();
    mutate(fixture);
    const report = await validateFixture(fixture, approvedSource.approvedAt);
    assert.equal(report.valid, false, label);
    assert.equal(
      report.issues.some((entry) => entry.code === code),
      true,
      `${label}: expected ${code}, got ${report.issues.map((entry) => entry.code).join(",")}`,
    );
    if (label === "invalid URL") {
      assert.equal(report.rowReports[0].outcome, "rejected");
      assert.equal(report.rowReports[0].reasonCodes.includes("invalid_url"), true);
    }
  }
  for (const code of [
    "article_count_invalid",
    "source_manifest_invalid",
    "unknown_source_key",
    "source_not_approved",
    "duplicate_in_fixture",
    "invalid_url",
    "unsupported_scheme",
    "credentials_in_url",
    "url_too_long",
    "title_missing",
    "title_too_long",
    "title_multiline",
    "excerpt_too_long",
    "published_at_invalid",
    "language_invalid",
    "public_id_collision",
  ]) {
    assert.equal(fixtureReasonCodes[code], code);
  }
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});
