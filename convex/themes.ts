import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import { queryGeneric } from "convex/server";
import { v } from "convex/values";
import { hasSavedThemeDraft } from "./communityModel";
import {
  requireAdmin,
  type AuthorizationDecision,
  type DenialCode,
  type IdentityResolver,
} from "./identity";
import schema from "./schema";
import {
  normalizeThemeTokens,
  PRESET_TOKENS,
  themeLimits,
  validateThemeTokens,
  validateThemeTokensForPublish,
  type ContrastPairResult,
  type ThemeTokensV1,
  type TokenIssue,
} from "./themeModel";

export type ThemeDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type ThemeQueryCtx = GenericQueryCtx<ThemeDataModel>;
export type ThemeMutationCtx = GenericMutationCtx<ThemeDataModel>;
export type ThemeVersionId =
  ThemeDataModel["themeVersions"]["document"]["_id"];

export type ThemeErrorCode =
  | DenialCode
  | "tokens_invalid"
  | "contrast_failure"
  | "draft_missing"
  | "revert_target_is_current"
  | "revert_target_unknown"
  | "cursor_invalid"
  | "invalid_timestamp";

export type ThemeErrorDetails =
  | { issues: TokenIssue[] }
  | { pairs: ContrastPairResult[] };

export class ThemePersistenceError extends Error {
  readonly code: ThemeErrorCode;
  readonly details?: ThemeErrorDetails;

  constructor(
    code: ThemeErrorCode,
    message: string,
    details?: ThemeErrorDetails,
  ) {
    super(message);
    this.name = "ThemePersistenceError";
    this.code = code;
    this.details = details;
  }
}

const fail = (
  code: ThemeErrorCode,
  message: string,
  details?: ThemeErrorDetails,
): never => {
  throw new ThemePersistenceError(code, message, details);
};

export type PublishedThemeFrame =
  | { state: "preset"; tokens: ThemeTokensV1 }
  | {
      state: "published";
      versionNumber: number;
      tokens: ThemeTokensV1;
      publishedAt: number;
    };

export type AdminThemeDraftFrame =
  | { state: "empty" }
  | {
      state: "saved";
      draftTokens: ThemeTokensV1;
      draftUpdatedAt: number;
      draftUpdatedByHandle: string;
    };

export type ThemeVersionListItem = {
  versionNumber: number;
  publishedAt: number;
  revertedFromVersionId?: ThemeVersionId;
  tokens: ThemeTokensV1;
  isCurrent: boolean;
};

export type ThemeHistoryPage = {
  items: ThemeVersionListItem[];
  nextCursor: string | null;
};

export const themeTokensValidator = v.object({
  schemaVersion: v.literal(1),
  palette: v.object({
    background: v.string(),
    surface: v.string(),
    ink: v.string(),
    inkMuted: v.string(),
    accent: v.string(),
    accentInk: v.string(),
    rule: v.string(),
    focus: v.string(),
  }),
  typography: v.object({
    heading: v.union(
      v.literal("geometric"),
      v.literal("grotesque"),
      v.literal("serif"),
      v.literal("mono"),
    ),
    body: v.union(
      v.literal("sans"),
      v.literal("serif"),
      v.literal("mono"),
    ),
    scaleRatio: v.union(
      v.literal(1.125),
      v.literal(1.2),
      v.literal(1.25),
      v.literal(1.333),
    ),
    baseFontSizePx: v.union(
      v.literal(16),
      v.literal(17),
      v.literal(18),
    ),
  }),
  spacing: v.object({
    scale: v.union(
      v.literal("compact"),
      v.literal("normal"),
      v.literal("airy"),
    ),
    measure: v.union(
      v.literal("narrow"),
      v.literal("normal"),
      v.literal("wide"),
    ),
  }),
  border: v.object({
    weightPx: v.union(v.literal(1), v.literal(2), v.literal(3)),
  }),
  density: v.union(v.literal("compact"), v.literal("comfortable")),
  accents: v.object({
    geometry: v.union(
      v.literal("none"),
      v.literal("circle"),
      v.literal("bar"),
      v.literal("quarterArc"),
    ),
  }),
});

const publishedThemeReturns = v.union(
  v.object({
    state: v.literal("preset"),
    tokens: themeTokensValidator,
  }),
  v.object({
    state: v.literal("published"),
    versionNumber: v.number(),
    tokens: themeTokensValidator,
    publishedAt: v.number(),
  }),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireTimestamp = (now: number): void => {
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("invalid_timestamp", "now must be a non-negative safe integer");
  }
};

