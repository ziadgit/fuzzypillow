import { ConvexError } from "convex/values";
import { closeAgent } from "./agentMutations";
import {
  ensureAccountClosureRecord,
  safetyLimits,
  type CommunityMutationCtx,
} from "./communityModel";
import {
  tombstoneComment,
  tombstonePost,
  type ContentDeletionResult,
} from "./contentDeletion";
import {
  IDENTITY_DENIALS,
  findActiveAdminGrant,
  hasClosure,
  identityLimits,
  requireAdmin,
  resolveIdentity,
  type DenialCode,
  type IdentityDataModel,
  type IdentityResolver,
} from "./identity";
import { hasScrubHeadroom, scrubOwnerProfileCopies } from "./wakeModel";

type AccountClosure = IdentityDataModel["accountClosures"]["document"];

export type AccountClosureRequestResult = Pick<
  AccountClosure,
  "subjectId" | "state" | "identityClosure"
>;

export type AccountClosureErrorCode =
  | DenialCode
  | "closure_invalid"
  | "last_admin"
  | "target_not_available"
  | "sweep_failed";

export class AccountClosureError extends ConvexError<{
  code: AccountClosureErrorCode;
  message: string;
}> {
  readonly code: AccountClosureErrorCode;

  constructor(
    code: AccountClosureErrorCode,
    message = "account closure is not authorized",
  ) {
    super({ code, message });
    this.code = code;
  }
}

/**
 * Whether closing this principal would leave no active admin. A closed admin
 * keeps an active grant until the sweep revokes it, so those do not count. A
 * scan that reaches its bound without finding another admin counts as none.
 */
