import {
  actionGeneric,
  internalMutationGeneric,
  makeFunctionReference,
  type GenericActionCtx,
  type GenericDataModel,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  AccountClosureError,
  requestAccountClosure,
  resumeAccountClosure,
  sweepAccountClosure,
  type AccountClosureRequestResult,
  type AccountRemovalCounts,
  type AccountSweepResult,
  type ProviderClosureStatus,
} from "./accountClosure";
import type { CommunityMutationCtx } from "./communityModel";
import { workOsIdentityResolver } from "./workosIdentity";

type ActionCtx = GenericActionCtx<GenericDataModel>;

export type RequestAccountDeletionResult = ProviderClosureStatus &
  AccountRemovalCounts;

type ChunkResult = Pick<
  AccountSweepResult,
  "closureId" | "subjectId" | "state" | "identityClosure" | "removed"
>;

const closureStatus = {
  state: v.union(
    v.literal("closure_requested"),
    v.literal("content_swept"),
    v.literal("closed"),
  ),
  identityClosure: v.union(
    v.literal("pending"),
    v.literal("completed"),
    v.literal("unsupported"),
  ),
};
const removalCounts = {
  sweptComments: v.number(),
  removedPosts: v.number(),
  deletedAgents: v.number(),
  suggestionsWithdrawn: v.number(),
};
const deletionResult = v.object({ ...closureStatus, ...removalCounts });
const chunkResult = v.object({
  closureId: v.id("accountClosures"),
  subjectId: v.string(),
  ...closureStatus,
  removed: v.object(removalCounts),
});

const recordRequestReference = makeFunctionReference<
  "mutation",
  {},
  AccountClosureRequestResult
>("accountClosureBrowser:recordRequestInternal");
const sweepChunkReference = makeFunctionReference<
  "mutation",
  { subjectId: string },
  ChunkResult
>("accountClosureBrowser:sweepChunkInternal");
const resumeChunkReference = makeFunctionReference<
  "mutation",
  { subjectId: unknown },
  ChunkResult
>("accountClosureBrowser:resumeChunkInternal");
const deleteProviderAccountReference = makeFunctionReference<
  "action",
  { closureId: string; subjectId: string },
  ProviderClosureStatus | null
>("workosAuth:deleteWorkOsAccountForClosure");

const toChunkResult = ({
  closureId,
  subjectId,
  state,
  identityClosure,
  removed,
}: AccountSweepResult): ChunkResult => ({
  closureId,
  subjectId,
  state,
  identityClosure,
  removed,
});

/** Run one chunk, then the provider deletion once no content is left. */
const advanceClosure = async (
  ctx: ActionCtx,
  runChunk: () => Promise<ChunkResult>,
): Promise<RequestAccountDeletionResult> => {
  let chunk: ChunkResult;
  try {
    chunk = await runChunk();
  } catch (error) {
    if (error instanceof ConvexError) throw error;
    throw new AccountClosureError(
      "sweep_failed",
      "account content removal is unfinished",
    );
  }
  const { closureId, subjectId, state, identityClosure, removed } = chunk;
  let status: ProviderClosureStatus = { state, identityClosure };
  if (state === "content_swept" && identityClosure === "pending") {
    try {
      status =
        (await ctx.runAction(deleteProviderAccountReference, {
          closureId,
          subjectId,
        })) ?? status;
    } catch {
      // Nothing was recorded, so the provider closure is still pending.
    }
  }
  return { ...status, ...removed };
};

/**
 * Request deletion of the caller's own account, or continue it. The request is
 * committed before the first chunk, so a failed chunk never reopens writes.
 */
export const requestAccountDeletion = actionGeneric({
  args: {},
  returns: deletionResult,
  handler: async (ctx): Promise<RequestAccountDeletionResult> => {
    const { subjectId } = await ctx.runMutation(recordRequestReference, {});
    return advanceClosure(ctx, () =>
      ctx.runMutation(sweepChunkReference, { subjectId }),
    );
  },
});

/** Continue another principal's unfinished deletion as an active admin. */
export const resumeAccountDeletion = actionGeneric({
  // `any` lets authorization run before the domain helper validates the value.
  args: { subjectId: v.any() },
  returns: deletionResult,
  handler: async (ctx, args): Promise<RequestAccountDeletionResult> =>
    advanceClosure(ctx, () =>
      ctx.runMutation(resumeChunkReference, { subjectId: args.subjectId }),
    ),
});

export const recordRequestInternal = internalMutationGeneric({
  args: {},
  returns: v.object({ subjectId: v.string(), ...closureStatus }),
  handler: async (ctx): Promise<AccountClosureRequestResult> =>
    requestAccountClosure(
      ctx as unknown as CommunityMutationCtx,
      workOsIdentityResolver,
      Date.now(),
    ),
});

export const sweepChunkInternal = internalMutationGeneric({
  args: { subjectId: v.string() },
  returns: chunkResult,
  handler: async (ctx, args): Promise<ChunkResult> =>
    toChunkResult(
      await sweepAccountClosure(
        ctx as unknown as CommunityMutationCtx,
        args.subjectId,
        Date.now(),
      ),
    ),
});

export const resumeChunkInternal = internalMutationGeneric({
  args: { subjectId: v.any() },
  returns: chunkResult,
  handler: async (ctx, args): Promise<ChunkResult> =>
    toChunkResult(
      await resumeAccountClosure(
        ctx as unknown as CommunityMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});