const readThemeState = async (ctx: ThemeQueryCtx) =>
  ctx.db
    .query("themeState")
    .withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    )
    .unique();

const requireThemeAdmin = async (
  ctx: ThemeQueryCtx | ThemeMutationCtx,
  resolver: IdentityResolver,
): Promise<Extract<AuthorizationDecision, { allowed: true }>> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    return fail(decision.code, "administrator authorization is required");
  }
  return decision;
};

const hasSavedDraft = (state: unknown): boolean => {
  try {
    return hasSavedThemeDraft(
      state as {
        draftTokens?: unknown;
        draftUpdatedAt?: unknown;
        draftUpdatedBy?: unknown;
        draftUpdatedByHandle?: unknown;
      },
    );
  } catch {
    return fail("tokens_invalid", "the saved theme draft is structurally invalid");
  }
};

const tokensInvalid = (errors: TokenIssue[]): never =>
  fail("tokens_invalid", "theme tokens failed validation", { issues: errors });

const validateDraftTokens = (
  rawTokens: unknown,
): { tokens: ThemeTokensV1; warnings: ContrastPairResult[] } => {
  const validation = validateThemeTokens(rawTokens);
  if (!validation.valid) return tokensInvalid(validation.errors);
  const tokens = normalizeThemeTokens(rawTokens);
  if (tokens === null) {
    return tokensInvalid([{ path: "", code: "bad_enum" }]);
  }
  return { tokens, warnings: validation.warnings };
};

const validateForPublish = (rawTokens: unknown): ThemeTokensV1 => {
  const validation = validateThemeTokensForPublish(rawTokens);
  if (!validation.valid) {
    if (validation.errors.length > 0) return tokensInvalid(validation.errors);
    return fail(
      "contrast_failure",
      "theme tokens do not meet the published contrast floors",
      { pairs: validation.contrastFailures },
    );
  }
  const tokens = normalizeThemeTokens(rawTokens);
  if (tokens === null) {
    return tokensInvalid([{ path: "", code: "bad_enum" }]);
  }
  return tokens;
};

const nextVersionNumber = async (ctx: ThemeMutationCtx): Promise<number> => {
  const latest = await ctx.db
    .query("themeVersions")
    .withIndex("by_versionNumber", (query) =>
      query.gte("versionNumber", 1),
    )
    .order("desc")
    .first();
  const current = latest?.versionNumber ?? 0;
  if (!Number.isSafeInteger(current) || current < 0) {
    fail("tokens_invalid", "theme version history is not ordered");
  }
  return current + 1;
};

const setPublishedPointer = async (
  ctx: ThemeMutationCtx,
  state: Awaited<ReturnType<typeof readThemeState>>,
  versionId: ThemeVersionId,
): Promise<void> => {
  if (state == null) {
    await ctx.db.insert("themeState", {
      singletonKey: "community",
      publishedVersionId: versionId,
    });
    return;
  }
  await ctx.db.patch("themeState", state._id, {
    publishedVersionId: versionId,
  });
};

/** Public projection. Invalid stored state safely falls back to the preset. */
export const readPublishedTheme = async (
  ctx: ThemeQueryCtx,
): Promise<PublishedThemeFrame> => {
  const state = await readThemeState(ctx);
  if (state == null || state.publishedVersionId === undefined) {
    return { state: "preset", tokens: PRESET_TOKENS };
  }
  const version = await ctx.db.get("themeVersions", state.publishedVersionId);
  if (
    version === null ||
    !Number.isSafeInteger(version.versionNumber) ||
    version.versionNumber < 1 ||
    !Number.isSafeInteger(version.publishedAt) ||
    version.publishedAt < 0
  ) {
    return { state: "preset", tokens: PRESET_TOKENS };
  }
  const tokens = normalizeThemeTokens(version.tokens);
  if (tokens === null || !validateThemeTokensForPublish(tokens).valid) {
    return { state: "preset", tokens: PRESET_TOKENS };
  }
  return {
    state: "published",
    versionNumber: version.versionNumber,
    tokens,
    publishedAt: version.publishedAt,
  };
};

