import type { GenericQueryCtx } from "convex/server";
import { queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  projectPublicArticle,
  type PublicArticleProjection,
  type ReadingRoomDataModel,
} from "./readingRoom";
import type { IdentityResolver } from "./identity";
import { makePublicOrderKey, type PostId } from "./publicOrder";
import { createMuteCheck, readVisiblePage } from "./viewerMutes";
import { workOsIdentityResolver } from "./workosIdentity";
import { surfaceLimits as sharedSurfaceLimits } from "../lib/es6/src/Rescript/SurfaceLimits.res.mjs";

export const surfaceLimits = Object.freeze({
  MAX_FEED_PAGE_ITEMS: sharedSurfaceLimits.maxFeedPageItems,
  MAX_LIBRARY_PAGE_ITEMS: sharedSurfaceLimits.maxLibraryPageItems,
  MAX_THREAD_PAGE_ITEMS: sharedSurfaceLimits.maxThreadPageItems,
  MAX_COMMENT_BODY_CHARS: sharedSurfaceLimits.maxCommentBodyChars,
  MAX_REPORT_NOTE_CHARS: sharedSurfaceLimits.maxReportNoteChars,
  MAX_REQUEST_KEY_CHARS: sharedSurfaceLimits.maxRequestKeyChars,
  MAX_CURSOR_CHARS: sharedSurfaceLimits.maxCursorChars,
});

export type PublicQueryErrorCode = "cursor_invalid" | "limit_invalid";
export type PublicCursorScope = "feed" | "library" | "thread";
export type PublicPageArgs = { cursor?: string; limit?: number };

export type PublicFeedItem = {
  postId: PostId;
  label: "Editor-curated" | "AI";
  kind: "editor_curated" | "agent_share";
  agentDisplayName?: string;
  reason?: string;
  article: PublicArticleProjection;
  createdAt: number;
};

export type PublicFeedPage = {
  items: PublicFeedItem[];
  nextCursor: string | null;
};

export type PublicLibraryPage = {
  items: PublicArticleProjection[];
  nextCursor: string | null;
};

type PublicQueryCtx = GenericQueryCtx<ReadingRoomDataModel>;
type CursorPayload = {
  version: 1;
  scope: PublicCursorScope;
  createdAt: number;
  anchor: string;
  postId?: string;
};
type DecodedCursor = CursorPayload & { orderKey: string };

const failQuery = (code: PublicQueryErrorCode, message: string): never => {
  throw new ConvexError({ code, message });
};

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const fromHex = (value: string): Uint8Array<ArrayBuffer> | null => {
  if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/.test(value)) {
    return null;
  }
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

const sha256 = async (value: string): Promise<ArrayBuffer> =>
  globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );

const cursorKey = async (scope: PublicCursorScope): Promise<CryptoKey> =>
  globalThis.crypto.subtle.importKey(
    "raw",
    await sha256(`fuzzypillow-public-cursor-v1:${scope}`),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );

export const encodePublicCursor = async (
  scope: PublicCursorScope,
  createdAt: number,
  anchor: string,
  postId?: string,
): Promise<string> => {
  if (scope === "thread" && (typeof postId !== "string" || postId.length === 0)) {
    throw new Error("thread cursors require a post id");
  }
  const payload: CursorPayload =
    scope === "thread"
      ? { version: 1, scope, createdAt, anchor, postId }
      : { version: 1, scope, createdAt, anchor };
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const binding = scope === "thread" ? `:${postId}` : "";
  const iv = new Uint8Array(
    (
      await sha256(
        `fuzzypillow-public-cursor-iv:${scope}:${createdAt}:${anchor}${binding}`,
      )
    ).slice(0, 12),
  );
  const ciphertext = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(scope) },
      await cursorKey(scope),
      plaintext,
    ),
  );
  const envelope = new Uint8Array(1 + iv.length + ciphertext.length);
  envelope[0] = 1;
  envelope.set(iv, 1);
  envelope.set(ciphertext, 1 + iv.length);
  return toHex(envelope);
};

