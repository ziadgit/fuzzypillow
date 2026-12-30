import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import schema from "./schema";
import {
  CommunityModelError,
  prepareApprovedSourceManifest,
  type ApprovedSourceManifestEntry,
} from "./communityModel";
import {
  deriveArticlePublicId,
  importLimits,
  validateFixtureArticle,
  type ValidatedFixtureRow,
} from "./catalog";
import {
  requireAdmin,
  type IdentityResolver,
} from "./identity";
import { insertOrderedCandidateArticle } from "./publicOrder";

export type ImportDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type ImportMutationCtx = GenericMutationCtx<ImportDataModel>;
export type ImportQueryCtx = GenericQueryCtx<ImportDataModel>;
export type ImportReadContext = Pick<ImportQueryCtx, "auth" | "db">;
export type ImportBatchId = ImportDataModel["importBatches"]["document"]["_id"];
export type CandidateArticleId =
  ImportDataModel["candidateArticles"]["document"]["_id"];

export const importBatchLimits = Object.freeze({
  MAX_BATCH_KEY_CHARS: 64,
  MAX_ERROR_SUMMARY_CHARS: importLimits.MAX_NOTE_CHARS,
  MAX_CURSOR_CHARS: 80,
});

export const importRowRejectionCodes = Object.freeze({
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
  unknown_source_key: "unknown_source_key",
  source_not_approved: "source_not_approved",
  duplicate_in_fixture: "duplicate_in_fixture",
  public_id_collision: "public_id_collision",
  attribution_conflict: "attribution_conflict",
  record_withdrawn: "record_withdrawn",
} as const);

export type ImportRowRejectionCode =
  (typeof importRowRejectionCodes)[keyof typeof importRowRejectionCodes];

export class ImportModelError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ImportModelError";
    this.code = code;
    this.details = details;
  }
}

export type ClaimImportBatchArgs = {
  batchKey: string;
  fixtureVersion: 1;
  totalRecords: 50;
  sourceManifest: ApprovedSourceManifestEntry[];
};

export type ImportChunkArgs = {
  batchKey: string;
  cursor: string | null;
  records: unknown[];
};

export type ImportBatchCounts = {
  totalRecords: number;
  processedRecords: number;
  insertedRecords: number;
  updatedRecords: number;
  rejectedRecords: number;
};

export type ImportBatchProjection = {
  batchId: ImportBatchId;
  batchKey: string;
  state: ImportDataModel["importBatches"]["document"]["state"];
  counts: ImportBatchCounts;
  cursor: string | null;
  sourceManifestDigest: string;
  errorCode?: ImportDataModel["importBatches"]["document"]["errorCode"];
  errorSummary?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

export type ImportRowOutcome =
  | {
      index: number;
      outcome: "inserted" | "refreshed" | "unchanged";
      articleId: CandidateArticleId;
    }
  | { index: number; outcome: "rejected"; reasonCode: ImportRowRejectionCode };

export type ImportChunkResult = ImportBatchProjection & {
  nextCursor: string | null;
  rowOutcomes: ImportRowOutcome[];
};

const BATCH_KEY_PATTERN = /^fixture-v1-[0-9a-f]{12}$/;
const SECRET_LIKE_SUMMARY =
  /(?:api[-_ ]?key|access[-_ ]?token|authorization|bearer\s|client[-_ ]?secret|credential|password|private[-_ ]?key|secret|session[-_ ]?id|token)/iu;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fail(code: string, message: string, details?: unknown): never {
  throw new ImportModelError(code, message, details);
}

const requireObject = (
  value: unknown,
  path: string,
  allowedKeys: readonly string[],
): Record<string, unknown> => {
  if (!isRecord(value)) fail("invalid_input", `${path} must be an object`);
  const allowed = new Set(allowedKeys);
  const unexpected = Object.keys(value).filter((key) => !allowed.has(key));
  const missing = allowedKeys.filter((key) => !Object.hasOwn(value, key));
  if (unexpected.length > 0 || missing.length > 0) {
    fail("invalid_input", `${path} has an invalid field shape`, {
      unexpected,
      missing,
    });
  }
  return value;
};

const requireNow = (now: number): void => {
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("invalid_timestamp", "now must be a non-negative safe integer");
  }
};