/** Admin-only draft projection. The subject id and private bookkeeping are omitted. */
export const readAdminThemeDraft = async (
  ctx: ThemeQueryCtx,
  resolver: IdentityResolver,
): Promise<AdminThemeDraftFrame> => {
  await requireThemeAdmin(ctx, resolver);
  const state = await readThemeState(ctx);
  if (
    state == null ||
    !("draftTokens" in state) ||
    !hasSavedDraft(state)
  ) {
    return { state: "empty" };
  }
  const tokens = normalizeThemeTokens(state.draftTokens);
  if (tokens === null) {
    return tokensInvalid([{ path: "draftTokens", code: "bad_enum" }]);
  }
  return {
    state: "saved",
    draftTokens: tokens,
    draftUpdatedAt: state.draftUpdatedAt,
    draftUpdatedByHandle: state.draftUpdatedByHandle,
  };
};

/** Save the shared draft wholesale. Client-supplied identity fields are forbidden. */
export const saveThemeDraft = async (
  ctx: ThemeMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<{ draftUpdatedAt: number; warnings: ContrastPairResult[] }> => {
  const admin = await requireThemeAdmin(ctx, resolver);
  if (admin.publicDisplayHandle === undefined) {
    return fail("denied", "administrator authorization is required");
  }
  requireTimestamp(now);
  if (
    !isRecord(rawArgs) ||
    Object.keys(rawArgs).length !== 1 ||
    !Object.hasOwn(rawArgs, "tokens")
  ) {
    return tokensInvalid([{ path: "tokens", code: "missing_key" }]);
  }
  const { tokens, warnings } = validateDraftTokens(rawArgs.tokens);
  const state = await readThemeState(ctx);
  if (state == null) {
    await ctx.db.insert("themeState", {
      singletonKey: "community",
      draftTokens: tokens,
      draftUpdatedAt: now,
      draftUpdatedBy: admin.subjectId,
      draftUpdatedByHandle: admin.publicDisplayHandle,
    });
  } else {
    await ctx.db.patch("themeState", state._id, {
      draftTokens: tokens,
      draftUpdatedAt: now,
      draftUpdatedBy: admin.subjectId,
      draftUpdatedByHandle: admin.publicDisplayHandle,
    });
  }
  return { draftUpdatedAt: now, warnings };
};

/** Discard the shared saved draft without changing the published pointer. */
export const discardThemeDraft = async (
  ctx: ThemeMutationCtx,
  resolver: IdentityResolver,
): Promise<{ state: "discarded" }> => {
  await requireThemeAdmin(ctx, resolver);
  const state = await readThemeState(ctx);
  if (state == null) return { state: "discarded" };
  await ctx.db.replace("themeState", state._id, {
    singletonKey: "community",
    ...(state.publishedVersionId === undefined
      ? {}
      : { publishedVersionId: state.publishedVersionId }),
  });
  return { state: "discarded" };
};

/** Publish only the persisted draft. There is intentionally no token argument. */
export const publishThemeDraft = async (
  ctx: ThemeMutationCtx,
  resolver: IdentityResolver,
  now: number,
): Promise<{ versionNumber: number; publishedAt: number }> => {
  const admin = await requireThemeAdmin(ctx, resolver);
  requireTimestamp(now);
  const state = await readThemeState(ctx);
  if (
    state == null ||
    !("draftTokens" in state) ||
    !hasSavedDraft(state)
  ) {
    return fail("draft_missing", "save a theme draft before publishing");
  }
  const tokens = validateForPublish(state.draftTokens);
  const versionNumber = await nextVersionNumber(ctx);
  const versionId = await ctx.db.insert("themeVersions", {
    versionNumber,
    tokens,
    publishedBy: admin.subjectId,
    publishedAt: now,
  });
  await setPublishedPointer(ctx, state, versionId);
  return { versionNumber, publishedAt: now };
};

const decodeHistoryCursor = (cursor: string): number => {
  const match = /^theme-v1:([1-9][0-9]*)$/.exec(cursor);
  if (match === null || cursor.length > 64) {
    return fail("cursor_invalid", "cursor is not a valid theme history cursor");
  }
  const versionNumber = Number(match[1]);
  if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
    return fail("cursor_invalid", "cursor is not a valid theme history cursor");
  }
  return versionNumber;
};

const encodeHistoryCursor = (versionNumber: number): string =>
  `theme-v1:${versionNumber}`;

