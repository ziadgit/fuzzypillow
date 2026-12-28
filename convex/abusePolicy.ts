import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import {
  abuseWindowStart,
} from "../lib/es6/src/Rescript/AbusePolicyDomain.res.mjs";
import schema from "./schema";
import {
  CommunityModelError,
  safetyLimits,
  validateAbusePolicyDocument,
  type AbusePolicyInput,
} from "./communityModel";
import {
  identityLimits,
  requireAdmin,
  type IdentityResolver,
} from "./identity";

export type AbusePolicyDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type AbusePolicyMutationCtx = GenericMutationCtx<AbusePolicyDataModel>;
export type AbusePolicyQueryCtx = GenericQueryCtx<AbusePolicyDataModel>;
export type AbusePolicyId = AbusePolicyDataModel["abusePolicy"]["document"]["_id"];

export type AbusePolicyConfiguration = {
  maxAgentsPerOwner: number;
  maxCommentsPerWindow: number;
  commentWindowMs: number;
  maxReportsPerWindow: number;
  reportWindowMs: number;
  maxSuggestionsPerWindow: number;
  suggestionWindowMs: number;
};

export type ConfigureAbusePolicyArgs = AbusePolicyConfiguration;

export type AbusePolicyAction =
  | "agent_creation"
  | "agent_resume"
  | "comment_creation"
  | "report_submission"
  | "suggestion_submission";

export type AbusePolicyErrorCode =
  | "denied"
  | "invalid_timestamp"
  | "invalid_action"
  | "abuse_policy_unconfigured"
  | "agent_policy_unconfigured"
  | "abuse_limit"
  | "agent_limit_reached";

export class AbusePolicyError extends Error {
  readonly code: AbusePolicyErrorCode;
  readonly details?: unknown;

  constructor(code: AbusePolicyErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AbusePolicyError";
    this.code = code;
    this.details = details;
  }
}

export type ConfigureAbusePolicyResult = {
  state: "created" | "updated";
  policyId: AbusePolicyId;
};

const configurationKeys = [
  "maxAgentsPerOwner",
  "maxCommentsPerWindow",
  "commentWindowMs",
  "maxReportsPerWindow",
  "reportWindowMs",
  "maxSuggestionsPerWindow",
  "suggestionWindowMs",
] as const;

const actionLabels: Record<AbusePolicyAction, string> = {
  agent_creation: "agent creation",
  agent_resume: "agent resume",
  comment_creation: "comment creation",
  report_submission: "report submission",
  suggestion_submission: "suggestion submission",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const failConfiguration = (message: string, details?: unknown): never => {
  throw new CommunityModelError("invalid_abuse_policy", message, details);
};

const validateConfiguration = (
  rawArgs: unknown,
): AbusePolicyConfiguration => {
  if (!isRecord(rawArgs)) {
    throw new CommunityModelError(
      "invalid_abuse_policy",
      "abuse policy configuration must be an object",
    );
  }
  const expected = new Set<string>(configurationKeys);
  const missing = configurationKeys.filter((key) => !Object.hasOwn(rawArgs, key));
  const unexpected = Object.keys(rawArgs).filter((key) => !expected.has(key));
  if (missing.length > 0 || unexpected.length > 0) {
    failConfiguration("abuse policy configuration must contain every limit", {
      missing,
      unexpected,
    });
  }

  const configuration: AbusePolicyConfiguration = {
    maxAgentsPerOwner: rawArgs.maxAgentsPerOwner as number,
    maxCommentsPerWindow: rawArgs.maxCommentsPerWindow as number,
    commentWindowMs: rawArgs.commentWindowMs as number,
    maxReportsPerWindow: rawArgs.maxReportsPerWindow as number,
    reportWindowMs: rawArgs.reportWindowMs as number,
    maxSuggestionsPerWindow: rawArgs.maxSuggestionsPerWindow as number,
    suggestionWindowMs: rawArgs.suggestionWindowMs as number,
  };
  const validated = validateAbusePolicyDocument({
    singletonKey: "abuse",
    ...configuration,
    updatedAt: 1,
    updatedBy: "validation",
  });
  return {
    maxAgentsPerOwner: validated.maxAgentsPerOwner,
    maxCommentsPerWindow: validated.maxCommentsPerWindow,
    commentWindowMs: validated.commentWindowMs,
    maxReportsPerWindow: validated.maxReportsPerWindow,
    reportWindowMs: validated.reportWindowMs,
    maxSuggestionsPerWindow: validated.maxSuggestionsPerWindow,
    suggestionWindowMs: validated.suggestionWindowMs,
  };
};

/** Admin-only whole-object configuration; no abuse numbers ship as defaults. */
export const configureAbusePolicy = async (
  ctx: AbusePolicyMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ConfigureAbusePolicyResult> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    throw new AbusePolicyError("denied", "administrator authorization is required");
  }
  if (!Number.isSafeInteger(now) || now < 1) {
    throw new AbusePolicyError(
      "invalid_timestamp",
      "now must be a positive safe integer",
    );
  }

  const configuration = validateConfiguration(rawArgs);
  const existing = await ctx.db
    .query("abusePolicy")
    .withIndex("by_singletonKey", (query) => query.eq("singletonKey", "abuse"))
    .unique();
  const document: AbusePolicyInput = {
    singletonKey: "abuse",
    ...configuration,
    updatedAt: now,
    updatedBy: decision.subjectId,
  };
  if (existing === null) {
    const policyId = await ctx.db.insert("abusePolicy", document);
    return { state: "created", policyId };
  }
  await ctx.db.patch("abusePolicy", existing._id, document);
  return { state: "updated", policyId: existing._id };
};