const requireBatchKey = (value: unknown): string => {
  if (
    typeof value !== "string" ||
    value.length > importBatchLimits.MAX_BATCH_KEY_CHARS ||
    !BATCH_KEY_PATTERN.test(value)
  ) {
    fail("invalid_batch_key", "batchKey must be a valid fixture-v1 content key");
  }
  return value;
};

const requireImportAdmin = async (
  ctx: ImportReadContext,
  resolver: IdentityResolver,
): Promise<void> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    fail("denied", "administrator authorization is required");
  }
};

const prepareManifest = async (
  value: unknown,
): Promise<{
  sourceManifest: ApprovedSourceManifestEntry[];
  sourceManifestDigest: string;
}> => {
  try {
    return await prepareApprovedSourceManifest(value);
  } catch (error) {
    if (error instanceof CommunityModelError) {
      fail("invalid_source_manifest", "source manifest failed validation", error.details);
    }
    throw error;
  }
};

const findBatch = async (
  ctx: ImportReadContext,
  batchKey: string,
): Promise<ImportDataModel["importBatches"]["document"] | null> =>
  ctx.db
    .query("importBatches")
    .withIndex("by_batchKey", (query) => query.eq("batchKey", batchKey))
    .unique();

const countProjection = (
  batch: ImportDataModel["importBatches"]["document"],
): ImportBatchCounts => ({
  totalRecords: batch.totalRecords,
  processedRecords: batch.processedRecords,
  insertedRecords: batch.insertedRecords,
  updatedRecords: batch.updatedRecords,
  rejectedRecords: batch.rejectedRecords,
});

const projectBatch = (
  batch: ImportDataModel["importBatches"]["document"],
): ImportBatchProjection => ({
  batchId: batch._id,
  batchKey: batch.batchKey,
  state: batch.state,
  counts: countProjection(batch),
  cursor: batch.cursor ?? null,
  sourceManifestDigest: batch.sourceManifestDigest,
  ...(batch.errorCode === undefined ? {} : { errorCode: batch.errorCode }),
  ...(batch.errorSummary === undefined
    ? {}
    : { errorSummary: batch.errorSummary }),
  createdAt: batch.createdAt,
  updatedAt: batch.updatedAt,
  ...(batch.completedAt === undefined ? {} : { completedAt: batch.completedAt }),
});

const validateClaimArgs = (
  value: unknown,
): ClaimImportBatchArgs => {
  const args = requireObject(value, "claim", [
    "batchKey",
    "fixtureVersion",
    "totalRecords",
    "sourceManifest",
  ]);
  const batchKey = requireBatchKey(args.batchKey);
  if (args.fixtureVersion !== 1) {
    fail("invalid_fixture_version", "fixtureVersion must be exactly 1");
  }
  if (args.totalRecords !== importLimits.FIXTURE_ARTICLE_COUNT) {
    fail("invalid_total_records", "fixture-v1 claims require exactly 50 records");
  }
  return {
    batchKey,
    fixtureVersion: 1,
    totalRecords: importLimits.FIXTURE_ARTICLE_COUNT,
    sourceManifest: args.sourceManifest as ApprovedSourceManifestEntry[],
  };
};