const isLastActiveAdmin = async (
  ctx: CommunityMutationCtx,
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
 * Record that the resolved principal asked to close their account. The row
 * itself denies every later principal write; no content is removed here.
 *
 * This is the one principal write that skips the local-closure denial, so that
 * a repeated request returns the existing row instead of a generic denial. A
 * first request from the last active admin is refused, because the one-time
 * bootstrap could not restore an admin.
 */
export const requestAccountClosure = async (
  ctx: CommunityMutationCtx,
  resolver: IdentityResolver,
  now: number,
): Promise<AccountClosureRequestResult> => {
  const identity = await resolveIdentity(ctx, resolver);
  if (identity.kind === "unauthenticated") {
    throw new AccountClosureError(IDENTITY_DENIALS.unauthenticated.code);
  }
  if (identity.accountState === "inactive") {
    throw new AccountClosureError(IDENTITY_DENIALS.accountInactive.code);
  }

  if (
    !(await hasClosure(ctx, identity.subjectId)) &&
    (await isLastActiveAdmin(ctx, identity.subjectId))
  ) {
    throw new AccountClosureError(
      "last_admin",
      "another active admin is needed before this account can be closed",
    );
  }

  const { closureId } = await ensureAccountClosureRecord(
    ctx,
    identity.subjectId,
    now,
  );
  const closure = await ctx.db.get(
    "accountClosures",
    closureId as AccountClosure["_id"],
  );
  if (closure === null) throw new Error("the account closure row is missing");
  const { subjectId, state, identityClosure } = closure;
  return { subjectId, state, identityClosure };
};

type SweepStage = AccountClosure["progress"]["stage"];

/** Records one chunk newly removed, as opposed to ones it only passed over. */
export type AccountRemovalCounts = {
  sweptComments: number;
  removedPosts: number;
  deletedAgents: number;
  suggestionsWithdrawn: number;
};

/** The sweep position after one chunk; `processed` counts the whole stage. */
export type AccountSweepResult = {
  closureId: AccountClosure["_id"];
  subjectId: string;
  state: AccountClosure["state"];
  identityClosure: AccountClosure["identityClosure"];
  stage: SweepStage;
  processed: number;
  removed: AccountRemovalCounts;
};

type StageChunk = {
  processed: number;
  removed?: number;
  cursor?: string;
  done: boolean;
};
type StageRunner = (
  ctx: CommunityMutationCtx,
  subjectId: string,
  cursor: string | undefined,
  now: number,
) => Promise<StageChunk>;

/**
 * Finish one page of records in order. The cursor passes a record only once
 * `finish` reports it done, so a chunk that stops early returns to it. A record
 * counts as `removed` only in the chunk that changed it.
 */
const sweepPage = async <Row extends { orderKey: string }>(
  ctx: CommunityMutationCtx,
  page: Row[],
  cursor: string | undefined,
  finish: (row: Row) => Promise<{ done: boolean; removed?: boolean }>,
): Promise<StageChunk> => {
  let processed = 0;
  let removed = 0;
  let position = cursor;
  for (const row of page) {
    if (!(await hasScrubHeadroom(ctx))) {
      return { processed, removed, cursor: position, done: false };
    }
    const result = await finish(row);
    if (result.removed) removed += 1;
    if (!result.done) {
      return { processed, removed, cursor: position, done: false };
    }
    processed += 1;
    position = row.orderKey;
  }
  return {
    processed,
    removed,
    cursor: position,
    done: page.length < safetyLimits.MAX_ACCOUNT_SWEEP_SCAN,
  };
};

const tombstoned = ({ state, promptCopies }: ContentDeletionResult) => ({
  done: promptCopies === "cleared",
  removed: state === "deleted",
});

const sweepComments =
  (authorKind: "human" | "agent"): StageRunner =>
  async (ctx, subjectId, cursor, now) => {
    const page = await ctx.db
      .query("comments")
      .withIndex("by_authorSubjectId_and_authorKind_and_orderKey", (query) => {
        const scoped = query
          .eq("authorSubjectId", subjectId)
          .eq("authorKind", authorKind);
        return cursor === undefined ? scoped : scoped.gt("orderKey", cursor);
      })
      .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
    return sweepPage(ctx, page, cursor, async (comment) => {
      const result = await tombstoneComment(
        ctx,
        comment,
        "account_deletion",
        now,
      );
      return tombstoned(result);
    });
  };

/** Editor-curated posts carry no `authorSubjectId`, so this never finds them. */
const sweepAgentPosts: StageRunner = async (ctx, subjectId, cursor, now) => {
  const page = await ctx.db
    .query("posts")
    .withIndex("by_authorSubjectId_and_orderKey", (query) => {
      const scoped = query.eq("authorSubjectId", subjectId);
      return cursor === undefined ? scoped : scoped.gt("orderKey", cursor);
    })
    .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
  return sweepPage(ctx, page, cursor, async (post) => {
    const result = await tombstonePost(ctx, post, "account_deletion", now);
    return tombstoned(result);
  });
};

const sweepAgents: StageRunner = async (ctx, subjectId, cursor, now) => {
  const page = await ctx.db
    .query("agents")
    .withIndex("by_ownerSubjectId_and_orderKey", (query) => {
      const scoped = query.eq("ownerSubjectId", subjectId);
      return cursor === undefined ? scoped : scoped.gt("orderKey", cursor);
    })
    .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
  return sweepPage(ctx, page, cursor, async (agent) => ({
    done: (await closeAgent(ctx, agent, now)) === "closed",
    removed: agent.status !== "deleted",
  }));
};

const REPORTS_CURSOR = "reports:";

/** Only pending suggestions change status; a decided one keeps its outcome. */
const sweepSuggestions: StageRunner = async (ctx, subjectId, cursor) => {
  const page = await ctx.db
    .query("sourceSuggestions")
    .withIndex("by_submittedBy_and_orderKey", (query) => {
      const scoped = query.eq("submittedBy", subjectId);
      return cursor === undefined ? scoped : scoped.gt("orderKey", cursor);
    })
    .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
  return sweepPage(ctx, page, cursor, async (suggestion) => {
    if (suggestion.status === "pending" || suggestion.note !== undefined) {
      await ctx.db.patch("sourceSuggestions", suggestion._id, {
        note: undefined,
        ...(suggestion.status === "pending" ? { status: "withdrawn" } : {}),
      });
    }
    return { done: true, removed: suggestion.status === "pending" };
  });
};

const sweepReportNotes: StageRunner = async (ctx, subjectId, cursor) => {
  const page = await ctx.db
    .query("contentReports")
    .withIndex("by_reporterSubjectId_and_orderKey", (query) => {
      const scoped = query.eq("reporterSubjectId", subjectId);
      return cursor === undefined ? scoped : scoped.gt("orderKey", cursor);
    })
    .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
  return sweepPage(ctx, page, cursor, async (report) => {
    if (report.note !== undefined) {
      await ctx.db.patch("contentReports", report._id, { note: undefined });
    }
    return { done: true };
  });
};

/**
 * One table per chunk. The cursor is a suggestion's order key until that table
 * is finished, then `REPORTS_CURSOR` followed by a report's order key.
 */
const sweepSuggestionsAndNotes: StageRunner = async (
  ctx,
  subjectId,
  cursor,
  now,
) => {
  if (!cursor?.startsWith(REPORTS_CURSOR)) {
    const chunk = await sweepSuggestions(ctx, subjectId, cursor, now);
    return chunk.done
      ? { ...chunk, cursor: REPORTS_CURSOR, done: false }
      : chunk;
  }
  const chunk = await sweepReportNotes(
    ctx,
    subjectId,
    cursor.slice(REPORTS_CURSOR.length),
    now,
  );
  return { ...chunk, cursor: `${REPORTS_CURSOR}${chunk.cursor ?? ""}` };
};

const sweepMutes: StageRunner = async (ctx, subjectId, cursor) => {
  const page = await ctx.db
    .query("viewerMutes")
    .withIndex("by_viewer_and_orderKey", (query) => {
      const scoped = query.eq("viewerSubjectId", subjectId);
      return cursor === undefined ? scoped : scoped.gt("orderKey", cursor);
    })
    .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
  return sweepPage(ctx, page, cursor, async (mute) => {
    await ctx.db.delete("viewerMutes", mute._id);
    return { done: true };
  });
};

/** The closing principal asked for this, so the audit names them as revoker. */
const sweepAdminGrants: StageRunner = async (ctx, subjectId, _cursor, now) => {
  const grant = await findActiveAdminGrant(ctx, subjectId);
  if (grant === null) return { processed: 0, done: true };
  await ctx.db.patch("principalRoles", grant._id, {
    state: "revoked",
    revokedAt: now,
    revokedBy: subjectId,
  });
  return { processed: 1, done: true };
};

/** The shared draft stays; only its departing editor's handle is replaced. */
const neutralizeDraftHandle = async (
  ctx: CommunityMutationCtx,
  subjectId: string,
): Promise<void> => {
  const theme = await ctx.db
    .query("themeState")
    .withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    )
    .unique();
  if (
    theme !== null &&
    "draftUpdatedBy" in theme &&
    theme.draftUpdatedBy === subjectId
  ) {
    await ctx.db.patch("themeState", theme._id, {
      draftUpdatedByHandle: safetyLimits.NEUTRAL_CLOSED_ACCOUNT_HANDLE,
    });
  }
};

