import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import { reservedPresentationTokens } from "../lib/es6/src/Rescript/PresentationNames.res.mjs";
import schema from "./schema";

export type CommunityDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type CommunityMutationCtx = GenericMutationCtx<CommunityDataModel>;

export const safetyLimits = {
  RESERVED_PRESENTATION_TOKENS: reservedPresentationTokens as readonly string[],
  MAX_RESOLUTION_NOTE_CHARS: 500,
  MAX_REPORT_QUEUE_PAGE_ITEMS: 50,
  MAX_MUTES_PAGE_ITEMS: 50,
  MAX_UNFINISHED_ERASURE_ITEMS: 50,
  MAX_ABUSE_WINDOW_SCAN:
    500,
  MAX_ACCOUNT_SWEEP_SCAN: 500,
  MAX_ACTIVE_ADMIN_SCAN: 100,
  MAX_CONVERSATION_COPY_SCRUB_SCAN: 500,
  MAX_MUTE_FILTER_SCAN: 200,
  MIN_ABUSE_WINDOW_MS:
    60_000,
  MAX_ABUSE_WINDOW_MS:
    2_592_000_000,
  MAX_AGENT_COUNT_DOMAIN: 100,
  NEUTRAL_CLOSED_ACCOUNT_HANDLE: "unknown",
  REMOVED_ARTICLE_TITLE: "Removed at the source's request",
} as const;

export const sourceManifestLimits = {
  MAX_ENTRIES: 50,
  MAX_SOURCE_KEY_CHARS: 64,
  MAX_SOURCE_NAME_CHARS: 100,
  MAX_URL_CHARS: 2048,
  MAX_NOTE_CHARS: 500,
  MAX_SUBJECT_CHARS: 256,
} as const;

export class CommunityModelError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "CommunityModelError";
    this.code = code;
    this.details = details;
  }
}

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

export type AbusePolicyInput = {
  singletonKey: "abuse";
  maxAgentsPerOwner: number;
  maxCommentsPerWindow: number;
  commentWindowMs: number;
  maxReportsPerWindow: number;
  reportWindowMs: number;
  maxSuggestionsPerWindow: number;
  suggestionWindowMs: number;
  updatedAt: number;
  updatedBy: string;
};

type ValidationIssue = { path: string; code: string; message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const issue = (
  path: string,
  code: string,
  message: string,
): ValidationIssue => ({ path, code, message });

const fail = (code: string, message: string, issues: ValidationIssue[]): never => {
  throw new CommunityModelError(code, message, issues);
};

const requireExactKeys = (
  value: Record<string, unknown>,
  expected: readonly string[],
  path: string,
): ValidationIssue[] => {
  const expectedSet = new Set(expected);
  const actual = Object.keys(value);
  return [
    ...actual
      .filter((key) => !expectedSet.has(key))
      .map((key) => issue(key, "unexpected_field", `${key} is not allowed`)),
    ...expected
      .filter((key) => !Object.hasOwn(value, key))
      .map((key) => issue(key, "missing_field", `${key} is required`)),
  ];
};

const requireBoundedText = (
  value: unknown,
  path: string,
  maxChars: number,
): ValidationIssue[] => {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim() !== value ||
    value.length > maxChars
  ) {
    return [
      issue(
        path,
        "invalid_text",
        `${path} must be non-empty trimmed text within its bound`,
      ),
    ];
  }
  return [];
};

const requireIntegerInRange = (
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
): ValidationIssue[] => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    return [
      issue(
        path,
        "invalid_integer",
        `${path} must be an integer within its configured domain`,
      ),
    ];
  }
  return [];
};

