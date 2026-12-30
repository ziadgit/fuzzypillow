import { v } from "convex/values";
import {
  readLatestImportBatch,
  type ImportBatchCounts,
  type ImportBatchProjection,
  type ImportQueryCtx,
} from "./importModel";
import type { IdentityResolver } from "./identity";

export type ImportProgressProjection = {
  state: ImportBatchProjection["state"];
  counts: ImportBatchCounts;
  cursor: string | null;
  sourceManifestDigest: string;
  errorCode?: ImportBatchProjection["errorCode"];
  errorSummary?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

const importCountsReturns = v.object({
  totalRecords: v.number(),
  processedRecords: v.number(),
  insertedRecords: v.number(),
  updatedRecords: v.number(),
  rejectedRecords: v.number(),
});

export const importProgressReturns = v.object({
  state: v.union(
    v.literal("pending"),
    v.literal("running"),
    v.literal("completed"),
    v.literal("failed"),
    v.literal("cancelled"),
  ),
  counts: importCountsReturns,
  cursor: v.union(v.string(), v.null()),
  sourceManifestDigest: v.string(),
  errorCode: v.optional(
    v.union(
      v.literal("validation"),
      v.literal("database"),
      v.literal("cancelled"),
    ),
  ),
  errorSummary: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
  completedAt: v.optional(v.number()),
});

export const projectImportProgress = (
  batch: ImportBatchProjection,
): ImportProgressProjection => ({
  state: batch.state,
  counts: { ...batch.counts },
  cursor: batch.cursor,
  sourceManifestDigest: batch.sourceManifestDigest,
  ...(batch.errorCode === undefined ? {} : { errorCode: batch.errorCode }),
  ...(batch.errorSummary === undefined
    ? {}
    : { errorSummary: batch.errorSummary }),
  createdAt: batch.createdAt,
  updatedAt: batch.updatedAt,
  ...(batch.completedAt === undefined ? {} : { completedAt: batch.completedAt }),
});

/** The latest import, found without a batch key. Null before the first one. */
export const readAdminImportProgress = async (
  ctx: ImportQueryCtx,
  resolver: IdentityResolver,
): Promise<ImportProgressProjection | null> => {
  const latest = await readLatestImportBatch(ctx, resolver);
  return latest === null ? null : projectImportProgress(latest);
};
