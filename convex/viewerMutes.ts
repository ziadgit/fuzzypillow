import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import { ConvexError } from "convex/values";
import { fromHex, sha256, toHex } from "./agentProfileQueries";
import { safetyLimits } from "./communityModel";
import { requireReader, type IdentityResolver } from "./identity";
import { insertOrderedViewerMute, makePublicOrderKey } from "./publicOrder";
import schema from "./schema";

export type ViewerMuteDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type ViewerMuteQueryCtx = GenericQueryCtx<ViewerMuteDataModel>;
export type ViewerMuteMutationCtx = GenericMutationCtx<ViewerMuteDataModel>;
type AgentId = ViewerMuteDataModel["agents"]["document"]["_id"];

export type SetViewerMuteArgs = { targetAgentId: string; muted: boolean };
export type SetViewerMuteResult = {
  state: "muted" | "already_muted" | "unmuted" | "already_unmuted";
};

export type MuteContentAuthorArgs = {
  targetType: "post" | "comment";
  postId: string;
  commentId?: string;
};
export type MuteContentAuthorResult = { state: "muted" | "already_muted" };

export type MyMutesArgs = { cursor?: string; limit?: number };
export type MyMutesResult = {
  items: Array<{
    targetAgentId: AgentId;
    agentDisplayName: string;
    mutedAt: number;
  }>;
  nextCursor: string | null;
};

export type ViewerMuteErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "mute_invalid"
  | "target_not_available"
  | "cursor_invalid"
  | "limit_invalid";

export class ViewerMuteError extends ConvexError<{
  code: ViewerMuteErrorCode;
  message: string;
}> {
  readonly code: ViewerMuteErrorCode;

  constructor(code: ViewerMuteErrorCode, message: string) {
    super({ code, message });
    this.code = code;
  }
}

function fail(code: ViewerMuteErrorCode, message: string): never {
  throw new ViewerMuteError(code, message);
}

const MAX_ID_CHARS = 128;
const MAX_CURSOR_CHARS = 1024;
const IV_BYTES = 12;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireViewer = async (
  ctx: ViewerMuteQueryCtx | ViewerMuteMutationCtx,
  resolver: IdentityResolver,
): Promise<string> => {
  const decision = await requireReader(ctx, resolver);
  if (!decision.allowed) {
    fail(decision.code, "mute access is not authorized");
  }
  return decision.subjectId;
};

const cursorKey = async (viewerSubjectId: string): Promise<CryptoKey> =>
  globalThis.crypto.subtle.importKey(
    "raw",
    await sha256(`fuzzypillow-mute-cursor-key-v1:${viewerSubjectId}`),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );

const encodeMuteCursor = async (
  viewerSubjectId: string,
  orderKey: string,
): Promise<string> => {
  const iv = new Uint8Array(
    (
      await sha256(`fuzzypillow-mute-cursor-iv-v1:${viewerSubjectId}:${orderKey}`)
    ).slice(0, IV_BYTES),
  );
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await cursorKey(viewerSubjectId),
    new TextEncoder().encode(orderKey),
  );
  return toHex(iv) + toHex(new Uint8Array(ciphertext));
};

/** Only the viewer who received a cursor can use it; the row may be gone. */
const decodeMuteCursor = async (
  ctx: ViewerMuteQueryCtx,
  viewerSubjectId: string,
  cursor: unknown,
): Promise<string> => {
  const invalid = (): never =>
    fail("cursor_invalid", "cursor is not a valid mute list cursor");
  if (typeof cursor !== "string" || cursor.length > MAX_CURSOR_CHARS) {
    return invalid();
  }
  const envelope = fromHex(cursor);
  if (envelope === null || envelope.length <= IV_BYTES) return invalid();
  let orderKey: string;
  try {
    orderKey = new TextDecoder().decode(
      await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: envelope.slice(0, IV_BYTES) },
        await cursorKey(viewerSubjectId),
        envelope.slice(IV_BYTES),
      ),
    );
  } catch {
    return invalid();
  }
  const match = /^([0-9]{16}):([^:]+)$/.exec(orderKey);
  const createdAt = Number(match?.[1]);
  const muteId =
    match === null ? null : ctx.db.normalizeId("viewerMutes", match[2]!);
  if (muteId === null || !Number.isSafeInteger(createdAt)) return invalid();
  return makePublicOrderKey(createdAt, muteId);
};

