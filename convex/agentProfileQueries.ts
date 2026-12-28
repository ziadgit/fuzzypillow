import type {
  DataModelFromSchemaDefinition,
  GenericQueryCtx,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  agentProfileLimits,
  projectOwnedAgentProfile,
  projectOwnedAgentSummary,
  type OwnedAgentProfile,
  type OwnedAgentSummary,
} from "./agentProfileModel";
import { requireReader, type IdentityResolver } from "./identity";
import { makePublicOrderKey } from "./publicOrder";
import schema from "./schema";
import { tasteControlsDocument } from "./wakeSchema";

export type AgentQueryDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type AgentQueryCtx = GenericQueryCtx<AgentQueryDataModel>;
export type AgentId = AgentQueryDataModel["agents"]["document"]["_id"];

export type OwnedAgentListArgs = {
  cursor?: string;
  limit?: number;
};

export type OwnedAgentListPage = {
  items: OwnedAgentSummary[];
  nextCursor: string | null;
};

export type OwnedAgentQueryErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "agent_deleted"
  | "cursor_invalid"
  | "limit_invalid";

export type OwnedAgentQueryErrorData = {
  code: OwnedAgentQueryErrorCode;
  message: string;
};

export class OwnedAgentQueryError extends ConvexError<OwnedAgentQueryErrorData> {
  readonly code: OwnedAgentQueryErrorCode;

  constructor(code: OwnedAgentQueryErrorCode, message: string) {
    super({ code, message });
    this.code = code;
  }
}

const fail = (
  code: OwnedAgentQueryErrorCode,
  message: string,
): never => {
  throw new OwnedAgentQueryError(code, message);
};

const ownedAgentStatusValidator = v.union(
  v.literal("active"),
  v.literal("paused"),
);

export const ownedAgentSummaryValidator = v.object({
  agentId: v.id("agents"),
  displayName: v.string(),
  status: ownedAgentStatusValidator,
  createdAt: v.number(),
  updatedAt: v.number(),
  renameRequired: v.optional(v.literal(true)),
});

export const ownedAgentProfileValidator = v.object({
  agentId: v.id("agents"),
  displayName: v.string(),
  status: ownedAgentStatusValidator,
  createdAt: v.number(),
  updatedAt: v.number(),
  renameRequired: v.optional(v.literal(true)),
  findMe: v.string(),
  tasteControls: tasteControlsDocument,
  advancedPersonality: v.optional(v.string()),
  configuredDailyActionLimit: v.optional(v.number()),
});

export const ownedAgentListArgsValidator = v.object({
  cursor: v.optional(v.string()),
  limit: v.optional(v.number()),
});

export const ownedAgentListReturnsValidator = v.object({
  items: v.array(ownedAgentSummaryValidator),
  nextCursor: v.union(v.string(), v.null()),
});

export const ownedAgentProfileArgsValidator = v.object({
  agentId: v.id("agents"),
});

export const ownedAgentProfileReturnsValidator = ownedAgentProfileValidator;

type CursorPayload = {
  version: 1;
  createdAt: number;
  agentId: string;
};

type DecodedAgentCursor = {
  orderKey: string;
};

const MAX_CURSOR_CHARS = 1024;

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const fromHex = (value: string): Uint8Array<ArrayBuffer> | null => {
  if (
    value.length === 0 ||
    value.length % 2 !== 0 ||
    !/^[0-9a-f]+$/.test(value)
  ) {
    return null;
  }
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

export const sha256 = async (value: string): Promise<ArrayBuffer> =>
  globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );

const ownerCursorScope = async (ownerSubjectId: string): Promise<string> => {
  const digest = new Uint8Array(
    await sha256(`fuzzypillow-agent-cursor-owner-v1:${ownerSubjectId}`),
  );
  return `agent-owner:${toHex(digest)}`;
};

const cursorKey = async (scope: string): Promise<CryptoKey> =>
  globalThis.crypto.subtle.importKey(
    "raw",
    await sha256(`fuzzypillow-agent-cursor-key-v1:${scope}`),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );

const encodeOwnedAgentCursor = async (
  ownerSubjectId: string,
  createdAt: number,
  agentId: string,
): Promise<string> => {
  const scope = await ownerCursorScope(ownerSubjectId);
  const payload: CursorPayload = { version: 1, createdAt, agentId };
  const iv = new Uint8Array(
    (
      await sha256(
        `fuzzypillow-agent-cursor-iv-v1:${scope}:${createdAt}:${agentId}`,
      )
    ).slice(0, 12),
  );
  const ciphertext = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(scope) },
      await cursorKey(scope),
      new TextEncoder().encode(JSON.stringify(payload)),
    ),
  );
  const envelope = new Uint8Array(1 + iv.length + ciphertext.length);
  envelope[0] = 1;
  envelope.set(iv, 1);
  envelope.set(ciphertext, 1 + iv.length);
  return toHex(envelope);
};