/** Bounded admin-only descending history. Publisher subject ids are never projected. */
export const listThemeVersions = async (
  ctx: ThemeQueryCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<ThemeHistoryPage> => {
  await requireThemeAdmin(ctx, resolver);
  const args = rawArgs === undefined ? {} : rawArgs;
  if (
    !isRecord(args) ||
    Object.keys(args).some((key) => key !== "cursor")
  ) {
    return fail("cursor_invalid", "cursor is not a valid theme history cursor");
  }
  let cursor: number | null = null;
  if (Object.hasOwn(args, "cursor")) {
    if (typeof args.cursor !== "string") {
      return fail("cursor_invalid", "cursor is not a valid theme history cursor");
    }
    cursor = decodeHistoryCursor(args.cursor);
  }
  const state = await readThemeState(ctx);
  const records = await ctx.db
    .query("themeVersions")
    .withIndex("by_versionNumber", (query) =>
      cursor === null
        ? query.gte("versionNumber", 1)
        : query.lt("versionNumber", cursor),
    )
    .order("desc")
    .take(themeLimits.MAX_THEME_HISTORY_ITEMS + 1);
  const page = records.slice(0, themeLimits.MAX_THEME_HISTORY_ITEMS);
  const items = page.map((version) => {
    const tokens = normalizeThemeTokens(version.tokens);
    if (tokens === null) {
      throw new ThemePersistenceError(
        "tokens_invalid",
        "theme history contains invalid tokens",
        {
          issues: [
            {
              path: `themeVersions.${version.versionNumber}`,
              code: "bad_enum",
            },
          ],
        },
      );
    }
    return {
      versionNumber: version.versionNumber,
      publishedAt: version.publishedAt,
      ...(version.revertedFromVersionId === undefined
        ? {}
        : { revertedFromVersionId: version.revertedFromVersionId }),
      tokens,
      isCurrent:
        state?.publishedVersionId !== undefined &&
        state.publishedVersionId === version._id,
    };
  });
  const last = page.at(-1);
  return {
    items,
    nextCursor:
      records.length > themeLimits.MAX_THEME_HISTORY_ITEMS &&
      last !== undefined
        ? encodeHistoryCursor(last.versionNumber)
        : null,
  };
};

/** Revert by creating a new immutable version; existing history is never rewritten. */
export const revertThemeToVersion = async (
  ctx: ThemeMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<{
  versionNumber: number;
  revertedFromVersionId: ThemeVersionId;
}> => {
  const admin = await requireThemeAdmin(ctx, resolver);
  requireTimestamp(now);
  if (
    !isRecord(rawArgs) ||
    Object.keys(rawArgs).length !== 1 ||
    !Object.hasOwn(rawArgs, "targetVersionNumber")
  ) {
    return fail(
      "revert_target_unknown",
      "the requested theme version is not available",
    );
  }
  const rawTargetVersionNumber = rawArgs.targetVersionNumber;
  if (
    typeof rawTargetVersionNumber !== "number" ||
    !Number.isSafeInteger(rawTargetVersionNumber) ||
    rawTargetVersionNumber < 1
  ) {
    return fail(
      "revert_target_unknown",
      "the requested theme version is not available",
    );
  }
  const targetVersionNumber = rawTargetVersionNumber;
  const state = await readThemeState(ctx);
  const target = await ctx.db
    .query("themeVersions")
    .withIndex("by_versionNumber", (query) =>
      query.eq("versionNumber", targetVersionNumber),
    )
    .unique();
  if (target == null) {
    return fail(
      "revert_target_unknown",
      "the requested theme version is not available",
    );
  }
  if (state?.publishedVersionId === target._id) {
    return fail(
      "revert_target_is_current",
      "the requested theme version is already current",
    );
  }
  const tokens = validateForPublish(target.tokens);
  const versionNumber = await nextVersionNumber(ctx);
  const versionId = await ctx.db.insert("themeVersions", {
    versionNumber,
    tokens,
    publishedBy: admin.subjectId,
    publishedAt: now,
    revertedFromVersionId: target._id,
  });
  await setPublishedPointer(ctx, state, versionId);
  return { versionNumber, revertedFromVersionId: target._id };
};

/**
 * Public query. Convex subscriptions re-run it after each published pointer
 * change, so clients receive either the preset or the latest published frame.
 */
export const publishedTheme = queryGeneric({
  args: v.object({}),
  returns: publishedThemeReturns,
  handler: async (ctx) => readPublishedTheme(ctx),
});