const claimOrResume = async (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
  resumeOnly: boolean,
): Promise<ImportBatchProjection> => {
  await requireImportAdmin(ctx, resolver);
  requireNow(now);
  const args = validateClaimArgs(rawArgs);
  const prepared = await prepareManifest(args.sourceManifest);
  const existing = await findBatch(ctx, args.batchKey);

  if (existing === null) {
    if (resumeOnly) fail("batch_not_found", "the import batch does not exist");
    const batchId = await ctx.db.insert("importBatches", {
      batchKey: args.batchKey,
      fixtureVersion: 1,
      sourceManifest: prepared.sourceManifest,
      sourceManifestDigest: prepared.sourceManifestDigest,
      state: "running",
      totalRecords: args.totalRecords,
      processedRecords: 0,
      insertedRecords: 0,
      updatedRecords: 0,
      rejectedRecords: 0,
      createdAt: now,
      updatedAt: now,
    });
    const batch = await ctx.db.get("importBatches", batchId);
    if (batch === null) fail("batch_not_found", "the import batch was not persisted");
    return projectBatch(batch);
  }

  if (
    existing.fixtureVersion !== args.fixtureVersion ||
    existing.totalRecords !== args.totalRecords
  ) {
    fail("batch_mismatch", "the import batch revision does not match");
  }
  const persistedManifest = await prepareManifest(existing.sourceManifest);
  if (
    existing.sourceManifestDigest !== prepared.sourceManifestDigest ||
    persistedManifest.sourceManifestDigest !== prepared.sourceManifestDigest ||
    JSON.stringify(persistedManifest.sourceManifest) !==
      JSON.stringify(prepared.sourceManifest)
  ) {
    fail("source_manifest_mismatch", "the source manifest does not match the batch");
  }

  if (existing.state === "failed" || existing.state === "cancelled" || existing.state === "pending") {
    await ctx.db.patch("importBatches", existing._id, {
      state: "running",
      updatedAt: now,
      errorCode: undefined,
      errorSummary: undefined,
      completedAt: undefined,
    });
    const resumed = await ctx.db.get("importBatches", existing._id);
    if (resumed === null) fail("batch_not_found", "the import batch was not persisted");
    return projectBatch(resumed);
  }
  return projectBatch(existing);
};

export const claimImportBatch = (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  args: unknown,
  now: number,
): Promise<ImportBatchProjection> =>
  claimOrResume(ctx, resolver, args, now, false);

export const resumeImportBatch = (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  args: unknown,
  now: number,
): Promise<ImportBatchProjection> =>
  claimOrResume(ctx, resolver, args, now, true);

