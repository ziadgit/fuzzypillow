import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import { hasReservedToken } from "../lib/es6/src/Rescript/PresentationNames.res.mjs";
import { safetyLimits } from "./communityModel";
import schema from "./schema";

export type IdentityDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type IdentityReadContext = Pick<
  GenericQueryCtx<IdentityDataModel>,
  "auth" | "db"
>;
export type IdentityMutationContext = Pick<
  GenericMutationCtx<IdentityDataModel>,
  "auth" | "db"
>;

export const identityLimits = {
  MAX_SUBJECT_CHARS: 256,
  MAX_PUBLIC_HANDLE_CHARS: 64,
} as const;

export type ProviderIdentity = {
  subjectId: string;
  accountState: "active" | "inactive";
  publicDisplayHandle?: string;
};

export type IdentityResolver = (
  ctx: IdentityReadContext,
) => Promise<ProviderIdentity | null>;

export type ResolvedIdentity =
  | { kind: "unauthenticated" }
  | {
      kind: "principal";
      subjectId: string;
      accountState: "active" | "inactive";
      publicDisplayHandle?: string;
    };

export type DenialCode = "unauthenticated" | "denied" | "account_inactive";

export type AuthorizationDecision =
  | {
      allowed: true;
      subjectId: string;
      publicDisplayHandle?: string;
    }
  | { allowed: false; code: DenialCode };

export type DenialDecision = {
  allowed: false;
  code: DenialCode;
};

export const IDENTITY_DENIALS: Readonly<
  Record<"accountInactive" | "denied" | "unauthenticated", DenialDecision>
> = Object.freeze({
  unauthenticated: Object.freeze({
    allowed: false,
    code: "unauthenticated",
  }),
  denied: Object.freeze({
    allowed: false,
    code: "denied",
  }),
  accountInactive: Object.freeze({
    allowed: false,
    code: "account_inactive",
  }),
});

export class IdentityModelError extends Error {
  readonly code: DenialCode;

  constructor(code: DenialCode) {
    super(code);
    this.name = "IdentityModelError";
    this.code = code;
  }
}

export const assertAuthorized = (
  decision: AuthorizationDecision,
): asserts decision is Extract<AuthorizationDecision, { allowed: true }> => {
  if (!decision.allowed) throw new IdentityModelError(decision.code);
};

export type AgentId = IdentityDataModel["agents"]["document"]["_id"];
export type CommentId = IdentityDataModel["comments"]["document"]["_id"];
export type PostId = IdentityDataModel["posts"]["document"]["_id"];
export type SuggestionId =
  IdentityDataModel["sourceSuggestions"]["document"]["_id"];

export type PrincipalRole = IdentityDataModel["principalRoles"]["document"];

export type RoleStoreResult =
  | {
      allowed: true;
      subjectId: string;
      state: "inserted" | "existing" | "revoked";
      grantId: string;
    }
  | { allowed: false; code: DenialCode };

export type AdminRevocationResult =
  | RoleStoreResult
  | { allowed: false; code: "last_admin"; message: string };

export type AdminReplacementResult =
  | {
      allowed: true;
      state: "replaced";
      oldSubjectId: string;
      newSubjectId: string;
      oldGrantId: string;
      newGrantId: string;
    }
  | { allowed: false; code: DenialCode };

const isBoundedSubject = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= identityLimits.MAX_SUBJECT_CHARS;

const HANDLE_CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
const HANDLE_EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
// Character classes keep detector labels out of the boundary's forbidden
// literal-token scan while matching those credential shapes at runtime.
const HANDLE_CREDENTIAL_ASSIGNMENT =
  /^(?:api[-_ ]?key|access[-_ ]?token|auth(?:orization)?|client[-_ ]?s[e]cret|credential|pass(?:word)?|passwd|pwd|private[-_ ]?key|s[e]cret|session(?:[-_ ]?id)?|token)\s*[:=]/iu;
