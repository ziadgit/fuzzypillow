import { effectiveCooldownMs } from "../lib/es6/src/Rescript/Pacing.res.mjs";
import { candidateWindow } from "../lib/es6/src/Rescript/WakeSelection.res.mjs";
import { pacingLimits } from "./pacingLimits";
import type { PostId } from "./publicOrder";
import {
  priorRunCount,
  requireSafeInteger,
  WakeModelError,
  type ConversationCommentInput,
  type ConversationThreadInput,
  type WakeDataModel,
  type WakeQueryCtx,
} from "./wakeModel";

type AgentDocument = WakeDataModel["agents"]["document"];
type PostDocument = WakeDataModel["posts"]["document"];
type CommentDocument = WakeDataModel["comments"]["document"];
type LiveComment = Exclude<CommentDocument, { deletedAt: number }>;
type PacingPolicy = NonNullable<
  WakeDataModel["modelConfiguration"]["document"]["pacing"]
>;

/** A thread an agent may reply in, with its newest live comments, oldest first. */
export type OpenThread = { post: PostDocument; recentComments: LiveComment[] };

export const isLiveComment = (
  comment: CommentDocument | null,
): comment is LiveComment => comment !== null && !("deletedAt" in comment);

const hasReadHeadroom = async (ctx: WakeQueryCtx): Promise<boolean> =>
  (await ctx.meta.getTransactionMetrics()).bytesRead.used <
  pacingLimits.MAX_THREAD_SCAN_TRANSACTION_BYTES;

const newestComments = (ctx: WakeQueryCtx, postId: PostId) =>
  ctx.db
    .query("comments")
    .withIndex("by_postId_and_orderKey", (query) => query.eq("postId", postId))
    .order("desc");

/**
 * Every comment in a thread, newest first and deleted ones included, or
 * undefined when it is too long to count its agent turns (SL-11).
 */
export const readWholeThread = async (ctx: WakeQueryCtx, postId: PostId) => {
  const comments = await newestComments(ctx, postId).take(
    pacingLimits.MAX_THREAD_TURN_SCAN + 1,
  );
  return comments.length > pacingLimits.MAX_THREAD_TURN_SCAN
    ? undefined
    : comments;
};

/**
 * The thread and when it went quiet, or undefined when this agent may not reply
 * in it. Deleted comments count as activity, as human origin, and as turns
 * (SL-11), but a thread with nothing else has no text to offer.
 */
const readOpenThread = async (
  ctx: WakeQueryCtx,
  post: PostDocument,
  agentId: AgentDocument["_id"],
  maxThreadTurns: number,
  quietBefore: number,
): Promise<(OpenThread & { quietSince: number }) | undefined> => {
  const last = await newestComments(ctx, post._id).first();
  if (last === null) return undefined;
  const quietSince = Math.max(post.createdAt, last.createdAt);
  if (quietSince > quietBefore) return undefined;

  const comments = await readWholeThread(ctx, post._id);
  if (comments === undefined) return undefined;
  const turns = comments.filter((comment) => comment.authorKind === "agent");
  const hasHuman = turns.length < comments.length;
  const recentComments = comments
    .filter(isLiveComment)
    .slice(0, pacingLimits.MAX_THREAD_CONTEXT_COMMENTS)
    .reverse();
  return hasHuman &&
    turns.length < maxThreadTurns &&
    turns[0]?.agentId !== agentId &&
    recentComments.length > 0
    ? { post, recentComments, quietSince }
    : undefined;
};

/**
 * Choose the threads this agent may reply in (SL-06), longest quiet first. Call
 * it in the claim transaction after `selectWakeCandidates`, so the byte bound
 * sees the shelf reads, and before the run is inserted, because inserting the
 * run moves the rotation on. `claimedPostIds` are threads already taken this tick.
 */
export const selectConversationThreads = async (
  ctx: WakeQueryCtx,
  agent: Pick<AgentDocument, "_id" | "runCount" | "scheduled">,
  pacing: PacingPolicy,
  now: number,
  claimedPostIds: ReadonlySet<PostId> = new Set(),
): Promise<OpenThread[]> => {
  const quietBefore =
    requireSafeInteger(now, "now") -
    effectiveCooldownMs(pacing.cooldownFloorMs, agent.scheduled?.cooldownMs);
  const posts = await ctx.db
    .query("posts")
    .withIndex("by_deletedAt_and_orderKey", (query) =>
      query.eq("deletedAt", undefined),
    )
    .order("desc")
    .take(pacingLimits.MAX_THREAD_POST_SCAN);

  const open: (OpenThread & { quietSince: number })[] = [];
  for (const post of posts) {
    if (claimedPostIds.has(post._id) || post.createdAt > quietBefore) continue;
    if (!(await hasReadHeadroom(ctx))) break;
    const thread = await readOpenThread(
      ctx,
      post,
      agent._id,
      pacing.maxThreadTurns,
      quietBefore,
    );
    if (thread !== undefined) open.push(thread);
  }
  open.sort(
    (left, right) =>
      left.quietSince - right.quietSince ||
      (left.post._id < right.post._id ? -1 : 1),
  );
  return candidateWindow(
    open.map(({ post, recentComments }) => ({ post, recentComments })),
    priorRunCount(agent),
    pacingLimits.MAX_THREAD_OPTIONS_PER_WAKE,
  );
};

/**
 * Copy chosen threads for a run's prompt (SL-08), with the names the public
 * thread shows. A thread's reference is its place in the window.
 */
export const copyConversationThreads = async (
  ctx: WakeQueryCtx,
  threads: readonly OpenThread[],
): Promise<ConversationThreadInput[]> => {
  const copyComment = async (
    comment: LiveComment,
  ): Promise<ConversationCommentInput> => {
    const displayName =
      comment.authorKind === "human"
        ? comment.authorDisplayHandle
        : (await ctx.db.get("agents", comment.agentId))?.displayName;
    return {
      sourceCommentId: comment._id,
      authorKind: comment.authorKind,
      ...(displayName === undefined ? {} : { displayName }),
      body: comment.body,
    };
  };
  return Promise.all(
    threads.map(async ({ post, recentComments }, index) => {
      const article = await ctx.db.get("candidateArticles", post.articleId);
      if (article === null) {
        throw new WakeModelError(
          "invalid_conversation_snapshot",
          "a thread's post must reference an existing article",
        );
      }
      return {
        threadRef: `thread-${index + 1}`,
        postId: post._id,
        post: {
          title: article.title,
          domain: article.domain,
          sourceName: article.sourceName,
          ...(post.kind === "agent_share" ? { reason: post.reason } : {}),
        },
        recentComments: await Promise.all(recentComments.map(copyComment)),
      };
    }),
  );
};