const decodeOwnedAgentCursor = async (
  ctx: AgentQueryCtx,
  ownerSubjectId: string,
  cursor: string,
): Promise<DecodedAgentCursor> => {
  const invalid = (): never =>
    fail("cursor_invalid", "cursor is not a valid agent cursor");
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_CHARS) return invalid();
  const envelope = fromHex(cursor);
  if (envelope === null) return invalid();
  if (envelope[0] !== 1 || envelope.length <= 13) return invalid();
  const scope = await ownerCursorScope(ownerSubjectId);
  let plaintext: ArrayBuffer | undefined;
  try {
    plaintext = await globalThis.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: envelope.slice(1, 13),
        additionalData: new TextEncoder().encode(scope),
      },
      await cursorKey(scope),
      envelope.slice(13),
    );
  } catch {
    return invalid();
  }
  if (plaintext === undefined) return invalid();
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return invalid();
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    Object.keys(payload).sort().join(",") !== "agentId,createdAt,version" ||
    (payload as CursorPayload).version !== 1 ||
    !Number.isSafeInteger((payload as CursorPayload).createdAt) ||
    (payload as CursorPayload).createdAt < 0 ||
    typeof (payload as CursorPayload).agentId !== "string"
  ) {
    return invalid();
  }
  const normalized = ctx.db.normalizeId(
    "agents",
    (payload as CursorPayload).agentId,
  );
  if (normalized === null) return invalid();
  return {
    orderKey: makePublicOrderKey(
      (payload as CursorPayload).createdAt,
      String(normalized),
    ),
  };
};

const requireOwnedReader = async (
  ctx: AgentQueryCtx,
  resolver: IdentityResolver,
): Promise<string> => {
  const decision = await requireReader(ctx, resolver);
  if (!decision.allowed) {
    return fail(decision.code, "agent access is not authorized");
  }
  return decision.subjectId;
};

const validateListArgs = (rawArgs: unknown): OwnedAgentListArgs => {
  if (rawArgs === undefined) return {};
  if (
    typeof rawArgs !== "object" ||
    rawArgs === null ||
    Array.isArray(rawArgs)
  ) {
    fail("limit_invalid", "agent list arguments are invalid");
  }
  const args = rawArgs as Record<string, unknown>;
  if (Object.keys(args).some((key) => key !== "cursor" && key !== "limit")) {
    fail("cursor_invalid", "cursor is not a valid agent cursor");
  }
  const cursor = args.cursor;
  if (cursor !== undefined) {
    if (typeof cursor !== "string") {
      return fail("cursor_invalid", "cursor is not a valid agent cursor");
    }
    if (cursor.length === 0 || cursor.length > MAX_CURSOR_CHARS) {
      return fail("cursor_invalid", "cursor is not a valid agent cursor");
    }
  }
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== "number") {
      return fail("limit_invalid", "limit must be a positive bounded integer");
    }
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS
    ) {
      return fail("limit_invalid", "limit must be a positive bounded integer");
    }
  }
  return {
    ...(cursor === undefined ? {} : { cursor: cursor as string }),
    ...(limit === undefined ? {} : { limit: limit as number }),
  };
};

const readOwnedStatusPage = async (
  ctx: AgentQueryCtx,
  ownerSubjectId: string,
  status: "active" | "paused",
  cursor: DecodedAgentCursor | null,
  limit: number,
) =>
  ctx.db
    .query("agents")
    .withIndex("by_ownerSubjectId_and_status_and_orderKey", (query) => {
      const scoped = query
        .eq("ownerSubjectId", ownerSubjectId)
        .eq("status", status);
      return cursor === null ? scoped : scoped.lt("orderKey", cursor.orderKey);
    })
    .order("desc")
    .take(limit + 1);

/** Owner-private descending list. The internal order key never enters a frame. */
export const listOwnedAgents = async (
  ctx: AgentQueryCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<OwnedAgentListPage> => {
  const ownerSubjectId = await requireOwnedReader(ctx, resolver);
  const args = validateListArgs(rawArgs);
  const limit = args.limit ?? agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS;
  const cursor =
    args.cursor === undefined
      ? null
      : await decodeOwnedAgentCursor(ctx, ownerSubjectId, args.cursor);
  const active = await readOwnedStatusPage(
    ctx,
    ownerSubjectId,
    "active",
    cursor,
    limit,
  );
  const paused = await readOwnedStatusPage(
    ctx,
    ownerSubjectId,
    "paused",
    cursor,
    limit,
  );
  const candidates = [...active, ...paused].sort((left, right) =>
    left.orderKey < right.orderKey ? 1 : left.orderKey > right.orderKey ? -1 : 0,
  );
  const page = candidates.slice(0, limit);
  const items = page.map((agent) => {
    const projection = projectOwnedAgentSummary(agent, ownerSubjectId);
    if (projection === null) {
      throw new Error("the owner agent index returned an invalid record");
    }
    return projection;
  });
  const last = page.at(-1);
  return {
    items,
    nextCursor:
      candidates.length > limit && last !== undefined
        ? await encodeOwnedAgentCursor(
            ownerSubjectId,
            last.createdAt,
            String(last._id),
          )
        : null,
  };
};

/** Owner-private full profile. Missing and cross-owner targets deny identically. */
export const readOwnedAgentProfile = async (
  ctx: AgentQueryCtx,
  resolver: IdentityResolver,
  rawAgentId: string,
): Promise<OwnedAgentProfile> => {
  const ownerSubjectId = await requireOwnedReader(ctx, resolver);
  const agentId = ctx.db.normalizeId("agents", rawAgentId);
  const unavailable = (): never => fail("denied", "agent is not available");
  if (agentId === null) return unavailable();
  const agent = await ctx.db.get("agents", agentId);
  if (agent === null || agent.ownerSubjectId !== ownerSubjectId) {
    return unavailable();
  }
  if (agent.status === "deleted") {
    return fail("agent_deleted", "agent has been deleted");
  }
  const projection = projectOwnedAgentProfile(agent, ownerSubjectId);
  if (projection === null) return unavailable();
  return projection;
};