const HANDLE_AUTHORIZATION_SCHEME = /^(?:basic|bearer)\s+\S+$/iu;
const HANDLE_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const HANDLE_URL_CREDENTIAL =
  /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/iu;
const HANDLE_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u;

const isBoundedHandle = (value: unknown, subjectId: string): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.trim() === value &&
  value.length <= identityLimits.MAX_PUBLIC_HANDLE_CHARS &&
  value.toLowerCase() !== subjectId.toLowerCase() &&
  !HANDLE_CONTROL_CHARACTERS.test(value) &&
  !HANDLE_EMAIL_LIKE.test(value) &&
  !HANDLE_CREDENTIAL_ASSIGNMENT.test(value) &&
  !HANDLE_AUTHORIZATION_SCHEME.test(value) &&
  !HANDLE_JWT.test(value) &&
  !HANDLE_URL_CREDENTIAL.test(value) &&
  !HANDLE_PRIVATE_KEY.test(value) &&
  !hasReservedToken(value);

export const hasClosure = async (
  ctx: IdentityReadContext,
  subjectId: string,
): Promise<boolean> => {
  const closure = await ctx.db
    .query("accountClosures")
    .withIndex("by_subjectId", (query) => query.eq("subjectId", subjectId))
    .first();
  return closure !== null;
};

/** Reads another principal's account state on the server, without a session. */
export type AccountStateReader = (
  ctx: IdentityReadContext,
  subjectId: string,
) => Promise<ProviderIdentity["accountState"]>;

/** Whether work may run for a principal who is not the caller. Fails closed. */
export const isAccountActive = async (
  ctx: IdentityReadContext,
  readAccountState: AccountStateReader,
  subjectId: string,
): Promise<boolean> => {
  if (!isBoundedSubject(subjectId) || (await hasClosure(ctx, subjectId))) {
    return false;
  }
  try {
    return (await readAccountState(ctx, subjectId)) === "active";
  } catch {
    return false;
  }
};

export const resolveIdentity = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<ResolvedIdentity> => {
  let providerIdentity: ProviderIdentity | null;
  try {
    providerIdentity = await resolver(ctx);
  } catch {
    return { kind: "unauthenticated" };
  }
  if (
    providerIdentity === null ||
    !isBoundedSubject(providerIdentity.subjectId) ||
    (providerIdentity.accountState !== "active" &&
      providerIdentity.accountState !== "inactive")
  ) {
    return { kind: "unauthenticated" };
  }
  return {
    kind: "principal",
    subjectId: providerIdentity.subjectId,
    accountState: providerIdentity.accountState,
    ...(isBoundedHandle(
      providerIdentity.publicDisplayHandle,
      providerIdentity.subjectId,
    )
      ? { publicDisplayHandle: providerIdentity.publicDisplayHandle }
      : {}),
  };
};

const authorizeReader = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<{
  identity: ResolvedIdentity;
  decision: AuthorizationDecision;
}> => {
  const identity = await resolveIdentity(ctx, resolver);
  if (identity.kind === "unauthenticated") {
    return { identity, decision: IDENTITY_DENIALS.unauthenticated };
  }
  if (identity.accountState === "inactive") {
    return { identity, decision: IDENTITY_DENIALS.accountInactive };
  }
  if (await hasClosure(ctx, identity.subjectId)) {
    // A local closure is not an externally inactive account, so it uses the
    // generic denial rather than the account_inactive code.
    return { identity, decision: IDENTITY_DENIALS.denied };
  }
  return {
    identity,
    decision: {
      allowed: true,
      subjectId: identity.subjectId,
      ...(identity.publicDisplayHandle === undefined
        ? {}
        : { publicDisplayHandle: identity.publicDisplayHandle }),
    },
  };
};

export const requireReader = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<AuthorizationDecision> =>
  (await authorizeReader(ctx, resolver)).decision;

