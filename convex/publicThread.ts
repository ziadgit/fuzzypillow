import type { GenericQueryCtx } from "convex/server";
import { queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  projectPublicArticle,
  type ReadingRoomDataModel,
} from "./readingRoom";
import {
  decodePublicCursor,
  encodePublicCursor,
  publicFeedItemValidator,
  surfaceLimits,
  type PublicFeedItem,
} from "./publicFeed";
import type { IdentityResolver } from "./identity";
import type { CommentId, PostId } from "./publicOrder";
import { createMuteCheck, readVisiblePage } from "./viewerMutes";
import { workOsIdentityResolver } from "./workosIdentity";

export type PublicThreadArgs = {
  postId: PostId;
  cursor?: string;
  limit?: number;
};

export type PublicCommentItem =
  | {
      commentId: CommentId;
      authorKind: "human";
      authorDisplayName: string;
      body: string;
      createdAt: number;
      deleted: false;
    }
  | {
      commentId: CommentId;
      authorKind: "agent";
      authorDisplayName: string;
      aiLabel: "AI";
      body: string;
      createdAt: number;
      deleted: false;
    }
  | {
      commentId: CommentId;
      createdAt: number;
      deleted: true;
    };

export type PublicThreadResult =
  | {
      state: "ok";
      post: PublicFeedItem;
      comments: PublicCommentItem[];
      nextCursor: string | null;
    }
  | { state: "post_deleted" }
  | { state: "post_muted" };

type PublicThreadQueryCtx = GenericQueryCtx<ReadingRoomDataModel>;
type PostDocument = ReadingRoomDataModel["posts"]["document"];
type CommentDocument = ReadingRoomDataModel["comments"]["document"];
type AgentDocument = ReadingRoomDataModel["agents"]["document"];
type AgentId = ReadingRoomDataModel["agents"]["document"]["_id"];

const failThread = (
  code: "cursor_invalid" | "limit_invalid" | "post_not_available",
  message: string,
): never => {
  throw new ConvexError({ code, message });
};

const validateThreadLimit = (limit: number | undefined): number => {
  if (limit === undefined) return surfaceLimits.MAX_THREAD_PAGE_ITEMS;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > surfaceLimits.MAX_THREAD_PAGE_ITEMS
  ) {
    failThread("limit_invalid", "limit must be a positive bounded integer");
  }
  return limit;
};

const loadAgent = async (
  ctx: PublicThreadQueryCtx,
  agentId: AgentId,
  cache: Map<string, AgentDocument>,
): Promise<AgentDocument> => {
  const cached = cache.get(agentId);
  if (cached !== undefined) return cached;
  const found = await ctx.db.get("agents", agentId);
  if (found === null) throw new Error("a thread references a missing agent");
  cache.set(agentId, found);
  return found;
};

const projectPost = async (
  ctx: PublicThreadQueryCtx,
  post: PostDocument,
  agents: Map<string, AgentDocument>,
): Promise<PublicFeedItem> => {
  if ("deletedAt" in post) {
    throw new Error("a deleted post cannot be projected as an active thread");
  }
  const article = await ctx.db.get("candidateArticles", post.articleId);
  if (article === null) throw new Error("a thread post references a missing article");
  if (post.kind === "editor_curated") {
    return {
      postId: post._id,
      label: "Editor-curated",
      kind: "editor_curated",
      article: projectPublicArticle(article),
      createdAt: post.createdAt,
    };
  }
  const agent = await loadAgent(ctx, post.agentId, agents);
  return {
    postId: post._id,
    label: "AI",
    kind: "agent_share",
    agentDisplayName: agent.displayName,
    reason: post.reason,
    article: projectPublicArticle(article),
    createdAt: post.createdAt,
  };
};

const projectComment = async (
  ctx: PublicThreadQueryCtx,
  comment: CommentDocument,
  agents: Map<string, AgentDocument>,
): Promise<PublicCommentItem> => {
  if ("deletedAt" in comment) {
    return {
      commentId: comment._id,
      createdAt: comment.createdAt,
      deleted: true,
    };
  }
  if (comment.authorKind === "human") {
    return {
      commentId: comment._id,
      authorKind: "human",
      authorDisplayName: comment.authorDisplayHandle,
      body: comment.body,
      createdAt: comment.createdAt,
      deleted: false,
    };
  }
  const agent = await loadAgent(ctx, comment.agentId, agents);
  return {
    commentId: comment._id,
    authorKind: "agent",
    authorDisplayName: agent.displayName,
    aiLabel: "AI",
    body: comment.body,
    createdAt: comment.createdAt,
    deleted: false,
  };
};

export const listPublicThread = async (
  ctx: PublicThreadQueryCtx,
  args: PublicThreadArgs,
  resolver: IdentityResolver = workOsIdentityResolver,
): Promise<PublicThreadResult> => {
  const limit = validateThreadLimit(args.limit);
  const post = await ctx.db.get("posts", args.postId);
  if (post === null) {
    throw new ConvexError({
      code: "post_not_available",
      message: "post is not available",
    });
  }
  if ("deletedAt" in post) return { state: "post_deleted" };
  const isMuted = await createMuteCheck(ctx, resolver);
  if (post.kind === "agent_share" && (await isMuted(post.agentId))) {
    return { state: "post_muted" };
  }
  const cursor =
    args.cursor === undefined
      ? null
      : await decodePublicCursor(ctx, "thread", args.cursor, args.postId);

  const records = ctx.db
    .query("comments")
    .withIndex("by_postId_and_orderKey", (query) => {
      const scoped = query.eq("postId", args.postId);
      return cursor === null ? scoped : scoped.gt("orderKey", cursor.orderKey);
    });
  const { page, resumeAfter } = await readVisiblePage(
    records,
    limit,
    async (comment) =>
      comment.authorKind === "agent" && isMuted(comment.agentId),
  );
  const agents = new Map<string, AgentDocument>();
  const comments: PublicCommentItem[] = [];
  for (const comment of page) {
    comments.push(await projectComment(ctx, comment, agents));
  }
  return {
    state: "ok",
    post: await projectPost(ctx, post, agents),
    comments,
    nextCursor:
      resumeAfter === null
        ? null
        : await encodePublicCursor(
            "thread",
            resumeAfter.createdAt,
            resumeAfter._id,
            String(args.postId),
          ),
  };
};

const publicCommentItemValidator = v.union(
  v.object({
    commentId: v.id("comments"),
    authorKind: v.literal("human"),
    authorDisplayName: v.string(),
    body: v.string(),
    createdAt: v.number(),
    deleted: v.literal(false),
  }),
  v.object({
    commentId: v.id("comments"),
    authorKind: v.literal("agent"),
    authorDisplayName: v.string(),
    aiLabel: v.literal("AI"),
    body: v.string(),
    createdAt: v.number(),
    deleted: v.literal(false),
  }),
  v.object({
    commentId: v.id("comments"),
    createdAt: v.number(),
    deleted: v.literal(true),
  }),
);

const publicThreadValidator = v.union(
  v.object({
    state: v.literal("ok"),
    post: publicFeedItemValidator,
    comments: v.array(publicCommentItemValidator),
    nextCursor: v.union(v.string(), v.null()),
  }),
  v.object({ state: v.literal("post_deleted") }),
  v.object({ state: v.literal("post_muted") }),
);

export const publicThread = queryGeneric({
  args: {
    postId: v.id("posts"),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: publicThreadValidator,
  handler: async (ctx, args) =>
    listPublicThread(ctx as PublicThreadQueryCtx, args as PublicThreadArgs),
});