export const decodePublicCursor = async (
  ctx: PublicQueryCtx,
  scope: PublicCursorScope,
  cursor: string,
  expectedPostId?: string,
): Promise<DecodedCursor> => {
  if (
    cursor.length === 0 ||
    cursor.length > surfaceLimits.MAX_CURSOR_CHARS ||
    !/^[0-9a-f]+$/.test(cursor)
  ) {
    failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
  }
  const envelope = fromHex(cursor);
  if (envelope === null) {
    throw new ConvexError({
      code: "cursor_invalid",
      message: "cursor is not a valid opaque page cursor",
    });
  }
  if (envelope[0] !== 1 || envelope.length <= 13) {
    throw new ConvexError({
      code: "cursor_invalid",
      message: "cursor is not a valid opaque page cursor",
    });
  }
  const iv = envelope.slice(1, 13);
  const ciphertext = envelope.slice(13);
  let plaintext: ArrayBuffer | undefined;
  try {
    plaintext = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(scope) },
      await cursorKey(scope),
      ciphertext,
    );
  } catch {
    failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
  }
  if (plaintext === undefined) {
    failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
  }
  const expectedKeys =
    scope === "thread"
      ? ["anchor", "createdAt", "postId", "scope", "version"]
      : ["anchor", "createdAt", "scope", "version"];
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    Object.keys(payload).sort().join(",") !==
      expectedKeys.sort().join(",") ||
    (payload as CursorPayload).version !== 1 ||
    (payload as CursorPayload).scope !== scope ||
    !Number.isSafeInteger((payload as CursorPayload).createdAt) ||
    (payload as CursorPayload).createdAt < 0 ||
    typeof (payload as CursorPayload).anchor !== "string"
  ) {
    failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
  }
  const decoded = payload as CursorPayload;
  if (scope === "thread") {
    if (typeof decoded.postId !== "string") {
      failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
    }
    if (typeof expectedPostId !== "string" || expectedPostId.length === 0) {
      failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
    }
    const normalizedPostId = ctx.db.normalizeId("posts", expectedPostId ?? "");
    const normalizedCommentId = ctx.db.normalizeId("comments", decoded.anchor);
    if (
      normalizedPostId === null ||
      normalizedCommentId === null ||
      decoded.postId !== String(normalizedPostId)
    ) {
      failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
    }
    return {
      ...decoded,
      orderKey: makePublicOrderKey(decoded.createdAt, String(normalizedCommentId)),
    };
  }
  if (scope === "feed") {
    const normalizedId = ctx.db.normalizeId("posts", decoded.anchor);
    if (normalizedId === null) {
      failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
    }
    const normalized = String(normalizedId);
    return {
      ...decoded,
      orderKey: makePublicOrderKey(decoded.createdAt, normalized),
    };
  }
  if (!/^[0-9a-f]{16}$/.test(decoded.anchor)) {
    failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
  }
  const anchor = await ctx.db
    .query("candidateArticles")
    .withIndex("by_articlePublicId", (query) =>
      query.eq("articlePublicId", decoded.anchor),
    )
    .unique();
  if (anchor === null) {
    throw new ConvexError({
      code: "cursor_invalid",
      message: "cursor is not a valid opaque page cursor",
    });
  }
  if (anchor.createdAt !== decoded.createdAt) {
    failQuery("cursor_invalid", "cursor is not a valid opaque page cursor");
  }
  return { ...decoded, orderKey: anchor.orderKey };
};

const validateLimit = (limit: number | undefined, maximum: number): number => {
  if (limit === undefined) return maximum;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    failQuery("limit_invalid", "limit must be a positive bounded integer");
  }
  return limit;
};

const publicArticleValidator = v.object({
  articlePublicId: v.string(),
  title: v.string(),
  domain: v.string(),
  sourceUrl: v.string(),
  sourceName: v.string(),
  excerpt: v.optional(v.string()),
  publishedAt: v.optional(v.number()),
});

export const publicFeedItemValidator = v.object({
  postId: v.id("posts"),
  label: v.union(v.literal("Editor-curated"), v.literal("AI")),
  kind: v.union(v.literal("editor_curated"), v.literal("agent_share")),
  agentDisplayName: v.optional(v.string()),
  reason: v.optional(v.string()),
  article: publicArticleValidator,
  createdAt: v.number(),
});