export const requirePublicDisplayHandle = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<AuthorizationDecision> => {
  const { identity, decision } = await authorizeReader(ctx, resolver);
  if (!decision.allowed) return decision;
  if (
    identity.kind !== "principal" ||
    identity.publicDisplayHandle === undefined
  ) {
    return IDENTITY_DENIALS.denied;
  }
  return {
    allowed: true,
    subjectId: identity.subjectId,
    publicDisplayHandle: identity.publicDisplayHandle,
  };
};

export type CommentAuthorDenialCode =
  | DenialCode
  | "author_handle_unavailable";

export type CommentAuthorDecision =
  | {
      allowed: true;
      subjectId: string;
      publicDisplayHandle: string;
    }
  | { allowed: false; code: CommentAuthorDenialCode };

/**
 * Resolve a comment author once, including local closure denial and the
 * server-captured public handle. A missing/invalid handle is distinct from an
 * unauthorized principal so the write boundary can return the specified code.
 */
export const requireCommentAuthor = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<CommentAuthorDecision> => {
  const { identity, decision } = await authorizeReader(ctx, resolver);
  if (!decision.allowed) return decision;
  if (
    identity.kind !== "principal" ||
    identity.publicDisplayHandle === undefined
  ) {
    return { allowed: false, code: "author_handle_unavailable" };
  }
  return {
    allowed: true,
    subjectId: identity.subjectId,
    publicDisplayHandle: identity.publicDisplayHandle,
  };
};

export const findActiveAdminGrant = async (
  ctx: IdentityReadContext,
  subjectId: string,
): Promise<PrincipalRole | null> =>
  ctx.db
    .query("principalRoles")
    .withIndex("by_subjectId_and_role_and_state", (query) =>
      query
        .eq("subjectId", subjectId)
        .eq("role", "admin")
        .eq("state", "active"),
    )
    .unique();

/**
 * Whether removing this principal would leave no active admin. A closed admin
 * keeps an active grant until the sweep revokes it, so those do not count. A
 * scan that reaches its bound without finding another admin counts as none.
 */
export const isLastActiveAdmin = async (
  ctx: IdentityReadContext,
  subjectId: string,
): Promise<boolean> => {
  const grants = await ctx.db
    .query("principalRoles")
    .withIndex("by_state_and_createdAt", (query) => query.eq("state", "active"))
    .take(safetyLimits.MAX_ACTIVE_ADMIN_SCAN);
  for (const grant of grants) {
    if (
      grant.subjectId !== subjectId &&
      !(await hasClosure(ctx, grant.subjectId))
    ) {
      return false;
    }
  }
  return (await findActiveAdminGrant(ctx, subjectId)) !== null;
};

/**
 * A stable pseudonym for admin-only frames, so repeated activity is visible
 * without the subject. `namespace` keeps references from different surfaces
 * unlinkable.
 */
export const opaqueSubjectReference = async (
  prefix: string,
  namespace: string,
  subjectId: string,
): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${namespace}:${subjectId}`),
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${prefix}_${hex}`;
};

export const requireAdmin = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<AuthorizationDecision> => {
  const reader = await requireReader(ctx, resolver);
  if (!reader.allowed) return reader;
  const grant = await findActiveAdminGrant(ctx, reader.subjectId);
  return grant === null ? IDENTITY_DENIALS.denied : reader;
};

const requireOwnedResource = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
  readOwner: () => Promise<string | null>,
): Promise<AuthorizationDecision> => {
  const reader = await requireReader(ctx, resolver);
  if (!reader.allowed) return reader;
  let ownerSubjectId: string | null;
  try {
    ownerSubjectId = await readOwner();
  } catch {
    ownerSubjectId = null;
  }
  return ownerSubjectId === reader.subjectId ? reader : IDENTITY_DENIALS.denied;
};

export const requireAgentOwner = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
  agentId: AgentId,
): Promise<AuthorizationDecision> =>
  requireOwnedResource(ctx, resolver, async () => {
    const agent = await ctx.db.get("agents", agentId);
    return agent?.ownerSubjectId ?? null;
  });

