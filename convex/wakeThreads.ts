import { effectiveCooldownMs } from "../lib/es6/src/Rescript/Pacing.res.mjs";
import { candidateWindow } from "../lib/es6/src/Rescript/WakeSelection.res.mjs";
import { pacingLimits } from "./pacingLimits";
import type { PostId } from "./publicOrder";
import {
  priorRunCount,
  requireSafeInteger,
  type WakeDataModel,
  type WakeQueryCtx,
} from "./wakeModel";

type AgentDocument = WakeDataModel["agents"]["document"];
type PostDocument = WakeDataModel["posts"]["document"];
type PacingPolicy = NonNullable<
  WakeDataModel["modelConfiguration"]["document"]["pacing"]
>;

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
 * When the thread went quiet, or undefined when this agent may not reply in it.
 * Deleted comments count as activity, as human origin, and as turns (SL-11).
 */
const readOpenThreadQuietSince = async (
  ctx: WakeQueryCtx,
  post: PostDocument,
  agentId: AgentDocument["_id"],
  maxThreadTurns: number,
  quietBefore: number,
): Promise<number | undefined> => {
  const last = await newestComments(ctx, post._id).first();
  if (last === null) return undefined;
  const quietSince = Math.max(post.createdAt, last.createdAt);
  if (quietSince > quietBefore) return undefined;

  const comments = await readWholeThread(ctx, post._id);
  if (comments === undefined) return undefined;
  const turns = comments.filter((comment) => comment.authorKind === "agent");
  const hasHuman = turns.length < comments.length;
  return hasHuman &&
    turns.length < maxThreadTurns &&
    turns[0]?.agentId !== agentId
    ? quietSince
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
): Promise<PostId[]> => {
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

  const open: { postId: PostId; quietSince: number }[] = [];
  for (const post of posts) {
    if (claimedPostIds.has(post._id) || post.createdAt > quietBefore) continue;
    if (!(await hasReadHeadroom(ctx))) break;
    const quietSince = await readOpenThreadQuietSince(
      ctx,
      post,
      agent._id,
      pacing.maxThreadTurns,
      quietBefore,
    );
    if (quietSince !== undefined) open.push({ postId: post._id, quietSince });
  }
  open.sort(
    (left, right) =>
      left.quietSince - right.quietSince ||
      (left.postId < right.postId ? -1 : 1),
  );
  return candidateWindow(
    open.map(({ postId }) => postId),
    priorRunCount(agent),
    pacingLimits.MAX_THREAD_OPTIONS_PER_WAKE,
  );
};
