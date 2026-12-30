import { internalMutationGeneric, internalQueryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  claimImportBatch,
  completeImportBatch,
  importChunk,
  ImportModelError,
  markImportBatchFailed,
  readImportBatch,
  resumeImportBatch,
  type ImportBatchProjection,
  type ImportMutationCtx,
  type ImportQueryCtx,
} from "./importModel";
import { importProgressReturns, projectImportProgress } from "./importProgress";
import { workOsIdentityResolver } from "./workosIdentity";

// Internal functions, so a browser cannot call them. The local runner reaches
// them with a deploy key while acting as an administrator, and every call still
// needs that administrator's active grant.

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ImportModelError) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

const progressMutation = (
  operation: (
    ctx: ImportMutationCtx,
    resolver: typeof workOsIdentityResolver,
    args: unknown,
    now: number,
  ) => Promise<ImportBatchProjection>,
) => async (ctx: unknown, args: unknown) =>
  withTransportErrors(async () =>
    projectImportProgress(
      await operation(ctx as ImportMutationCtx, workOsIdentityResolver, args, Date.now()),
    ),
  );

// Field values stay `any` so that authorization runs first and malformed values
// reach the import model, which owns the stable typed codes.
const claimArgs = v.object({
  batchKey: v.any(),
  fixtureVersion: v.any(),
  totalRecords: v.any(),
  sourceManifest: v.any(),
});

export const claimInternal = internalMutationGeneric({
  args: claimArgs,
  returns: importProgressReturns,
  handler: progressMutation(claimImportBatch),
});

export const resumeInternal = internalMutationGeneric({
  args: claimArgs,
  returns: importProgressReturns,
  handler: progressMutation(resumeImportBatch),
});

export const completeInternal = internalMutationGeneric({
  args: v.object({ batchKey: v.any() }),
  returns: importProgressReturns,
  handler: progressMutation(completeImportBatch),
});

export const markFailedInternal = internalMutationGeneric({
  args: v.object({ batchKey: v.any(), errorCode: v.any(), errorSummary: v.any() }),
  returns: importProgressReturns,
  handler: progressMutation(markImportBatchFailed),
});

export const readInternal = internalQueryGeneric({
  args: v.object({ batchKey: v.any() }),
  returns: importProgressReturns,
  handler: async (ctx, args) =>
    withTransportErrors(async () =>
      projectImportProgress(
        await readImportBatch(
          ctx as unknown as ImportQueryCtx,
          workOsIdentityResolver,
          args,
        ),
      ),
    ),
});

export const chunkInternal = internalMutationGeneric({
  args: v.object({ batchKey: v.any(), cursor: v.any(), records: v.any() }),
  returns: v.object({
    progress: importProgressReturns,
    rowOutcomes: v.array(
      v.object({
        index: v.number(),
        outcome: v.string(),
        reasonCode: v.optional(v.string()),
      }),
    ),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(async () => {
      const result = await importChunk(
        ctx as unknown as ImportMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      );
      return {
        progress: projectImportProgress(result),
        rowOutcomes: result.rowOutcomes.map((row) => ({
          index: row.index,
          outcome: row.outcome,
          ...(row.outcome === "rejected" ? { reasonCode: row.reasonCode } : {}),
        })),
      };
    }),
});