export const readImportBatch = async (
  ctx: ImportQueryCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<ImportBatchProjection> => {
  await requireImportAdmin(ctx, resolver);
  const args = requireObject(rawArgs, "read", ["batchKey"]);
  const batchKey = requireBatchKey(args.batchKey);
  const batch = await findBatch(ctx, batchKey);
  if (batch === null) fail("batch_not_found", "the import batch does not exist");
  return projectBatch(batch);
};

const importStates = [
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly ImportBatchProjection["state"][];

/** The batch that changed last, or null before the first import. */
export const readLatestImportBatch = async (
  ctx: ImportQueryCtx,
  resolver: IdentityResolver,
): Promise<ImportBatchProjection | null> => {
  await requireImportAdmin(ctx, resolver);
  const newestByState = await Promise.all(
    importStates.map((state) =>
      ctx.db
        .query("importBatches")
        .withIndex("by_state_and_updatedAt", (query) => query.eq("state", state))
        .order("desc")
        .first(),
    ),
  );
  const [latest] = newestByState
    .filter((batch) => batch !== null)
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        right._creationTime - left._creationTime,
    );
  return latest === undefined ? null : projectBatch(latest);
};

const rowMetadata = (
  row: Omit<ValidatedFixtureRow, "articlePublicId">,
): ImportDataModel["candidateArticles"]["document"]["metadata"] => ({
  ...(row.excerpt === undefined ? {} : { excerpt: row.excerpt }),
  ...(row.publishedAt === undefined ? {} : { publishedAt: row.publishedAt }),
  ...(row.language === undefined ? {} : { language: row.language }),
});

const sameMetadata = (
  existing: ImportDataModel["candidateArticles"]["document"],
  next: ImportDataModel["candidateArticles"]["document"]["metadata"],
): boolean => {
  const current = existing.metadata ?? {};
  return (
    current.excerpt === next?.excerpt &&
    current.publishedAt === next?.publishedAt &&
    current.language === next?.language
  );
};

const nextCursorFor = (processedRecords: number): string =>
  `offset:${processedRecords}`;

export const importChunk = async (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ImportChunkResult> => {
  await requireImportAdmin(ctx, resolver);
  requireNow(now);
  const args = requireObject(rawArgs, "chunk", ["batchKey", "cursor", "records"]);
  const batchKey = requireBatchKey(args.batchKey);
  if (
    args.cursor !== null &&
    (typeof args.cursor !== "string" ||
      args.cursor.length === 0 ||
      args.cursor.length > importBatchLimits.MAX_CURSOR_CHARS)
  ) {
    fail("invalid_cursor", "cursor must be null or a bounded opaque string");
  }
  if (!Array.isArray(args.records)) fail("invalid_input", "records must be an array");
  if (args.records.length === 0) fail("chunk_empty", "a chunk must contain at least one row");
  if (args.records.length > importLimits.MAX_BATCH_CHUNK_RECORDS) {
    fail("chunk_too_large", "the chunk exceeds the configured row limit");
  }

  const batch = await findBatch(ctx, batchKey);
  if (batch === null) fail("batch_not_found", "the import batch does not exist");
  if (batch.state !== "running") fail("batch_not_running", "the import batch is not running");
  if ((batch.cursor ?? null) !== args.cursor) {
    fail("cursor_mismatch", "the supplied cursor is not the persisted cursor");
  }
  if (batch.processedRecords + args.records.length > batch.totalRecords) {
    fail("total_exceeded", "the chunk would exceed the batch total");
  }

  const sourceByKey = new Map(
    batch.sourceManifest.map((entry) => [entry.sourceKey, entry]),
  );
  const seenCanonicalUrls = new Set<string>();
  const rowOutcomes: ImportRowOutcome[] = [];
  let insertedRecords = batch.insertedRecords;
  let updatedRecords = batch.updatedRecords;
  let rejectedRecords = batch.rejectedRecords;

  for (const [index, rawRow] of args.records.entries()) {
    const validation = validateFixtureArticle(rawRow, index, batch.sourceManifest, now);
    if (validation.row === undefined) {
      const reasonCode = validation.issues[0]?.code;
      if (reasonCode === undefined) {
        fail("metadata_invalid", "the import row failed validation");
      }
      rejectedRecords += 1;
      rowOutcomes.push({
        index,
        outcome: "rejected",
        reasonCode: reasonCode as ImportRowRejectionCode,
      });
      continue;
    }

    const row = validation.row;
    if (seenCanonicalUrls.has(row.canonicalUrl)) {
      rejectedRecords += 1;
      rowOutcomes.push({
        index,
        outcome: "rejected",
        reasonCode: importRowRejectionCodes.duplicate_in_fixture,
      });
      continue;
    }
    seenCanonicalUrls.add(row.canonicalUrl);

    const source = sourceByKey.get(row.sourceKey);
    if (source === undefined) {
      rejectedRecords += 1;
      rowOutcomes.push({
        index,
        outcome: "rejected",
        reasonCode: importRowRejectionCodes.unknown_source_key,
      });
      continue;
    }

    const articlePublicId = await deriveArticlePublicId(row.canonicalUrl);
    const existing = await ctx.db
      .query("candidateArticles")
      .withIndex("by_canonicalUrl", (query) =>
        query.eq("canonicalUrl", row.canonicalUrl),
      )
      .unique();

    if (existing !== null) {
      if (existing.status === "withdrawn") {
        rejectedRecords += 1;
        rowOutcomes.push({
          index,
          outcome: "rejected",
          reasonCode: importRowRejectionCodes.record_withdrawn,
        });
        continue;
      }
      if (existing.importBatchId === batch._id) {
        rejectedRecords += 1;
        rowOutcomes.push({
          index,
          outcome: "rejected",
          reasonCode: importRowRejectionCodes.duplicate_in_fixture,
        });
        continue;
      }
      if (
        existing.sourceName !== source.sourceName ||
        existing.sourceUrl !== row.sourceUrl
      ) {
        rejectedRecords += 1;
        rowOutcomes.push({
          index,
          outcome: "rejected",
          reasonCode: importRowRejectionCodes.attribution_conflict,
        });
        continue;
      }

      const nextMetadata = rowMetadata(row);
      const refreshed =
        !sameMetadata(existing, nextMetadata) || existing.title !== row.title;
      if (refreshed) {
        await ctx.db.patch("candidateArticles", existing._id, {
          title: row.title,
          metadata: nextMetadata,
          updatedAt: now,
        });
      }
      updatedRecords += 1;
      rowOutcomes.push({
        index,
        outcome: refreshed ? "refreshed" : "unchanged",
        articleId: existing._id,
      });
      continue;
    }

    const publicIdMatch = await ctx.db
      .query("candidateArticles")
      .withIndex("by_articlePublicId", (query) =>
        query.eq("articlePublicId", articlePublicId),
      )
      .unique();
    if (publicIdMatch !== null) {
      rejectedRecords += 1;
      rowOutcomes.push({
        index,
        outcome: "rejected",
        reasonCode: importRowRejectionCodes.public_id_collision,
      });
      continue;
    }

    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId,
      canonicalUrl: row.canonicalUrl,
      sourceUrl: row.sourceUrl,
      title: row.title,
      domain: row.domain,
      sourceName: source.sourceName,
      ...(row.excerpt === undefined &&
      row.publishedAt === undefined &&
      row.language === undefined
        ? {}
        : { metadata: rowMetadata(row) }),
      status: "active",
      approvedAt: source.approvedAt,
      createdAt: now,
      updatedAt: now,
      importBatchId: batch._id,
    });
    insertedRecords += 1;
    rowOutcomes.push({ index, outcome: "inserted", articleId });
  }

  const processedRecords = batch.processedRecords + args.records.length;
  if (
    insertedRecords + updatedRecords + rejectedRecords !== processedRecords
  ) {
    fail("counter_invariant", "import counters do not match committed row outcomes");
  }
  const completed = processedRecords === batch.totalRecords;
  const nextCursor = nextCursorFor(processedRecords);
  await ctx.db.patch("importBatches", batch._id, {
    processedRecords,
    insertedRecords,
    updatedRecords,
    rejectedRecords,
    updatedAt: now,
    ...(completed
      ? { state: "completed", completedAt: now, cursor: undefined }
      : { cursor: nextCursor }),
  });

  const updated = await ctx.db.get("importBatches", batch._id);
  if (updated === null) fail("batch_not_found", "the import batch was not persisted");
  return {
    ...projectBatch(updated),
    nextCursor: completed ? null : nextCursor,
    rowOutcomes,
  };
};