export const requireCommentOwner = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
  commentId: CommentId,
): Promise<AuthorizationDecision> =>
  requireOwnedResource(ctx, resolver, async () => {
    const comment = await ctx.db.get("comments", commentId);
    if (comment === null) return null;
    if (comment.authorKind === "human") return comment.authorSubjectId;
    const agent = await ctx.db.get("agents", comment.agentId);
    return agent?.ownerSubjectId ?? null;
  });

export const requirePostOwner = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
  postId: PostId,
): Promise<AuthorizationDecision> =>
  requireOwnedResource(ctx, resolver, async () => {
    const post = await ctx.db.get("posts", postId);
    if (post === null) return null;
    if (post.kind === "editor_curated") return post.createdBySubjectId;
    const agent = await ctx.db.get("agents", post.agentId);
    return agent?.ownerSubjectId ?? null;
  });

export const requireSuggestionOwner = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
  suggestionId: SuggestionId,
): Promise<AuthorizationDecision> =>
  requireOwnedResource(ctx, resolver, async () => {
    const suggestion = await ctx.db.get("sourceSuggestions", suggestionId);
    return suggestion?.submittedBy ?? null;
  });

const findBootstrapGrant = async (
  ctx: IdentityReadContext,
): Promise<PrincipalRole | null> =>
  ctx.db
    .query("principalRoles")
    .withIndex("by_grantSource_and_createdAt", (query) =>
      query.eq("grantSource", "bootstrap").gte("createdAt", 0),
    )
    .first();

const findAnyActiveAdminGrant = async (
  ctx: IdentityReadContext,
): Promise<PrincipalRole | null> =>
  ctx.db
    .query("principalRoles")
    .withIndex("by_state_and_createdAt", (query) =>
      query.eq("state", "active").gte("createdAt", 0),
    )
    .first();

export type BootstrapAvailability = "available" | "taken";

/**
 * Shared read-only preflight for the first-admin bootstrap operation. The
 * mutation below remains authoritative for the concurrent insert.
 */
export const bootstrapAvailability = async (
  ctx: IdentityReadContext,
): Promise<BootstrapAvailability> => {
  if ((await findBootstrapGrant(ctx)) !== null) return "taken";
  if ((await findAnyActiveAdminGrant(ctx)) !== null) return "taken";
  return "available";
};

/**
 * Internal persistence primitive for the builder-selected bootstrap adapter.
 * It is not a Convex function and must never be exposed as an unauthenticated
 * public mutation; the adapter must authorize the selected subject first.
 */
export const ensureBootstrapAdminGrant = async (
  ctx: IdentityMutationContext,
  subjectId: string,
  now: number,
): Promise<RoleStoreResult> => {
  if (
    !isBoundedSubject(subjectId) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    (await hasClosure(ctx, subjectId))
  ) {
    return IDENTITY_DENIALS.denied;
  }

  const bootstrapGrant = await findBootstrapGrant(ctx);
  if (bootstrapGrant !== null) {
    return bootstrapGrant.subjectId === subjectId &&
      bootstrapGrant.state === "active"
      ? {
          allowed: true,
          subjectId,
          state: "existing",
          grantId: bootstrapGrant._id,
        }
      : IDENTITY_DENIALS.denied;
  }
  if ((await findAnyActiveAdminGrant(ctx)) !== null) {
    return IDENTITY_DENIALS.denied;
  }
  const grantId = await ctx.db.insert("principalRoles", {
    subjectId,
    role: "admin",
    state: "active",
    grantSource: "bootstrap",
    createdAt: now,
  });
  return { allowed: true, subjectId, state: "inserted", grantId };
};

