import { canonicalizeUrl as canonicalizeRescript } from "../lib/es6/src/Rescript/CatalogDomain.res.mjs";

export const importLimits = Object.freeze({
  FIXTURE_ARTICLE_COUNT: 50,
  MAX_TOTAL_RECORDS: 1_000,
  MAX_URL_CHARS: 2_048,
  MAX_TITLE_CHARS: 300,
  MAX_EXCERPT_CHARS: 500,
  MAX_SOURCE_NAME_CHARS: 100,
  MAX_NOTE_CHARS: 500,
  MAX_LANGUAGE_CHARS: 35,
  MAX_BATCH_CHUNK_RECORDS: 10,
  MAX_WITHDRAW_SCAN: 500,
  MAX_SOURCE_KEY_CHARS: 64,
  MAX_SOURCE_MANIFEST_ENTRIES: 50,
  MAX_PUBLISHED_AT_FUTURE_MS: 24 * 60 * 60 * 1_000,
});

export const fixtureReasonCodes = {
  fixture_version_invalid: "fixture_version_invalid",
  article_count_invalid: "article_count_invalid",
  source_manifest_invalid: "source_manifest_invalid",
  source_key_invalid: "source_key_invalid",
  duplicate_source_key: "duplicate_source_key",
  source_name_missing: "source_name_missing",
  source_name_too_long: "source_name_too_long",
  attribution_note_missing: "attribution_note_missing",
  attribution_note_too_long: "attribution_note_too_long",
  terms_note_missing: "terms_note_missing",
  terms_note_too_long: "terms_note_too_long",
  approved_by_missing: "approved_by_missing",
  approved_by_too_long: "approved_by_too_long",
  approved_at_invalid: "approved_at_invalid",
  source_not_approved: "source_not_approved",
  unknown_source_key: "unknown_source_key",
  invalid_url: "invalid_url",
  unsupported_scheme: "unsupported_scheme",
  credentials_in_url: "credentials_in_url",
  url_too_long: "url_too_long",
  title_missing: "title_missing",
  title_too_long: "title_too_long",
  title_multiline: "title_multiline",
  excerpt_too_long: "excerpt_too_long",
  published_at_invalid: "published_at_invalid",
  language_invalid: "language_invalid",
  metadata_invalid: "metadata_invalid",
  duplicate_in_fixture: "duplicate_in_fixture",
  public_id_collision: "public_id_collision",
} as const;

export type FixtureReasonCode =
  (typeof fixtureReasonCodes)[keyof typeof fixtureReasonCodes];

export type FixtureIssue = {
  code: FixtureReasonCode;
  path: string;
  message: string;
};

export type CanonicalUrlResult =
  | { ok: true; canonicalUrl: string; domain: string }
  | { ok: false; code: FixtureReasonCode };

export const canonicalizeUrl = (input: string): CanonicalUrlResult => {
  if (typeof input !== "string") {
    return { ok: false, code: fixtureReasonCodes.invalid_url };
  }
  const result = canonicalizeRescript(input, importLimits.MAX_URL_CHARS);
  if (!result.ok) {
    return { ok: false, code: result.errorCode as FixtureReasonCode };
  }
  return {
    ok: true,
    canonicalUrl: result.canonicalUrl,
    domain: result.domain,
  };
};

export const deriveArticlePublicId = async (
  canonicalUrl: string,
): Promise<string> => {
  const bytes = new TextEncoder().encode(canonicalUrl);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  )
    .join("")
    .slice(0, 16);
};

export type ApprovedSourceManifestEntry = {
  sourceKey: string;
  sourceName: string;
  siteUrl: string;
  attributionNote: string;
  termsNote: string;
  approved: true;
  approvedBy: string;
  approvedAt: number;
};

export type ValidatedFixtureRow = {
  index: number;
  url: string;
  attributionUrl?: string;
  sourceUrl: string;
  canonicalUrl: string;
  articlePublicId: string;
  domain: string;
  title: string;
  sourceKey: string;
  sourceName: string;
  excerpt?: string;
  publishedAt?: number;
  language?: string;
};