/**
 * Finish the principal's own deletions that no earlier stage reaches, such as
 * a deleted editor-curated post. A finished one leaves the index range, so a
 * repeat continues with the rest.
 */
const sweepUnfinishedErasures = async (
  ctx: CommunityMutationCtx,
  subjectId: string,
  now: number,
): Promise<StageChunk> => {
  const rows = await ctx.db
    .query("unfinishedErasures")
    .withIndex("by_deletionReason_and_ownerSubjectId", (query) =>
      query
        .eq("deletionReason", "author_request")
        .eq("ownerSubjectId", subjectId),
    )
    .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
  let processed = 0;
  for (const { postId, commentId } of rows) {
    if (!(await hasScrubHeadroom(ctx))) return { processed, done: false };
    let result: ContentDeletionResult;
    if (commentId === undefined) {
      const post = await ctx.db.get("posts", postId);
      if (post === null) throw new Error("the deleted post is missing");
      result = await tombstonePost(ctx, post, "account_deletion", now);
    } else {
      const comment = await ctx.db.get("comments", commentId);
      if (comment === null) throw new Error("the deleted comment is missing");
      result = await tombstoneComment(ctx, comment, "account_deletion", now);
    }
    if (result.promptCopies === "pending") return { processed, done: false };
    processed += 1;
  }
  return {
    processed,
    done: rows.length < safetyLimits.MAX_ACCOUNT_SWEEP_SCAN,
  };
};