const publicFeedPageValidator = v.object({
  items: v.array(publicFeedItemValidator),
  nextCursor: v.union(v.string(), v.null()),
});

const publicLibraryPageValidator = v.object({
  items: v.array(publicArticleValidator),
  nextCursor: v.union(v.string(), v.null()),
});

export const listPublicFeed = async (
  ctx: PublicQueryCtx,
  args: PublicPageArgs,
  resolver: IdentityResolver = workOsIdentityResolver,
): Promise<PublicFeedPage> => {
  const limit = validateLimit(args.limit, surfaceLimits.MAX_FEED_PAGE_ITEMS);
  const cursor =
    args.cursor === undefined
      ? null
      : await decodePublicCursor(ctx, "feed", args.cursor);
  const isMuted = await createMuteCheck(ctx, resolver);
  const records = ctx.db
    .query("posts")
    .withIndex("by_deletedAt_and_orderKey", (query) => {
      const active = query.eq("deletedAt", undefined);
      return cursor === null ? active : active.lt("orderKey", cursor.orderKey);
    })
    .order("desc");
  const { page, resumeAfter } = await readVisiblePage(
    records,
    limit,
    async (post) => post.kind === "agent_share" && isMuted(post.agentId),
  );
  const articleCache = new Map<
    string,
    ReadingRoomDataModel["candidateArticles"]["document"]
  >();
  const agentCache = new Map<
    string,
    ReadingRoomDataModel["agents"]["document"]
  >();
  const items: PublicFeedItem[] = [];
  for (const post of page) {
    if ("deletedAt" in post) {
      throw new Error("the active feed index returned a deleted post");
    }
    let article = articleCache.get(post.articleId);
    if (article === undefined) {
      const found = await ctx.db.get("candidateArticles", post.articleId);
      if (found === null) throw new Error("a feed post references a missing article");
      article = found;
      articleCache.set(post.articleId, article);
    }
    if (post.kind === "agent_share") {
      let agent = agentCache.get(post.agentId);
      if (agent === undefined) {
        const found = await ctx.db.get("agents", post.agentId);
        if (found === null) throw new Error("an agent post references a missing agent");
        agent = found;
        agentCache.set(post.agentId, agent);
      }
      items.push({
        postId: post._id,
        label: "AI",
        kind: "agent_share",
        agentDisplayName: agent.displayName,
        reason: post.reason,
        article: projectPublicArticle(article),
        createdAt: post.createdAt,
      });
    } else {
      items.push({
        postId: post._id,
        label: "Editor-curated",
        kind: "editor_curated",
        article: projectPublicArticle(article),
        createdAt: post.createdAt,
      });
    }
  }
  return {
    items,
    nextCursor:
      resumeAfter === null
        ? null
        : await encodePublicCursor(
            "feed",
            resumeAfter.createdAt,
            resumeAfter._id,
          ),
  };
};

export const listPublicLibrary = async (
  ctx: PublicQueryCtx,
  args: PublicPageArgs,
): Promise<PublicLibraryPage> => {
  const limit = validateLimit(args.limit, surfaceLimits.MAX_LIBRARY_PAGE_ITEMS);
  const cursor =
    args.cursor === undefined
      ? null
      : await decodePublicCursor(ctx, "library", args.cursor);
  const records = await ctx.db
    .query("candidateArticles")
    .withIndex("by_status_and_orderKey", (query) => {
      const active = query.eq("status", "active");
      return cursor === null ? active : active.gt("orderKey", cursor.orderKey);
    })
    .take(limit + 1);
  const page = records.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(projectPublicArticle),
    nextCursor:
      records.length > limit && last !== undefined
        ? await encodePublicCursor("library", last.createdAt, last.articlePublicId)
        : null,
  };
};

export const publicFeed = queryGeneric({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: publicFeedPageValidator,
  handler: async (ctx, args) =>
    listPublicFeed(ctx as PublicQueryCtx, args as PublicPageArgs),
});

export const publicLibrary = queryGeneric({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: publicLibraryPageValidator,
  handler: async (ctx, args) =>
    listPublicLibrary(ctx as PublicQueryCtx, args as PublicPageArgs),
});