export type FixtureRowReport = {
  index: number;
  outcome: "accepted" | "rejected";
  reasonCodes: FixtureReasonCode[];
  canonicalUrl?: string;
  articlePublicId?: string;
};

export type FixtureValidationReport = {
  valid: boolean;
  issues: FixtureIssue[];
  approvedSourceManifest: ApprovedSourceManifestEntry[];
  rows: ValidatedFixtureRow[];
  rowReports: FixtureRowReport[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const issue = (
  code: FixtureReasonCode,
  path: string,
  message: string,
): FixtureIssue => ({ code, path, message });

const rejectUnknownFields = (
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: FixtureIssue[],
): void => {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      issues.push(
        issue(
          fixtureReasonCodes.metadata_invalid,
          path ? `${path}.${key}` : key,
          `${key} is not accepted by fixture format v1`,
        ),
      );
    }
  }
};

const trimmedText = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;

const validateSource = (
  value: unknown,
  index: number,
  issues: FixtureIssue[],
): { key?: string; approved: boolean } => {
  const path = `sources[${index}]`;
  if (!isRecord(value)) {
    issues.push(
      issue(
        fixtureReasonCodes.source_manifest_invalid,
        path,
        "source manifest entry must be an object",
      ),
    );
    return { approved: false };
  }
  const issueStart = issues.length;
  rejectUnknownFields(
    value,
    [
      "sourceKey",
      "sourceName",
      "siteUrl",
      "attributionNote",
      "termsNote",
      "approved",
      "approvedBy",
      "approvedAt",
    ],
    path,
    issues,
  );

  let key: string | undefined;
  if (
    typeof value.sourceKey !== "string" ||
    value.sourceKey.length === 0 ||
    value.sourceKey.length > importLimits.MAX_SOURCE_KEY_CHARS ||
    !/^[a-z0-9-]+$/.test(value.sourceKey)
  ) {
    issues.push(
      issue(
        fixtureReasonCodes.source_key_invalid,
        `${path}.sourceKey`,
        "sourceKey must be a bounded lowercase slug",
      ),
    );
  } else {
    key = value.sourceKey;
  }

  const sourceName = trimmedText(value.sourceName);
  if (sourceName === null) {
    issues.push(
      issue(
        fixtureReasonCodes.source_name_missing,
        `${path}.sourceName`,
        "sourceName must not be empty",
      ),
    );
  } else if (sourceName.length > importLimits.MAX_SOURCE_NAME_CHARS) {
    issues.push(
      issue(
        fixtureReasonCodes.source_name_too_long,
        `${path}.sourceName`,
        "sourceName exceeds the bounded length",
      ),
    );
  }

  const siteUrlResult = canonicalizeUrl(value.siteUrl as string);
  if (!siteUrlResult.ok) {
    issues.push(
      issue(
        siteUrlResult.code,
        `${path}.siteUrl`,
        "siteUrl must be a valid HTTP(S) URL",
      ),
    );
  }

  for (const [field, missingCode, longCode] of [
    ["attributionNote", "attribution_note_missing", "attribution_note_too_long"],
    ["termsNote", "terms_note_missing", "terms_note_too_long"],
  ] as const) {
    const note = trimmedText(value[field]);
    if (note === null) {
      issues.push(
        issue(missingCode, `${path}.${field}`, `${field} must not be empty`),
      );
    } else if (note.length > importLimits.MAX_NOTE_CHARS) {
      issues.push(
        issue(longCode, `${path}.${field}`, `${field} exceeds the bounded length`),
      );
    }
  }

  const approved = value.approved === true;
  if (!approved) {
    issues.push(
      issue(
        fixtureReasonCodes.source_not_approved,
        `${path}.approved`,
        "every fixture source must be approved",
      ),
    );
  }
  const approvedBy = trimmedText(value.approvedBy);
  if (approvedBy === null) {
    issues.push(
      issue(
        fixtureReasonCodes.approved_by_missing,
        `${path}.approvedBy`,
        "approvedBy must not be empty for an approved source",
      ),
    );
  } else if (approvedBy.length > importLimits.MAX_NOTE_CHARS) {
    issues.push(
      issue(
        fixtureReasonCodes.approved_by_too_long,
        `${path}.approvedBy`,
        "approvedBy exceeds the bounded length",
      ),
    );
  }
  if (
    typeof value.approvedAt !== "number" ||
    !Number.isSafeInteger(value.approvedAt) ||
    value.approvedAt <= 0
  ) {
    issues.push(
      issue(
        fixtureReasonCodes.approved_at_invalid,
        `${path}.approvedAt`,
        "approvedAt must be a positive epoch-millisecond integer",
      ),
    );
  }

  return { key, approved: issues.length === issueStart };
};