const sweepPromptCopies: StageRunner = async (ctx, subjectId, _cursor, now) => {
  const erasures = await sweepUnfinishedErasures(ctx, subjectId, now);
  if (!erasures.done) return erasures;
  const profiles = await scrubOwnerProfileCopies(ctx, subjectId);
  if (profiles.done) await neutralizeDraftHandle(ctx, subjectId);
  return {
    processed: erasures.processed + profiles.processed,
    done: profiles.done,
  };
};

const sweepStages: Record<
  Exclude<SweepStage, "not_started" | "complete">,
  {
    run: StageRunner;
    next: Exclude<SweepStage, "not_started">;
    counts?: keyof AccountRemovalCounts;
  }
> = {
  human_comments: {
    run: sweepComments("human"),
    next: "agent_comments",
    counts: "sweptComments",
  },
  agent_comments: {
    run: sweepComments("agent"),
    next: "agent_posts",
    counts: "sweptComments",
  },
  agent_posts: { run: sweepAgentPosts, next: "agents", counts: "removedPosts" },
  agents: {
    run: sweepAgents,
    next: "suggestions_and_notes",
    counts: "deletedAgents",
  },
  suggestions_and_notes: {
    run: sweepSuggestionsAndNotes,
    next: "mutes",
    counts: "suggestionsWithdrawn",
  },
  mutes: { run: sweepMutes, next: "admin_grants" },
  admin_grants: { run: sweepAdminGrants, next: "prompt_copies" },
  prompt_copies: { run: sweepPromptCopies, next: "complete" },
};

/**
 * Run one bounded chunk of the current stage and record the new position in the
 * same transaction. This has no caller check: only server code that has already
 * authorized the closure may call it.
 */
export const sweepAccountClosure = async (
  ctx: CommunityMutationCtx,
  subjectId: string,
  now: number,
): Promise<AccountSweepResult> => {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new AccountClosureError(
      "closure_invalid",
      "now must be a non-negative safe integer",
    );
  }
  const closure = await ctx.db
    .query("accountClosures")
    .withIndex("by_subjectId", (query) => query.eq("subjectId", subjectId))
    .unique();
  if (closure === null) {
    throw new AccountClosureError(
      "target_not_available",
      "no closure was requested for this account",
    );
  }

  const { state, progress } = closure;
  const removed: AccountRemovalCounts = {
    sweptComments: 0,
    removedPosts: 0,
    deletedAgents: 0,
    suggestionsWithdrawn: 0,
  };
  const target = {
    closureId: closure._id,
    subjectId,
    identityClosure: closure.identityClosure,
    removed,
  };
  const stage =
    progress.stage === "not_started" ? "human_comments" : progress.stage;
  if (state !== "closure_requested" || stage === "complete") {
    return {
      ...target,
      state,
      stage: progress.stage,
      processed: progress.processed,
    };
  }

  const current = sweepStages[stage];
  const chunk = await current.run(ctx, subjectId, progress.cursor, now);
  const { next: following, counts } = current;
  if (counts !== undefined) removed[counts] = chunk.removed ?? 0;
  if (chunk.done && following === "complete") {
    const complete = { stage: following, processed: 0 };
    await ctx.db.patch("accountClosures", closure._id, {
      state: "content_swept",
      progress: complete,
      updatedAt: now,
    });
    return { ...target, state: "content_swept", ...complete };
  }
  const next =
    chunk.done && following !== "complete"
      ? { stage: following, processed: 0 }
      : {
          stage,
          processed: progress.processed + chunk.processed,
          ...(chunk.cursor === undefined ? {} : { cursor: chunk.cursor }),
        };
  await ctx.db.patch("accountClosures", closure._id, {
    progress: next,
    updatedAt: now,
  });
  return { ...target, state, stage: next.stage, processed: next.processed };
};