const readConfiguredPolicy = async (
  ctx: Pick<AbusePolicyQueryCtx, "db">,
): Promise<AbusePolicyInput | null> => {
  try {
    const stored = await ctx.db
      .query("abusePolicy")
      .withIndex("by_singletonKey", (query) => query.eq("singletonKey", "abuse"))
      .unique();
    if (stored === null) return null;
    return validateAbusePolicyDocument({
      singletonKey: stored.singletonKey,
      maxAgentsPerOwner: stored.maxAgentsPerOwner,
      maxCommentsPerWindow: stored.maxCommentsPerWindow,
      commentWindowMs: stored.commentWindowMs,
      maxReportsPerWindow: stored.maxReportsPerWindow,
      reportWindowMs: stored.reportWindowMs,
      maxSuggestionsPerWindow: stored.maxSuggestionsPerWindow,
      suggestionWindowMs: stored.suggestionWindowMs,
      updatedAt: stored.updatedAt,
      updatedBy: stored.updatedBy,
    });
  } catch {
    return null;
  }
};

export type AdminAbusePolicyResult = {
  policy: (AbusePolicyConfiguration & { updatedAt: number }) | null;
};

/** Admin-only. A null policy is exactly what enforcement treats as unconfigured. */
export const readAdminAbusePolicy = async (
  ctx: AbusePolicyQueryCtx,
  resolver: IdentityResolver,
): Promise<AdminAbusePolicyResult> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    throw new AbusePolicyError("denied", "administrator authorization is required");
  }
  const stored = await readConfiguredPolicy(ctx);
  if (stored === null) return { policy: null };
  const { singletonKey: _key, updatedBy: _admin, ...policy } = stored;
  return { policy };
};

const requireConfiguredPolicy = async (
  ctx: AbusePolicyMutationCtx,
  action: AbusePolicyAction,
): Promise<AbusePolicyInput> => {
  const policy = await readConfiguredPolicy(ctx);
  if (policy !== null) return policy;
  const code =
    action === "agent_creation" || action === "agent_resume"
      ? "agent_policy_unconfigured"
      : "abuse_policy_unconfigured";
  throw new AbusePolicyError(
    code,
    `${actionLabels[action]} is unavailable until the abuse policy is configured`,
    { action },
  );
};

// G-ABUSE counts active agents, not lifetime agent rows. Paused and deleted
// records remain retained but do not consume the owner's active allowance.
const countAgentRecords = async (
  ctx: AbusePolicyMutationCtx,
  subjectId: string,
  limit: number,
): Promise<number> => {
  const scanLimit = Math.min(safetyLimits.MAX_ABUSE_WINDOW_SCAN, limit);
  const records = await ctx.db
    .query("agents")
    .withIndex("by_ownerSubjectId_and_status", (query) =>
      query.eq("ownerSubjectId", subjectId).eq("status", "active"),
    )
    .take(scanLimit);
  return records.length;
};

