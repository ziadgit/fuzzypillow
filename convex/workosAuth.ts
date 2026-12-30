import {
  actionGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
} from "convex/server";
import { v } from "convex/values";
import { AbusePolicyError } from "./abusePolicy";
import {
  closeProviderAccount,
  readProviderClosure,
  recordProviderClosure,
  type ProviderClosureOutcome,
  type ProviderClosureStatus,
} from "./accountClosure";
import {
  CommentCreationError,
  type CommentMutationCtx,
  type CreateCommentResult,
  createHumanComment as createHumanCommentBoundary,
} from "./comments";
import type { CommunityMutationCtx } from "./communityModel";
import {
  bootstrapAvailability,
  ensureBootstrapAdminGrant,
  grantAdminRole,
  type IdentityMutationContext,
  type IdentityReadContext,
  requireAdmin,
  replaceAdminRole,
  revokeAdminRole,
  type AdminReplacementResult,
  type RoleStoreResult,
} from "./identity";
import {
  createWorkOsAccountCloser,
  createWorkOsGateway,
  createWorkOsPkce,
  createWorkOsSignupUrl,
  exchangeWorkOsCode,
  readRuntimeWorkOsConfig,
  refreshWorkOsSession,
  workOsUserExists,
} from "./workosProvider";
import {
  deriveWorkOsPublicHandle,
  workOsIdentityResolver,
} from "./workosIdentity";
import { isWorkOsUserId } from "./workosProtocol";

const denialCode = v.union(
  v.literal("unauthenticated"),
  v.literal("denied"),
  v.literal("account_inactive"),
);

const roleStoreResult = v.union(
  v.object({
    allowed: v.literal(true),
    subjectId: v.string(),
    state: v.union(
      v.literal("inserted"),
      v.literal("existing"),
      v.literal("revoked"),
    ),
    grantId: v.string(),
  }),
  v.object({ allowed: v.literal(false), code: denialCode }),
);

const adminRevocationResult = v.union(
  roleStoreResult,
  v.object({
    allowed: v.literal(false),
    code: v.literal("last_admin"),
    message: v.string(),
  }),
);

const adminReplacementResult = v.union(
  v.object({
    allowed: v.literal(true),
    state: v.literal("replaced"),
    oldSubjectId: v.string(),
    newSubjectId: v.string(),
    oldGrantId: v.string(),
    newGrantId: v.string(),
  }),
  v.object({ allowed: v.literal(false), code: denialCode }),
);

const providerClosureStatus = v.object({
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
});

const commentErrorCode = v.union(
  v.literal("unauthenticated"),
  v.literal("denied"),
  v.literal("account_inactive"),
  v.literal("post_not_available"),
  v.literal("body_invalid"),
  v.literal("author_handle_unavailable"),
  v.literal("request_key_invalid"),
  v.literal("abuse_policy_unconfigured"),
  v.literal("abuse_limit"),
);

const workOsSession = v.object({
  accessToken: v.string(),
  refreshToken: v.string(),
  publicDisplayHandle: v.string(),
});

type CommentMutationErrorCode =
  | CommentCreationError["code"]
  | "abuse_policy_unconfigured"
  | "abuse_limit";

type CommentMutationResult =
  | { ok: true; commentId: CreateCommentResult["commentId"] }
  | { ok: false; code: CommentMutationErrorCode };

type WorkOsBootstrapStatus = "available" | "taken";

const isWorkOsAdminReference = makeFunctionReference<
  "query",
  {},
  boolean
>("workosAuth:isWorkOsAdmin");
const bootstrapStatusReference = makeFunctionReference<
  "query",
  {},
  WorkOsBootstrapStatus
>("workosAuth:bootstrapStatus");
const grantWorkOsAdminReference = makeFunctionReference<
  "mutation",
  { subjectId: string; now: number },
  RoleStoreResult
>("workosAuth:grantWorkOsAdminInternal");
const bootstrapWorkOsAdminReference = makeFunctionReference<
  "mutation",
  { subjectId: string; now: number },
  RoleStoreResult
>("workosAuth:bootstrapFirstWorkOsAdminInternal");
const replaceWorkOsAdminReference = makeFunctionReference<
  "mutation",
  { oldSubjectId: string; newSubjectId: string; now: number },
  AdminReplacementResult
>("workosAuth:replaceWorkOsAdminInternal");
const workOsClosureTargetReference = makeFunctionReference<
  "query",
  { closureId: string; subjectId: string },
  ProviderClosureStatus | null
>("workosAuth:workOsClosureTarget");
const recordWorkOsClosureReference = makeFunctionReference<
  "mutation",
  { closureId: string; subjectId: string; outcome: ProviderClosureOutcome },
  ProviderClosureStatus