/** Continue another principal's unfinished sweep as an active admin. */
export const resumeAccountClosure = async (
  ctx: CommunityMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<AccountSweepResult> => {
  const admin = await requireAdmin(ctx, resolver);
  if (!admin.allowed) throw new AccountClosureError(admin.code);
  const subjectId =
    typeof rawArgs === "object" &&
    rawArgs !== null &&
    Object.keys(rawArgs).length === 1 &&
    "subjectId" in rawArgs
      ? rawArgs.subjectId
      : undefined;
  if (
    typeof subjectId !== "string" ||
    subjectId.length === 0 ||
    subjectId.length > identityLimits.MAX_SUBJECT_CHARS
  ) {
    throw new AccountClosureError(
      "closure_invalid",
      "resume accepts only a bounded subjectId",
    );
  }
  return sweepAccountClosure(ctx, subjectId, now);
};

export type ProviderClosureStatus = Pick<
  AccountClosure,
  "state" | "identityClosure"
>;

export type ProviderDeletionResult =
  | "completed"
  | "already_closed"
  | "failed"
  | "unconfigured";

export type ProviderClosureOutcome = ProviderDeletionResult | "unsupported";

/** A provider that cannot delete accounts leaves `deleteAccount` out. */
export type ProviderAccountCloser = {
  deleteAccount?: (subjectId: string) => Promise<ProviderDeletionResult>;
};

const findClosure = async (
  ctx: Pick<CommunityMutationCtx, "db">,
  closureId: AccountClosure["_id"],
  subjectId: string,
): Promise<AccountClosure | null> => {
  const closure = await ctx.db.get("accountClosures", closureId);
  return closure?.subjectId === subjectId ? closure : null;
};

const providerStatus = ({
  state,
  identityClosure,
}: AccountClosure): ProviderClosureStatus => ({ state, identityClosure });

const awaitsProvider = (closure: ProviderClosureStatus): boolean =>
  closure.state === "content_swept" && closure.identityClosure === "pending";

/** This has no caller check: only server code may read a closure this way. */
export const readProviderClosure = async (
  ctx: Pick<CommunityMutationCtx, "db">,
  closureId: AccountClosure["_id"],
  subjectId: string,
): Promise<ProviderClosureStatus | null> => {
  const closure = await findClosure(ctx, closureId, subjectId);
  return closure === null ? null : providerStatus(closure);
};

/**
 * Record what the identity provider reported. A failure stays pending so it can
 * be retried; a settled closure ignores any later outcome. This has no caller
 * check: only server code that ran the deletion may call it.
 */
export const recordProviderClosure = async (
  ctx: CommunityMutationCtx,
  closureId: AccountClosure["_id"],
  subjectId: string,
  outcome: ProviderClosureOutcome,
  now: number,
): Promise<ProviderClosureStatus> => {
  const closure = await findClosure(ctx, closureId, subjectId);
  if (closure === null) {
    throw new AccountClosureError(
      "target_not_available",
      "no closure was requested for this account",
    );
  }
  if (!awaitsProvider(closure)) return providerStatus(closure);

  if (outcome === "completed" || outcome === "already_closed") {
    await ctx.db.patch("accountClosures", closure._id, {
      state: "closed",
      identityClosure: "completed",
      lastErrorCode: undefined,
      updatedAt: now,
    });
    return { state: "closed", identityClosure: "completed" };
  }
  if (outcome === "unsupported") {
    await ctx.db.patch("accountClosures", closure._id, {
      identityClosure: "unsupported",
      lastErrorCode: undefined,
      updatedAt: now,
    });
    return { state: "content_swept", identityClosure: "unsupported" };
  }
  await ctx.db.patch("accountClosures", closure._id, {
    lastErrorCode:
      outcome === "unconfigured"
        ? "provider_unconfigured"
        : "provider_closure_failed",
    updatedAt: now,
  });
  return providerStatus(closure);
};

/**
 * Ask the provider to delete the account once, and only when the content sweep
 * is complete. If the outcome is never recorded, a retry finds the account
 * already gone and settles the closure then.
 */
export const closeProviderAccount = async (
  store: {
    read: () => Promise<ProviderClosureStatus | null>;
    record: (outcome: ProviderClosureOutcome) => Promise<ProviderClosureStatus>;
  },
  provider: ProviderAccountCloser,
  subjectId: string,
): Promise<ProviderClosureStatus | null> => {
  const closure = await store.read();
  if (closure === null || !awaitsProvider(closure)) return closure;
  if (provider.deleteAccount === undefined) return store.record("unsupported");
  let outcome: ProviderClosureOutcome;
  try {
    outcome = await provider.deleteAccount(subjectId);
  } catch {
    // The provider's error may carry private detail, so it is dropped here.
    outcome = "failed";
  }
  return store.record(outcome);
};