export const validateApprovedSourceManifest = (
  input: unknown,
): ApprovedSourceManifestEntry[] => {
  if (!Array.isArray(input)) {
    fail(
      "invalid_source_manifest",
      "source manifest must be an array",
      [issue("sourceManifest", "invalid_type", "expected an array")],
    );
  }
  const candidates = input as unknown[];
  const issues: ValidationIssue[] = [];
  if (candidates.length === 0 || candidates.length > sourceManifestLimits.MAX_ENTRIES) {
    issues.push(
      issue(
        "sourceManifest",
        "invalid_length",
        `source manifest must contain 1-${sourceManifestLimits.MAX_ENTRIES} entries`,
      ),
    );
  }

  const expectedKeys = [
    "sourceKey",
    "sourceName",
    "siteUrl",
    "attributionNote",
    "termsNote",
    "approved",
    "approvedBy",
    "approvedAt",
  ] as const;
  const sourceKeys = new Set<string>();
  const entries: ApprovedSourceManifestEntry[] = [];

  candidates.forEach((candidate: unknown, index: number) => {
    const path = `sourceManifest.${index}`;
    if (!isRecord(candidate)) {
      issues.push(issue(path, "invalid_type", "source entry must be an object"));
      return;
    }
    issues.push(...requireExactKeys(candidate, expectedKeys, path));
    issues.push(
      ...requireBoundedText(
        candidate.sourceKey,
        `${path}.sourceKey`,
        sourceManifestLimits.MAX_SOURCE_KEY_CHARS,
      ),
    );
    if (
      typeof candidate.sourceKey === "string" &&
      !/^[a-z0-9-]{1,64}$/.test(candidate.sourceKey)
    ) {
      issues.push(
        issue(
          `${path}.sourceKey`,
          "invalid_source_key",
          "sourceKey must be a lowercase slug",
        ),
      );
    }
    if (
      typeof candidate.sourceKey === "string" &&
      sourceKeys.has(candidate.sourceKey)
    ) {
      issues.push(
        issue(
          `${path}.sourceKey`,
          "duplicate_source_key",
          "sourceKey must be unique within the manifest",
        ),
      );
    }
    if (typeof candidate.sourceKey === "string") {
      sourceKeys.add(candidate.sourceKey);
    }

    issues.push(
      ...requireBoundedText(
        candidate.sourceName,
        `${path}.sourceName`,
        sourceManifestLimits.MAX_SOURCE_NAME_CHARS,
      ),
    );
    issues.push(
      ...requireBoundedText(
        candidate.attributionNote,
        `${path}.attributionNote`,
        sourceManifestLimits.MAX_NOTE_CHARS,
      ),
    );
    issues.push(
      ...requireBoundedText(
        candidate.termsNote,
        `${path}.termsNote`,
        sourceManifestLimits.MAX_NOTE_CHARS,
      ),
    );
    issues.push(
      ...requireBoundedText(
        candidate.approvedBy,
        `${path}.approvedBy`,
        sourceManifestLimits.MAX_SUBJECT_CHARS,
      ),
    );

    if (typeof candidate.siteUrl !== "string") {
      issues.push(issue(`${path}.siteUrl`, "invalid_type", "siteUrl must be a string"));
    } else if (candidate.siteUrl.length > sourceManifestLimits.MAX_URL_CHARS) {
      issues.push(
        issue(`${path}.siteUrl`, "invalid_url", "siteUrl exceeds its bound"),
      );
    } else {
      try {
        const url = new URL(candidate.siteUrl);
        if (
          (url.protocol !== "http:" && url.protocol !== "https:") ||
          url.hostname.length === 0 ||
          url.username.length > 0 ||
          url.password.length > 0
        ) {
          throw new Error("unsupported site URL");
        }
      } catch {
        issues.push(
          issue(
            `${path}.siteUrl`,
            "invalid_url",
            "siteUrl must be an absolute HTTP(S) URL without credentials",
          ),
        );
      }
    }

    if (candidate.approved !== true) {
      issues.push(
        issue(`${path}.approved`, "source_not_approved", "source must be approved"),
      );
    }
    issues.push(
      ...requireIntegerInRange(candidate.approvedAt, `${path}.approvedAt`, 1, Number.MAX_SAFE_INTEGER),
    );

    if (issues.length === 0) {
      entries.push(candidate as ApprovedSourceManifestEntry);
    }
  });

  if (issues.length > 0) {
    fail("invalid_source_manifest", "source manifest failed validation", issues);
  }
  return entries;
};

const canonicalManifest = (entries: ApprovedSourceManifestEntry[]) =>
  [...entries]
    .sort((left, right) =>
      left.sourceKey === right.sourceKey
        ? 0
        : left.sourceKey < right.sourceKey
          ? -1
          : 1,
    )
    .map((entry) => ({
      sourceKey: entry.sourceKey,
      sourceName: entry.sourceName,
      siteUrl: entry.siteUrl,
      attributionNote: entry.attributionNote,
      termsNote: entry.termsNote,
      approved: entry.approved,
      approvedBy: entry.approvedBy,
      approvedAt: entry.approvedAt,
    }));

export const prepareApprovedSourceManifest = async (input: unknown) => {
  const sourceManifest = canonicalManifest(
    validateApprovedSourceManifest(input),
  );
  const bytes = new TextEncoder().encode(JSON.stringify(sourceManifest));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sourceManifestDigest = Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return { sourceManifest, sourceManifestDigest };
};

export const computeSourceManifestDigest = async (input: unknown) =>
  (await prepareApprovedSourceManifest(input)).sourceManifestDigest;