export const completeImportBatch = async (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ImportBatchProjection> => {
  await requireImportAdmin(ctx, resolver);
  requireNow(now);
  const args = requireObject(rawArgs, "complete", ["batchKey"]);
  const batchKey = requireBatchKey(args.batchKey);
  const batch = await findBatch(ctx, batchKey);
  if (batch === null) fail("batch_not_found", "the import batch does not exist");
  if (batch.state === "completed") return projectBatch(batch);
  if (batch.state !== "running") fail("batch_not_running", "the import batch is not running");
  if (batch.processedRecords !== batch.totalRecords) {
    fail("batch_not_complete", "all batch rows must be committed before completion");
  }
  await ctx.db.patch("importBatches", batch._id, {
    state: "completed",
    completedAt: now,
    updatedAt: now,
    cursor: undefined,
  });
  const completed = await ctx.db.get("importBatches", batch._id);
  if (completed === null) fail("batch_not_found", "the import batch was not persisted");
  return projectBatch(completed);
};

const requireErrorSummary = (value: unknown): string => {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim() !== value ||
    value.length > importBatchLimits.MAX_ERROR_SUMMARY_CHARS
  ) {
    fail("invalid_error_summary", "errorSummary must be bounded non-empty text");
  }
  if (SECRET_LIKE_SUMMARY.test(value)) {
    fail("invalid_error_summary", "errorSummary must not contain credential material");
  }
  return value;
};