>("workosAuth:recordWorkOsClosureInternal");

const denied = { allowed: false, code: "denied" } as const;

export const createWorkOsSignupUrlAction = actionGeneric({
  args: {
    redirectUri: v.string(),
    codeChallenge: v.string(),
    state: v.string(),
  },
  returns: v.string(),
  handler: async (_ctx, args) => {
    const config = readRuntimeWorkOsConfig();
    return createWorkOsSignupUrl(createWorkOsGateway(config), config, args);
  },
});

export const createWorkOsSignInAction = actionGeneric({
  args: {
    redirectUri: v.string(),
  },
  returns: v.object({
    authorizationUrl: v.string(),
    codeVerifier: v.string(),
    state: v.string(),
  }),
  handler: async (_ctx, args) => {
    const config = readRuntimeWorkOsConfig();
    const pkce = await createWorkOsPkce();
    return {
      authorizationUrl: createWorkOsSignupUrl(
        createWorkOsGateway(config),
        config,
        {
          redirectUri: args.redirectUri,
          codeChallenge: pkce.codeChallenge,
          state: pkce.state,
        },
      ),
      codeVerifier: pkce.codeVerifier,
      state: pkce.state,
    };
  },
});

export const exchangeWorkOsSessionAction = actionGeneric({
  args: { code: v.string(), codeVerifier: v.string() },
  returns: workOsSession,
  handler: async (_ctx, args) => {
    const config = readRuntimeWorkOsConfig();
    const session = await exchangeWorkOsCode(
      createWorkOsGateway(config),
      config,
      args,
    );
    return {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      publicDisplayHandle: await deriveWorkOsPublicHandle(session.subjectId),
    };
  },
});

export const refreshWorkOsSessionAction = actionGeneric({
  args: { refreshToken: v.string() },
  returns: workOsSession,
  handler: async (_ctx, args) => {
    const config = readRuntimeWorkOsConfig();
    const session = await refreshWorkOsSession(
      createWorkOsGateway(config),
      config,
      args.refreshToken,
    );
    return {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      publicDisplayHandle: await deriveWorkOsPublicHandle(session.subjectId),
    };
  },
});

export const createHumanComment = mutationGeneric({
  args: {
    postId: v.string(),
    body: v.string(),
    requestKey: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), commentId: v.id("comments") }),
    v.object({ ok: v.literal(false), code: commentErrorCode }),
  ),
  handler: async (ctx, args): Promise<CommentMutationResult> => {
    try {
      const result = await createHumanCommentBoundary(
        ctx as CommentMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      );
      return { ok: true, commentId: result.commentId };
    } catch (error) {
      if (error instanceof CommentCreationError) {
        return { ok: false, code: error.code };
      }
      if (
        error instanceof AbusePolicyError &&
        (error.code === "abuse_policy_unconfigured" ||
          error.code === "abuse_limit")
      ) {
        return { ok: false, code: error.code };
      }
      throw error;
    }
  },
});

/** Internal authorization preflight; the guarded mutation repeats the check. */
export const isWorkOsAdmin = internalQueryGeneric({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) =>
    (await requireAdmin(ctx as unknown as IdentityReadContext, workOsIdentityResolver))
      .allowed,
});

/** Internal bootstrap preflight; the guarded mutation remains authoritative. */
export const bootstrapStatus = internalQueryGeneric({
  args: {},
  returns: v.union(v.literal("available"), v.literal("taken")),
  handler: async (ctx): Promise<WorkOsBootstrapStatus> =>
    bootstrapAvailability(ctx as unknown as IdentityReadContext),
});

export const workOsClosureTarget = internalQueryGeneric({
  args: { closureId: v.id("accountClosures"), subjectId: v.string() },
  returns: v.union(v.null(), providerClosureStatus),
  handler: async (ctx, args): Promise<ProviderClosureStatus | null> =>
    readProviderClosure(
      ctx as unknown as CommunityMutationCtx,
      args.closureId,
      args.subjectId,
    ),
});

export const grantWorkOsAdmin = actionGeneric({
  args: { subjectId: v.string() },
  returns: roleStoreResult,
  handler: async (ctx, args) => {
    if (!(await ctx.runQuery(isWorkOsAdminReference, {}))) return denied;
    if (!isWorkOsUserId(args.subjectId)) return denied;
    try {
      const config = readRuntimeWorkOsConfig();
      if (!(await workOsUserExists(createWorkOsGateway(config), args.subjectId))) {
        return denied;
      }
    } catch {
      return denied;
    }
    return ctx.runMutation(grantWorkOsAdminReference, {
      subjectId: args.subjectId,
      now: Date.now(),
    });
  },
});