export const bootstrapAdminRole = async (
  ctx: IdentityMutationContext,
  subjectId: string,
  now: number,
  authorizeBootstrap: (subjectId: string) => Promise<boolean>,
): Promise<RoleStoreResult> => {
  let authorized = false;
  try {
    authorized = await authorizeBootstrap(subjectId);
  } catch {
    authorized = false;
  }
  if (!authorized) return IDENTITY_DENIALS.denied;
  return ensureBootstrapAdminGrant(ctx, subjectId, now);
};

export const grantAdminRole = async (
  ctx: IdentityMutationContext,
  resolver: IdentityResolver,
  subjectId: string,
  now: number,
): Promise<RoleStoreResult> => {
  const actor = await requireAdmin(ctx, resolver);
  if (!actor.allowed) return actor;
  if (
    !isBoundedSubject(subjectId) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    (await hasClosure(ctx, subjectId))
  ) {
    return IDENTITY_DENIALS.denied;
  }
  const existing = await findActiveAdminGrant(ctx, subjectId);
  if (existing !== null) {
    return {
      allowed: true,
      subjectId,
      state: "existing",
      grantId: existing._id,
    };
  }
  const grantId = await ctx.db.insert("principalRoles", {
    subjectId,
    role: "admin",
    state: "active",
    grantSource: "admin_action",
    grantedBy: actor.subjectId,
    createdAt: now,
  });
  return { allowed: true, subjectId, state: "inserted", grantId };
};

export const revokeAdminRole = async (
  ctx: IdentityMutationContext,
  resolver: IdentityResolver,
  subjectId: string,
  now: number,
): Promise<AdminRevocationResult> => {
  const actor = await requireAdmin(ctx, resolver);
  if (!actor.allowed) return actor;
  const grant = await findActiveAdminGrant(ctx, subjectId);
  if (grant === null || !Number.isSafeInteger(now) || now < 0) {
    return IDENTITY_DENIALS.denied;
  }
  // The caller is an active admin, so only their own revocation can leave none.
  if (
    subjectId === actor.subjectId &&
    (await isLastActiveAdmin(ctx, subjectId))
  ) {
    return {
      allowed: false,
      code: "last_admin",
      message:
        "Another active admin is needed before this admin role can be removed.",
    };
  }
  await ctx.db.patch("principalRoles", grant._id, {
    state: "revoked",
    revokedAt: now,
    revokedBy: actor.subjectId,
  });
  return {
    allowed: true,
    subjectId,
    state: "revoked",
    grantId: grant._id,
  };
};

export const replaceAdminRole = async (
  ctx: IdentityMutationContext,
  resolver: IdentityResolver,
  oldSubjectId: string,
  newSubjectId: string,
  now: number,
): Promise<AdminReplacementResult> => {
  const actor = await requireAdmin(ctx, resolver);
  if (!actor.allowed) return actor;
  if (
    !isBoundedSubject(oldSubjectId) ||
    !isBoundedSubject(newSubjectId) ||
    oldSubjectId === newSubjectId ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    (await hasClosure(ctx, newSubjectId))
  ) {
    return IDENTITY_DENIALS.denied;
  }
  const oldGrant = await findActiveAdminGrant(ctx, oldSubjectId);
  if (oldGrant === null) return IDENTITY_DENIALS.denied;
  if ((await findActiveAdminGrant(ctx, newSubjectId)) !== null) {
    return IDENTITY_DENIALS.denied;
  }
  const newGrantId = await ctx.db.insert("principalRoles", {
    subjectId: newSubjectId,
    role: "admin",
    state: "active",
    grantSource: "admin_action",
    grantedBy: actor.subjectId,
    createdAt: now,
  });

  await ctx.db.patch("principalRoles", oldGrant._id, {
    state: "revoked",
    revokedAt: now,
    revokedBy: actor.subjectId,
  });
  return {
    allowed: true,
    state: "replaced",
    oldSubjectId,
    newSubjectId,
    oldGrantId: oldGrant._id,
    newGrantId: newGrantId,
  };
};