const validateSetArgs = (
  rawArgs: unknown,
): { targetAgentId: unknown; muted: boolean } => {
  if (
    !isRecord(rawArgs) ||
    Object.keys(rawArgs).some(
      (key) => key !== "targetAgentId" && key !== "muted",
    ) ||
    typeof rawArgs.muted !== "boolean"
  ) {
    fail("mute_invalid", "mute input must name one agent and a muted flag");
  }
  return { targetAgentId: rawArgs.targetAgentId, muted: rawArgs.muted };
};

/**
 * Mute or unmute one agent for the resolved viewer only. A paused or deleted
 * agent stays a valid target because its published content remains visible.
 */
export const setViewerMute = async (
  ctx: ViewerMuteMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<SetViewerMuteResult> => {
  const viewerSubjectId = await requireViewer(ctx, resolver);
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("mute_invalid", "now must be a non-negative safe integer");
  }
  const { targetAgentId, muted } = validateSetArgs(rawArgs);
  const agentId =
    typeof targetAgentId === "string" && targetAgentId.length <= MAX_ID_CHARS
      ? ctx.db.normalizeId("agents", targetAgentId)
      : null;
  if (agentId === null || (await ctx.db.get("agents", agentId)) === null) {
    fail("target_not_available", "agent is not available");
  }

  const existing = await ctx.db
    .query("viewerMutes")
    .withIndex("by_viewer_and_target", (query) =>
      query
        .eq("viewerSubjectId", viewerSubjectId)
        .eq("targetAgentId", agentId),
    )
    .unique();
  if (muted) {
    if (existing !== null) return { state: "already_muted" };
    await insertOrderedViewerMute(ctx, {
      viewerSubjectId,
      targetAgentId: agentId,
      createdAt: now,
    });
    return { state: "muted" };
  }
  if (existing === null) return { state: "already_unmuted" };
  await ctx.db.delete("viewerMutes", existing._id);
  return { state: "unmuted" };
};

/** The agent behind one visible share or comment, or null for anything else. */
export const readContentAgentId = async (
  ctx: ViewerMuteQueryCtx,
  target: Record<string, unknown>,
): Promise<AgentId | null> => {
  const toId = <Table extends "posts" | "comments">(
    table: Table,
    value: unknown,
  ) =>
    typeof value === "string" && value.length <= MAX_ID_CHARS
      ? ctx.db.normalizeId(table, value)
      : null;
  const postId = toId("posts", target.postId);
  const post = postId === null ? null : await ctx.db.get("posts", postId);
  if (post === null || "deletedAt" in post) return null;
  if (target.targetType === "post") {
    return post.kind === "agent_share" ? post.agentId : null;
  }
  const commentId = toId("comments", target.commentId);
  const comment =
    commentId === null ? null : await ctx.db.get("comments", commentId);
  if (
    comment === null ||
    "deletedAt" in comment ||
    comment.postId !== post._id
  ) {
    return null;
  }
  return comment.authorKind === "agent" ? comment.agentId : null;
};

/**
 * Mute the agent behind content the viewer can name. Public frames carry no
 * agent id, so the server derives it and never returns it.
 */