export const markImportBatchFailed = async (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ImportBatchProjection> => {
  await requireImportAdmin(ctx, resolver);
  requireNow(now);
  const args = requireObject(rawArgs, "fail", ["batchKey", "errorCode", "errorSummary"]);
  const batchKey = requireBatchKey(args.batchKey);
  if (args.errorCode !== "validation" && args.errorCode !== "database") {
    fail("invalid_error_code", "errorCode must be validation or database");
  }
  const errorSummary = requireErrorSummary(args.errorSummary);
  const batch = await findBatch(ctx, batchKey);
  if (batch === null) fail("batch_not_found", "the import batch does not exist");
  if (batch.state === "completed") fail("batch_not_running", "the import batch is complete");
  if (batch.state === "failed") return projectBatch(batch);
  if (batch.state !== "running") fail("batch_not_running", "the import batch is not running");
  await ctx.db.patch("importBatches", batch._id, {
    state: "failed",
    errorCode: args.errorCode,
    errorSummary,
    updatedAt: now,
  });
  const failed = await ctx.db.get("importBatches", batch._id);
  if (failed === null) fail("batch_not_found", "the import batch was not persisted");
  return projectBatch(failed);
};

export const cancelImportBatch = async (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ImportBatchProjection> => {
  await requireImportAdmin(ctx, resolver);
  requireNow(now);
  const args = requireObject(rawArgs, "cancel", ["batchKey"]);
  const batchKey = requireBatchKey(args.batchKey);
  const batch = await findBatch(ctx, batchKey);
  if (batch === null) fail("batch_not_found", "the import batch does not exist");
  if (batch.state === "cancelled") return projectBatch(batch);
  if (batch.state !== "running") fail("batch_not_running", "the import batch is not running");
  await ctx.db.patch("importBatches", batch._id, {
    state: "cancelled",
    errorCode: "cancelled",
    errorSummary: "Import cancelled by administrator.",
    updatedAt: now,
  });
  const cancelled = await ctx.db.get("importBatches", batch._id);
  if (cancelled === null) fail("batch_not_found", "the import batch was not persisted");
  return projectBatch(cancelled);
};

export type WithdrawalReason =
  | "source_request"
  | "editorial"
  | "invalid_record";

const requireWithdrawalReason = (value: unknown): WithdrawalReason => {
  if (
    value !== "source_request" &&
    value !== "editorial" &&
    value !== "invalid_record"
  ) {
    fail("invalid_withdrawal_reason", "withdrawalReason is invalid");
  }
  return value;
};

export const withdrawArticle = async (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<{ articlePublicId: string; state: "withdrawn" | "existing" }> => {
  await requireImportAdmin(ctx, resolver);
  requireNow(now);
  const args = requireObject(rawArgs, "withdraw", ["articleId", "reason"]);
  const articleId =
    typeof args.articleId === "string"
      ? ctx.db.normalizeId("candidateArticles", args.articleId)
      : null;
  if (articleId === null) {
    fail("invalid_article_id", "articleId must reference a candidate article");
  }
  const reason = requireWithdrawalReason(args.reason);
  const article = await ctx.db.get(
    "candidateArticles",
    articleId as CandidateArticleId,
  );
  if (article === null) fail("article_not_found", "the candidate article does not exist");
  if (article.status === "withdrawn") {
    return { articlePublicId: article.articlePublicId, state: "existing" };
  }
  await ctx.db.patch("candidateArticles", article._id, {
    status: "withdrawn",
    withdrawnAt: now,
    withdrawalReason: reason,
    updatedAt: now,
  });
  return { articlePublicId: article.articlePublicId, state: "withdrawn" };
};

export const withdrawArticlesBySource = async (
  ctx: ImportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<{ withdrawnCount: number; articlePublicIds: string[] }> => {
  await requireImportAdmin(ctx, resolver);
  requireNow(now);
  const args = requireObject(rawArgs, "withdrawSource", ["sourceName", "reason"]);
  if (
    typeof args.sourceName !== "string" ||
    args.sourceName.trim().length === 0 ||
    args.sourceName.trim() !== args.sourceName ||
    args.sourceName.length > importLimits.MAX_SOURCE_NAME_CHARS
  ) {
    fail("invalid_source_name", "sourceName must be bounded non-empty text");
  }
  const reason = requireWithdrawalReason(args.reason);
  const records = await ctx.db
    .query("candidateArticles")
    .withIndex("by_status_and_sourceName", (query) =>
      query.eq("status", "active").eq("sourceName", args.sourceName as string),
    )
    .take(importLimits.MAX_WITHDRAW_SCAN + 1);
  if (records.length > importLimits.MAX_WITHDRAW_SCAN) {
    fail("withdraw_scan_exceeded", "the bounded withdrawal scan limit was exceeded");
  }
  for (const article of records) {
    await ctx.db.patch("candidateArticles", article._id, {
      status: "withdrawn",
      withdrawnAt: now,
      withdrawalReason: reason,
      updatedAt: now,
    });
  }
  return {
    withdrawnCount: records.length,
    articlePublicIds: records.map((article) => article.articlePublicId),
  };
};