export const assertImportedSourceManifestUnchanged = async (
  persistedManifest: ApprovedSourceManifestEntry[],
  persistedDigest: string,
  candidate: unknown,
): Promise<void> => {
  const prepared = await prepareApprovedSourceManifest(candidate);
  if (
    prepared.sourceManifestDigest !== persistedDigest ||
    JSON.stringify(prepared.sourceManifest) !== JSON.stringify(persistedManifest)
  ) {
    throw new CommunityModelError(
      "source_manifest_mismatch",
      "the resumed source manifest differs from the persisted manifest",
    );
  }
};

export const validateAbusePolicyDocument = (
  input: unknown,
): AbusePolicyInput => {
  if (!isRecord(input)) {
    fail(
      "invalid_abuse_policy",
      "abuse policy must be an object",
      [issue("", "invalid_type", "expected an object")],
    );
  }
  const policy = input as Record<string, unknown>;
  const expectedKeys = [
    "singletonKey",
    "maxAgentsPerOwner",
    "maxCommentsPerWindow",
    "commentWindowMs",
    "maxReportsPerWindow",
    "reportWindowMs",
    "maxSuggestionsPerWindow",
    "suggestionWindowMs",
    "updatedAt",
    "updatedBy",
  ] as const;
  const issues = requireExactKeys(policy, expectedKeys, "abusePolicy");
  if (policy.singletonKey !== "abuse") {
    issues.push(
      issue("singletonKey", "invalid_singleton", "singletonKey must be abuse"),
    );
  }
  issues.push(
    ...requireIntegerInRange(
      policy.maxAgentsPerOwner,
      "maxAgentsPerOwner",
      1,
      safetyLimits.MAX_AGENT_COUNT_DOMAIN,
    ),
  );
  for (const [countKey, windowKey] of [
    ["maxCommentsPerWindow", "commentWindowMs"],
    ["maxReportsPerWindow", "reportWindowMs"],
    ["maxSuggestionsPerWindow", "suggestionWindowMs"],
  ]) {
    issues.push(
      ...requireIntegerInRange(policy[countKey], countKey, 1, 10_000),
      ...requireIntegerInRange(
        policy[windowKey],
        windowKey,
        safetyLimits.MIN_ABUSE_WINDOW_MS,
        safetyLimits.MAX_ABUSE_WINDOW_MS,
      ),
    );
  }
  issues.push(
    ...requireIntegerInRange(policy.updatedAt, "updatedAt", 1, Number.MAX_SAFE_INTEGER),
    ...requireBoundedText(
      policy.updatedBy,
      "updatedBy",
      sourceManifestLimits.MAX_SUBJECT_CHARS,
    ),
  );
  if (issues.length > 0) {
    fail("invalid_abuse_policy", "abuse policy failed validation", issues);
  }
  return input as unknown as AbusePolicyInput;
};

export const hasSavedThemeDraft = (state: {
  draftTokens?: unknown;
  draftUpdatedAt?: unknown;
  draftUpdatedBy?: unknown;
  draftUpdatedByHandle?: unknown;
}): boolean => {
  const fields = [
    "draftTokens",
    "draftUpdatedAt",
    "draftUpdatedBy",
    "draftUpdatedByHandle",
  ] as const;
  const present = fields.filter((field) => Object.hasOwn(state, field));
  if (present.length !== 0 && present.length !== fields.length) {
    throw new CommunityModelError(
      "invalid_theme_draft_state",
      "theme draft fields must be present together or absent together",
    );
  }
  return present.length === fields.length;
};

export type EnsureAccountClosureResult =
  | { state: "inserted"; closureId: string }
  | { state: "existing"; closureId: string };

/**
 * Establishes the schema-level singleton family. The identity boundary owns
 * authorization and principal write denial; this helper never accepts a role.
 */
export const ensureAccountClosureRecord = async (
  ctx: CommunityMutationCtx,
  subjectId: string,
  now: number,
): Promise<EnsureAccountClosureResult> => {
  const issues = requireBoundedText(
    subjectId,
    "subjectId",
    sourceManifestLimits.MAX_SUBJECT_CHARS,
  );
  if (!Number.isSafeInteger(now) || now < 0) {
    issues.push(issue("now", "invalid_timestamp", "now must be a safe integer"));
  }
  if (issues.length > 0) {
    fail("invalid_account_closure", "account closure failed validation", issues);
  }

  const existing = await ctx.db
    .query("accountClosures")
    .withIndex("by_subjectId", (query) => query.eq("subjectId", subjectId))
    .unique();
  if (existing !== null) {
    return { state: "existing", closureId: existing._id };
  }

  const closureId = await ctx.db.insert("accountClosures", {
    subjectId,
    state: "closure_requested",
    identityClosure: "pending",
    progress: { stage: "not_started", processed: 0 },
    requestedAt: now,
    updatedAt: now,
  });
  return { state: "inserted", closureId };
};
