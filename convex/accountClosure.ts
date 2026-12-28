import { ConvexError } from "convex/values";
import {
  ensureAccountClosureRecord,
  safetyLimits,
  type CommunityMutationCtx,
} from "./communityModel";
import { tombstoneComment } from "./contentDeletion";
import {
  IDENTITY_DENIALS,
  identityLimits,
  requireAdmin,
  resolveIdentity,
  type DenialCode,
  type IdentityDataModel,
  type IdentityResolver,
} from "./identity";
import { hasScrubHeadroom } from "./wakeModel";

type AccountClosure = IdentityDataModel["accountClosures"]["document"];

export type AccountClosureRequestResult = Pick<
  AccountClosure,
  "state" | "identityClosure"
>;

export type AccountClosureErrorCode =
  | DenialCode
  | "closure_invalid"
  | "target_not_available";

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
 * Record that the resolved principal asked to close their account. The row
 * itself denies every later principal write; no content is removed here.
 *
 * This is the one principal write that skips the local-closure denial, so that
 * a repeated request returns the existing row instead of a generic denial.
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
  return { state: closure.state, identityClosure: closure.identityClosure };
};

type SweepStage = AccountClosure["progress"]["stage"];

/** The sweep position after one chunk; `processed` counts the whole stage. */
export type AccountSweepResult = {
  state: AccountClosure["state"];
  stage: SweepStage;
  processed: number;
};

type StageChunk = { processed: number; cursor?: string; done: boolean };
type StageRunner = (
  ctx: CommunityMutationCtx,
  subjectId: string,
  cursor: string | undefined,
  now: number,
) => Promise<StageChunk>;

/**
 * Scrub one page of the principal's comments of one kind. The cursor passes a
 * comment only once its prompt copies are cleared, so a chunk that stops early
 * returns to that comment.
 */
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
    let processed = 0;
    let position = cursor;
    for (const comment of page) {
      if (
        !(await hasScrubHeadroom(ctx)) ||
        (await tombstoneComment(ctx, comment, "account_deletion", now))
          .promptCopies === "pending"
      ) {
        return { processed, cursor: position, done: false };
      }
      processed += 1;
      position = comment.orderKey;
    }
    return {
      processed,
      cursor: position,
      done: page.length < safetyLimits.MAX_ACCOUNT_SWEEP_SCAN,
    };
  };

/** A stage without a runner leaves the closure where it is. */
const sweepStages: Partial<
  Record<
    SweepStage,
    { run: StageRunner; next: Exclude<SweepStage, "not_started" | "complete"> }
  >
> = {
  human_comments: { run: sweepComments("human"), next: "agent_comments" },
  agent_comments: { run: sweepComments("agent"), next: "agent_posts" },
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
  const stage =
    progress.stage === "not_started" ? "human_comments" : progress.stage;
  const current = sweepStages[stage];
  if (
    state !== "closure_requested" ||
    stage === "complete" ||
    current === undefined
  ) {
    return { state, stage: progress.stage, processed: progress.processed };
  }

  const chunk = await current.run(ctx, subjectId, progress.cursor, now);
  const next = chunk.done
    ? { stage: current.next, processed: 0 }
    : {
        stage,
        processed: progress.processed + chunk.processed,
        ...(chunk.cursor === undefined ? {} : { cursor: chunk.cursor }),
      };
  await ctx.db.patch("accountClosures", closure._id, {
    progress: next,
    updatedAt: now,
  });
  return { state, stage: next.stage, processed: next.processed };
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