export const replaceWorkOsAdmin = actionGeneric({
  args: { oldSubjectId: v.string(), newSubjectId: v.string() },
  returns: adminReplacementResult,
  handler: async (ctx, args) => {
    if (!(await ctx.runQuery(isWorkOsAdminReference, {}))) return denied;
    if (
      !isWorkOsUserId(args.oldSubjectId) ||
      !isWorkOsUserId(args.newSubjectId) ||
      args.oldSubjectId === args.newSubjectId
    ) {
      return denied;
    }
    try {
      const config = readRuntimeWorkOsConfig();
      if (
        !(await workOsUserExists(createWorkOsGateway(config), args.newSubjectId))
      ) {
        return denied;
      }
    } catch {
      return denied;
    }
    return ctx.runMutation(replaceWorkOsAdminReference, {
      oldSubjectId: args.oldSubjectId,
      newSubjectId: args.newSubjectId,
      now: Date.now(),
    });
  },
});

export const revokeWorkOsAdmin = mutationGeneric({
  args: { subjectId: v.string() },
  returns: adminRevocationResult,
  handler: async (ctx, args) =>
    revokeAdminRole(
      ctx as unknown as IdentityMutationContext,
      workOsIdentityResolver,
      args.subjectId,
      Date.now(),
    ),
});

export const bootstrapFirstWorkOsAdmin = internalActionGeneric({
  args: { subjectId: v.string() },
  returns: roleStoreResult,
  handler: async (ctx, args) => {
    if ((await ctx.runQuery(bootstrapStatusReference, {})) !== "available") {
      return denied;
    }
    if (!isWorkOsUserId(args.subjectId)) return denied;
    try {
      const config = readRuntimeWorkOsConfig();
      if (!(await workOsUserExists(createWorkOsGateway(config), args.subjectId))) {
        return denied;
      }
    } catch {
      return denied;
    }
    return ctx.runMutation(bootstrapWorkOsAdminReference, {
      subjectId: args.subjectId,
      now: Date.now(),
    });
  },
});

/** Returns null when the closure id and subject do not name one closure. */
export const deleteWorkOsAccountForClosure = internalActionGeneric({
  args: { closureId: v.id("accountClosures"), subjectId: v.string() },
  returns: v.union(v.null(), providerClosureStatus),
  handler: async (ctx, args): Promise<ProviderClosureStatus | null> =>
    closeProviderAccount(
      {
        read: () => ctx.runQuery(workOsClosureTargetReference, args),
        record: (outcome) =>
          ctx.runMutation(recordWorkOsClosureReference, { ...args, outcome }),
      },
      createWorkOsAccountCloser(() =>
        createWorkOsGateway(readRuntimeWorkOsConfig()),
      ),
      args.subjectId,
    ),
});

export const recordWorkOsClosureInternal = internalMutationGeneric({
  args: {
    closureId: v.id("accountClosures"),
    subjectId: v.string(),
    outcome: v.union(
      v.literal("completed"),
      v.literal("already_closed"),
      v.literal("failed"),
      v.literal("unconfigured"),
      v.literal("unsupported"),
    ),
  },
  returns: providerClosureStatus,
  handler: async (ctx, args): Promise<ProviderClosureStatus> =>
    recordProviderClosure(
      ctx as CommunityMutationCtx,
      args.closureId,
      args.subjectId,
      args.outcome,
      Date.now(),
    ),
});

export const grantWorkOsAdminInternal = internalMutationGeneric({
  args: { subjectId: v.string(), now: v.number() },
  returns: roleStoreResult,
  handler: async (ctx, args): Promise<RoleStoreResult> =>
    grantAdminRole(
      ctx as unknown as IdentityMutationContext,
      workOsIdentityResolver,
      args.subjectId,
      args.now,
    ),
});

export const replaceWorkOsAdminInternal = internalMutationGeneric({
  args: {
    oldSubjectId: v.string(),
    newSubjectId: v.string(),
    now: v.number(),
  },
  returns: adminReplacementResult,
  handler: async (ctx, args): Promise<AdminReplacementResult> =>
    replaceAdminRole(
      ctx as unknown as IdentityMutationContext,
      workOsIdentityResolver,
      args.oldSubjectId,
      args.newSubjectId,
      args.now,
    ),
});

export const bootstrapFirstWorkOsAdminInternal = internalMutationGeneric({
  args: { subjectId: v.string(), now: v.number() },
  returns: roleStoreResult,
  handler: async (ctx, args): Promise<RoleStoreResult> =>
    ensureBootstrapAdminGrant(
      ctx as unknown as IdentityMutationContext,
      args.subjectId,
      args.now,
    ),
});