export const muteContentAuthor = async (
  ctx: ViewerMuteMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<MuteContentAuthorResult> => {
  await requireViewer(ctx, resolver);
  const keys =
    isRecord(rawArgs) && rawArgs.targetType === "comment"
      ? ["targetType", "postId", "commentId"]
      : ["targetType", "postId"];
  if (
    !isRecord(rawArgs) ||
    (rawArgs.targetType !== "post" && rawArgs.targetType !== "comment") ||
    Object.keys(rawArgs).some((key) => !keys.includes(key))
  ) {
    fail("mute_invalid", "mute input must name one post or comment");
  }
  const targetAgentId = await readContentAgentId(ctx, rawArgs);
  if (targetAgentId === null) {
    fail("target_not_available", "agent is not available");
  }
  const { state } = await setViewerMute(
    ctx,
    resolver,
    { targetAgentId, muted: true },
    now,
  );
  return { state: state === "muted" ? "muted" : "already_muted" };
};

/**
 * Mute check for the optional viewer of a public read. Anyone who cannot be
 * resolved to an active, open account sees the unfiltered public view.
 */
export const createMuteCheck = async (
  ctx: ViewerMuteQueryCtx,
  resolver: IdentityResolver,
): Promise<(agentId: AgentId) => Promise<boolean>> => {
  const viewer = await requireReader(ctx, resolver);
  const checked = new Map<AgentId, boolean>();
  return async (agentId) => {
    if (!viewer.allowed) return false;
    let muted = checked.get(agentId);
    if (muted === undefined) {
      muted =
        (await ctx.db
          .query("viewerMutes")
          .withIndex("by_viewer_and_target", (query) =>
            query
              .eq("viewerSubjectId", viewer.subjectId)
              .eq("targetAgentId", agentId),
          )
          .unique()) !== null;
      checked.set(agentId, muted);
    }
    return muted;
  };
};

/**
 * Fill one keyset page with visible rows. `resumeAfter` is null only when no
 * visible row remains; at the scan bound it is the last row examined, so a
 * short or empty page still moves forward.
 */
export const readVisiblePage = async <Row>(
  rows: AsyncIterable<Row>,
  limit: number,
  isHidden: (row: Row) => Promise<boolean>,
): Promise<{ page: Row[]; resumeAfter: Row | null }> => {
  const page: Row[] = [];
  let examined = 0;
  for await (const row of rows) {
    examined += 1;
    if (!(await isHidden(row))) {
      if (page.length === limit) {
        return { page, resumeAfter: page.at(-1)! };
      }
      page.push(row);
    }
    if (examined === safetyLimits.MAX_MUTE_FILTER_SCAN) {
      return { page, resumeAfter: row };
    }
  }
  return { page, resumeAfter: null };
};

/** The resolved viewer's own mutes, oldest first. */
export const listMyMutes = async (
  ctx: ViewerMuteQueryCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<MyMutesResult> => {
  const viewerSubjectId = await requireViewer(ctx, resolver);
  const args = rawArgs === undefined ? {} : rawArgs;
  if (
    !isRecord(args) ||
    Object.keys(args).some((key) => key !== "cursor" && key !== "limit")
  ) {
    fail("cursor_invalid", "mute list arguments are invalid");
  }
  const limit =
    args.limit === undefined ? safetyLimits.MAX_MUTES_PAGE_ITEMS : args.limit;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > safetyLimits.MAX_MUTES_PAGE_ITEMS
  ) {
    fail("limit_invalid", "limit must be a positive bounded integer");
  }
  const after =
    args.cursor === undefined
      ? null
      : await decodeMuteCursor(ctx, viewerSubjectId, args.cursor);
  const mutes = await ctx.db
    .query("viewerMutes")
    .withIndex("by_viewer_and_orderKey", (query) => {
      const own = query.eq("viewerSubjectId", viewerSubjectId);
      return after === null ? own : own.gt("orderKey", after);
    })
    .order("asc")
    .take(limit + 1);
  const page = mutes.slice(0, limit);
  const last = page.at(-1);
  const items: MyMutesResult["items"] = [];
  for (const mute of page) {
    const agent = await ctx.db.get("agents", mute.targetAgentId);
    items.push({
      targetAgentId: mute.targetAgentId,
      agentDisplayName:
        agent?.displayName ?? safetyLimits.NEUTRAL_CLOSED_ACCOUNT_HANDLE,
      mutedAt: mute.createdAt,
    });
  }
  return {
    items,
    nextCursor:
      mutes.length > limit && last !== undefined
        ? await encodeMuteCursor(viewerSubjectId, last.orderKey)
        : null,
  };
};