const validateArticle = (
  value: unknown,
  index: number,
  sourceNames: Map<string, string>,
  knownSources: Set<string>,
  seenUrls: Map<string, number>,
  issues: FixtureIssue[],
  now: number,
): Omit<ValidatedFixtureRow, "articlePublicId"> | null => {
  const path = `articles[${index}]`;
  if (!isRecord(value)) {
    issues.push(
      issue(
        fixtureReasonCodes.metadata_invalid,
        path,
        "fixture article must be an object",
      ),
    );
    return null;
  }
  const before = issues.length;
  rejectUnknownFields(
    value,
    [
      "url",
      "attributionUrl",
      "title",
      "sourceKey",
      "excerpt",
      "publishedAt",
      "language",
    ],
    path,
    issues,
  );

  const originalUrl = typeof value.url === "string" ? value.url.trim() : "";
  const urlResult = canonicalizeUrl(originalUrl);
  if (!urlResult.ok) {
    issues.push(
      issue(urlResult.code, `${path}.url`, "article URL is not canonicalizable"),
    );
  } else if (seenUrls.has(urlResult.canonicalUrl)) {
    issues.push(
      issue(
        fixtureReasonCodes.duplicate_in_fixture,
        `${path}.url`,
        "article URL duplicates an earlier fixture row",
      ),
    );
  } else {
    seenUrls.set(urlResult.canonicalUrl, index);
  }

  let attributionUrl: string | undefined;
  if (value.attributionUrl !== undefined) {
    if (typeof value.attributionUrl !== "string") {
      issues.push(
        issue(
          fixtureReasonCodes.metadata_invalid,
          `${path}.attributionUrl`,
          "attributionUrl must be a string",
        ),
      );
    } else {
      attributionUrl = value.attributionUrl.trim();
      const attributionResult = canonicalizeUrl(attributionUrl);
      if (!attributionResult.ok) {
        issues.push(
          issue(
            attributionResult.code,
            `${path}.attributionUrl`,
            "attributionUrl is not canonicalizable",
          ),
        );
      }
    }
  }

  const title = trimmedText(value.title);
  if (title === null) {
    issues.push(
      issue(
        fixtureReasonCodes.title_missing,
        `${path}.title`,
        "title must not be empty",
      ),
    );
  } else if (title.length > importLimits.MAX_TITLE_CHARS) {
    issues.push(
      issue(
        fixtureReasonCodes.title_too_long,
        `${path}.title`,
        "title exceeds the bounded length",
      ),
    );
  }
  if (typeof value.title === "string" && /[\r\n\u2028\u2029]/.test(value.title)) {
    issues.push(
      issue(
        fixtureReasonCodes.title_multiline,
        `${path}.title`,
        "title must be single-line",
      ),
    );
  }

  const sourceKey = typeof value.sourceKey === "string" ? value.sourceKey : "";
  if (!knownSources.has(sourceKey)) {
    issues.push(
      issue(
        fixtureReasonCodes.unknown_source_key,
        `${path}.sourceKey`,
        "sourceKey must reference a fixture source",
      ),
    );
  } else if (!sourceNames.has(sourceKey)) {
    issues.push(
      issue(
        fixtureReasonCodes.source_not_approved,
        `${path}.sourceKey`,
        "sourceKey must reference a fully approved source",
      ),
    );
  }

  let excerpt: string | undefined;
  if (value.excerpt !== undefined) {
    if (typeof value.excerpt !== "string") {
      issues.push(
        issue(
          fixtureReasonCodes.metadata_invalid,
          `${path}.excerpt`,
          "excerpt must be a string",
        ),
      );
    } else {
      excerpt = value.excerpt.trim();
      if (excerpt.length > importLimits.MAX_EXCERPT_CHARS) {
        issues.push(
          issue(
            fixtureReasonCodes.excerpt_too_long,
            `${path}.excerpt`,
            "excerpt exceeds the bounded length",
          ),
        );
      }
    }
  }

  let publishedAt: number | undefined;
  if (value.publishedAt !== undefined) {
    if (
      typeof value.publishedAt !== "number" ||
      !Number.isSafeInteger(value.publishedAt) ||
      value.publishedAt <= 0 ||
      value.publishedAt > now + importLimits.MAX_PUBLISHED_AT_FUTURE_MS
    ) {
      issues.push(
        issue(
          fixtureReasonCodes.published_at_invalid,
          `${path}.publishedAt`,
          "publishedAt is outside the accepted epoch-millisecond range",
        ),
      );
    } else {
      publishedAt = value.publishedAt;
    }
  }

  let language: string | undefined;
  if (value.language !== undefined) {
    if (
      typeof value.language !== "string" ||
      value.language.length > importLimits.MAX_LANGUAGE_CHARS ||
      !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(value.language)
    ) {
      issues.push(
        issue(
          fixtureReasonCodes.language_invalid,
          `${path}.language`,
          "language must be a bounded language tag",
        ),
      );
    } else {
      language = value.language;
    }
  }

  if (issues.length !== before || !urlResult.ok || title === null) {
    return null;
  }
  return {
    index,
    url: originalUrl,
    ...(attributionUrl === undefined ? {} : { attributionUrl }),
    sourceUrl: attributionUrl ?? originalUrl,
    canonicalUrl: urlResult.canonicalUrl,
    domain: urlResult.domain,
    title,
    sourceKey,
    sourceName: sourceNames.get(sourceKey) ?? "",
    ...(excerpt === undefined ? {} : { excerpt }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
    ...(language === undefined ? {} : { language }),
  };
};

export const validateFixtureArticle = (
  value: unknown,
  index: number,
  approvedSourceManifest: ApprovedSourceManifestEntry[],
  now = Date.now(),
): {
  issues: FixtureIssue[];
  row?: Omit<ValidatedFixtureRow, "articlePublicId">;
} => {
  const sourceNames = new Map(
    approvedSourceManifest.map((entry) => [entry.sourceKey, entry.sourceName]),
  );
  const knownSources = new Set(sourceNames.keys());
  const issues: FixtureIssue[] = [];
  const row = validateArticle(
    value,
    index,
    sourceNames,
    knownSources,
    new Map(),
    issues,
    now,
  );
  return { issues, ...(row === null ? {} : { row }) };
};

export const validateFixture = async (
  value: unknown,
  now = Date.now(),
): Promise<FixtureValidationReport> => {
  const issues: FixtureIssue[] = [];
  if (!isRecord(value)) {
    return {
      valid: false,
      issues: [
        issue(
          fixtureReasonCodes.metadata_invalid,
          "",
          "fixture must be an object",
        ),
      ],
      approvedSourceManifest: [],
      rows: [],
      rowReports: [],
    };
  }
  rejectUnknownFields(value, ["fixtureVersion", "sources", "articles"], "", issues);
  if (value.fixtureVersion !== 1) {
    issues.push(
      issue(
        fixtureReasonCodes.fixture_version_invalid,
        "fixtureVersion",
        "fixtureVersion must be exactly 1",
      ),
    );
  }

  const sourceValues = Array.isArray(value.sources) ? value.sources : [];
  if (!Array.isArray(value.sources) || sourceValues.length === 0) {
    issues.push(
      issue(
        fixtureReasonCodes.source_manifest_invalid,
        "sources",
        "sources must be a non-empty array",
      ),
    );
  } else if (sourceValues.length > importLimits.MAX_SOURCE_MANIFEST_ENTRIES) {
    issues.push(
      issue(
        fixtureReasonCodes.source_manifest_invalid,
        "sources",
        "source manifest exceeds the bounded entry count",
      ),
    );
  }
  const sourceNames = new Map<string, string>();
  const knownSources = new Set<string>();
  const approvedSourceManifest: ApprovedSourceManifestEntry[] = [];
  for (const [index, source] of sourceValues
    .slice(0, importLimits.MAX_SOURCE_MANIFEST_ENTRIES)
    .entries()) {
    const status = validateSource(source, index, issues);
    if (status.key === undefined) continue;
    if (knownSources.has(status.key)) {
      issues.push(
        issue(
          fixtureReasonCodes.duplicate_source_key,
          `sources[${index}].sourceKey`,
          "sourceKey must be unique within sources",
        ),
      );
      continue;
    }
    knownSources.add(status.key);
    if (!status.approved) continue;
    const record = source as Record<string, unknown>;
    const siteUrl = canonicalizeUrl(record.siteUrl as string);
    if (!siteUrl.ok) continue;
    const entry: ApprovedSourceManifestEntry = {
      sourceKey: status.key,
      sourceName: String(record.sourceName).trim(),
      siteUrl: siteUrl.canonicalUrl,
      attributionNote: String(record.attributionNote).trim(),
      termsNote: String(record.termsNote).trim(),
      approved: true,
      approvedBy: String(record.approvedBy).trim(),
      approvedAt: record.approvedAt as number,
    };
    sourceNames.set(entry.sourceKey, entry.sourceName);
    approvedSourceManifest.push(entry);
  }

  const articleValues = Array.isArray(value.articles) ? value.articles : [];
  if (!Array.isArray(value.articles)) {
    issues.push(
      issue(
        fixtureReasonCodes.metadata_invalid,
        "articles",
        "articles must be an array",
      ),
    );
  } else if (articleValues.length !== importLimits.FIXTURE_ARTICLE_COUNT) {
    issues.push(
      issue(
        fixtureReasonCodes.article_count_invalid,
        "articles",
        `fixture v1 requires exactly ${importLimits.FIXTURE_ARTICLE_COUNT} articles`,
      ),
    );
  }

  const seenUrls = new Map<string, number>();
  const rows: ValidatedFixtureRow[] = [];
  const rowReports: FixtureRowReport[] = [];
  const publicIds = new Map<string, string>();
  for (const [index, article] of articleValues
    .slice(0, importLimits.MAX_TOTAL_RECORDS)
    .entries()) {
    const issueStart = issues.length;
    const row = validateArticle(
      article,
      index,
      sourceNames,
      knownSources,
      seenUrls,
      issues,
      now,
    );
    const reasonCodes = issues.slice(issueStart).map((entry) => entry.code);
    if (row === null) {
      rowReports.push({ index, outcome: "rejected", reasonCodes });
      continue;
    }
    const articlePublicId = await deriveArticlePublicId(row.canonicalUrl);
    if (publicIds.has(articlePublicId)) {
      issues.push(
        issue(
          fixtureReasonCodes.public_id_collision,
          `articles[${row.index}].articlePublicId`,
          "derived articlePublicId collides with an earlier fixture row",
        ),
      );
      rowReports.push({
        index,
        outcome: "rejected",
        reasonCodes: [fixtureReasonCodes.public_id_collision],
      });
      continue;
    }
    publicIds.set(articlePublicId, row.canonicalUrl);
    rows.push({ ...row, articlePublicId });
    rowReports.push({
      index,
      outcome: "accepted",
      reasonCodes,
      canonicalUrl: row.canonicalUrl,
      articlePublicId,
    });
  }

  return {
    valid: issues.length === 0,
    issues,
    approvedSourceManifest,
    rows,
    rowReports,
  };
};
