import {
  actionGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  mutationGeneric,
  type DataModelFromSchemaDefinition,
  type GenericMutationCtx,
} from "convex/server";
import { v } from "convex/values";
import { AbusePolicyError } from "./abusePolicy";
import {
  CommentCreationError,
  type CommentMutationCtx,
  createHumanComment as createHumanCommentBoundary,
} from "./comments";
import {
  ensureBootstrapAdminGrant,
  grantAdminRole,
  type IdentityMutationContext,
  revokeAdminRole,
  type RoleStoreResult,
} from "./identity";
import {
  deleteWorkOsAccount,
  createWorkOsSignupUrl,
  exchangeWorkOsCode,
  readRuntimeWorkOsConfig,
  createWorkOsGateway,
  refreshWorkOsSession,
  type WorkOsClosureResult,
} from "./workosProvider";
import {
  deriveWorkOsPublicHandle,
  isWorkOsUserId,
  workOsIdentityResolver,
} from "./workosIdentity";
import schema from "./schema";

type WorkOsDataModel = DataModelFromSchemaDefinition<typeof schema>;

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
  handler: async (ctx, args) => {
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
      if (error instanceof AbusePolicyError) {
        return { ok: false, code: error.code };
      }
      throw error;
    }
  },
});

export const grantWorkOsAdmin = actionGeneric({
  args: { subjectId: v.string() },
  returns: roleStoreResult,
  handler: async (ctx, args) => {
    if (!isWorkOsUserId(args.subjectId)) return denied;
    try {
      const config = readRuntimeWorkOsConfig();
      const user = await createWorkOsGateway(config).getUser(args.subjectId);
      if (user.id !== args.subjectId) return denied;
    } catch {
      return denied;
    }
    return ctx.runMutation(grantWorkOsAdminInternal, {
      subjectId: args.subjectId,
      now: Date.now(),
    });
  },
});

export const revokeWorkOsAdmin = mutationGeneric({
  args: { subjectId: v.string() },
  returns: roleStoreResult,
  handler: async (ctx, args) =>
    revokeAdminRole(
      ctx as IdentityMutationContext,
      workOsIdentityResolver,
      args.subjectId,
      Date.now(),
    ),
});

export const bootstrapFirstWorkOsAdmin = internalActionGeneric({
  args: { subjectId: v.string() },
  returns: roleStoreResult,
  handler: async (ctx, args) => {
    if (!isWorkOsUserId(args.subjectId)) return denied;
    try {
      const config = readRuntimeWorkOsConfig();
      const user = await createWorkOsGateway(config).getUser(args.subjectId);
      if (user.id !== args.subjectId) return denied;
    } catch (error) {
      return isWorkOsNotFound(error) ? denied : denied;
    }
    return ctx.runMutation(bootstrapFirstWorkOsAdminInternal, {
      subjectId: args.subjectId,
      now: Date.now(),
    });
  },
});

export const deleteWorkOsAccountForClosure = internalActionGeneric({
  args: { subjectId: v.string() },
  returns: v.object({
    status: v.union(
      v.literal("completed"),
      v.literal("already_closed"),
      v.literal("failed"),
    ),
  }),
  handler: async (_ctx, args): Promise<WorkOsClosureResult> => {
    if (!isWorkOsUserId(args.subjectId)) return { status: "failed" };
    const config = readRuntimeWorkOsConfig();
    return deleteWorkOsAccount(createWorkOsGateway(config), args.subjectId);
  },
});

export const grantWorkOsAdminInternal = internalMutationGeneric({
  args: { subjectId: v.string(), now: v.number() },
  returns: roleStoreResult,
  handler: async (ctx, args): Promise<RoleStoreResult> =>
    grantAdminRole(
      ctx as IdentityMutationContext,
      workOsIdentityResolver,
      args.subjectId,
      args.now,
    ),
});

export const bootstrapFirstWorkOsAdminInternal = internalMutationGeneric({
  args: { subjectId: v.string(), now: v.number() },
  returns: roleStoreResult,
  handler: async (ctx, args): Promise<RoleStoreResult> =>
    ensureBootstrapAdminGrant(
      ctx as IdentityMutationContext,
      args.subjectId,
      args.now,
    ),
});