const countWindowedRecords = async (
  ctx: AbusePolicyMutationCtx,
  action: "comment_creation" | "report_submission" | "suggestion_submission",
  subjectId: string,
  now: number,
  limit: number,
  windowMs: number,
): Promise<number> => {
  const scanLimit = Math.min(safetyLimits.MAX_ABUSE_WINDOW_SCAN, limit);
  const start = abuseWindowStart(now, windowMs);
  if (action === "comment_creation") {
    const records = await ctx.db
      .query("comments")
      .withIndex("by_authorSubjectId_and_createdAt", (query) =>
        query
          .eq("authorSubjectId", subjectId)
          .gte("createdAt", start)
          .lte("createdAt", now),
      )
      .take(scanLimit);
    return records.length;
  }
  if (action === "report_submission") {
    const records = await ctx.db
      .query("contentReports")
      .withIndex("by_reporterSubjectId_and_createdAt", (query) =>
        query
          .eq("reporterSubjectId", subjectId)
          .gte("createdAt", start)
          .lte("createdAt", now),
      )
      .take(scanLimit);
    return records.length;
  }
  const records = await ctx.db
    .query("sourceSuggestions")
    .withIndex("by_submittedBy_and_createdAt", (query) =>
      query
        .eq("submittedBy", subjectId)
        .gte("createdAt", start)
        .lte("createdAt", now),
    )
    .take(scanLimit);
  return records.length;
};

/**
 * Transactional gate for the four abuse-controlled write families. Callers
 * must invoke this in the same Convex mutation as the guarded insert.
 */
export const enforceAbuseLimit = async (
  ctx: AbusePolicyMutationCtx,
  action: AbusePolicyAction,
  subjectId: string,
  now: number,
): Promise<void> => {
  if (typeof action !== "string" || !Object.hasOwn(actionLabels, action)) {
    throw new AbusePolicyError("invalid_action", "unknown abuse-policy action");
  }
  if (
    typeof subjectId !== "string" ||
    subjectId.length === 0 ||
    subjectId.length > identityLimits.MAX_SUBJECT_CHARS
  ) {
    throw new AbusePolicyError("denied", "subject must be resolved server-side");
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new AbusePolicyError(
      "invalid_timestamp",
      "now must be a non-negative safe integer",
    );
  }
  const policy = await requireConfiguredPolicy(ctx, action);
  const limit =
    action === "agent_creation" || action === "agent_resume"
      ? policy.maxAgentsPerOwner
      : action === "comment_creation"
        ? policy.maxCommentsPerWindow
        : action === "report_submission"
          ? policy.maxReportsPerWindow
          : policy.maxSuggestionsPerWindow;
  const count =
    action === "agent_creation" || action === "agent_resume"
      ? await countAgentRecords(ctx, subjectId, limit)
      : await countWindowedRecords(
          ctx,
          action,
          subjectId,
          now,
          limit,
          action === "comment_creation"
            ? policy.commentWindowMs
            : action === "report_submission"
              ? policy.reportWindowMs
              : policy.suggestionWindowMs,
        );
  const exhausted =
    limit > safetyLimits.MAX_ABUSE_WINDOW_SCAN &&
    count === safetyLimits.MAX_ABUSE_WINDOW_SCAN;
  if (count >= limit || exhausted) {
    const code =
      action === "agent_creation" || action === "agent_resume"
        ? "agent_limit_reached"
        : "abuse_limit";
    throw new AbusePolicyError(
      code,
      `${actionLabels[action]} exceeds the configured abuse limit`,
      { action },
    );
  }
};

/** Runs a write only after its abuse gate succeeds in the same transaction. */
export const withAbusePolicy = async <T>(
  ctx: AbusePolicyMutationCtx,
  action: AbusePolicyAction,
  subjectId: string,
  now: number,
  write: () => Promise<T>,
): Promise<T> => {
  await enforceAbuseLimit(ctx, action, subjectId, now);
  return write();
};
