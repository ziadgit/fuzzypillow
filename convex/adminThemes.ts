import { mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import {
  discardThemeDraft as discardThemeDraftBoundary,
  listThemeVersions as listThemeVersionsBoundary,
  publishThemeDraft as publishThemeDraftBoundary,
  readAdminThemeDraft,
  revertThemeToVersion as revertThemeToVersionBoundary,
  saveThemeDraft as saveThemeDraftBoundary,
  ThemePersistenceError,
  themeTokensValidator,
  type ThemeErrorCode,
  type ThemeErrorDetails,
  type ThemeMutationCtx,
  type ThemeQueryCtx,
} from "./themes";
import { workOsIdentityResolver } from "./workosIdentity";

type ThemeOperationResult<Result> =
  | { ok: true; value: Result }
  | {
      ok: false;
      error: { code: ThemeErrorCode; details?: ThemeErrorDetails };
    };

const contrastPairReturns = v.object({
  pair: v.string(),
  ratio: v.number(),
  floor: v.number(),
  pass: v.boolean(),
});

const tokenIssueReturns = v.object({
  path: v.string(),
  code: v.union(
    v.literal("unknown_key"),
    v.literal("missing_key"),
    v.literal("bad_enum"),
    v.literal("bad_number"),
    v.literal("bad_color"),
    v.literal("bad_schema_version"),
  ),
});

const themeErrorDetailsReturns = v.union(
  v.object({ issues: v.array(tokenIssueReturns) }),
  v.object({ pairs: v.array(contrastPairReturns) }),
);

const themeErrorReturns = v.object({
  code: v.union(
    v.literal("unauthenticated"),
    v.literal("denied"),
    v.literal("account_inactive"),
    v.literal("tokens_invalid"),
    v.literal("contrast_failure"),
    v.literal("draft_missing"),
    v.literal("revert_target_is_current"),
    v.literal("revert_target_unknown"),
    v.literal("cursor_invalid"),
    v.literal("invalid_timestamp"),
  ),
  details: v.optional(themeErrorDetailsReturns),
});

const adminThemeDraftValueReturns = v.union(
  v.object({ state: v.literal("empty") }),
  v.object({
    state: v.literal("saved"),
    draftTokens: themeTokensValidator,
    draftUpdatedAt: v.number(),
    draftUpdatedByHandle: v.string(),
  }),
);

const adminThemeHistoryValueReturns = v.object({
  items: v.array(
    v.object({
      versionNumber: v.number(),
      publishedAt: v.number(),
      revertedFromVersionId: v.optional(v.id("themeVersions")),
      tokens: themeTokensValidator,
      isCurrent: v.boolean(),
    }),
  ),
  nextCursor: v.union(v.string(), v.null()),
});

const saveThemeDraftValueReturns = v.object({
  draftUpdatedAt: v.number(),
  warnings: v.array(contrastPairReturns),
});

const discardThemeDraftValueReturns = v.object({
  state: v.literal("discarded"),
});

const publishThemeDraftValueReturns = v.object({
  versionNumber: v.number(),
  publishedAt: v.number(),
});

const revertThemeToVersionValueReturns = v.object({
  versionNumber: v.number(),
  revertedFromVersionId: v.id("themeVersions"),
});

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<ThemeOperationResult<Result>> => {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    if (error instanceof ThemePersistenceError) {
      const details = error.details;
      return {
        ok: false,
        error: {
          code: error.code,
          ...(details === undefined ? {} : { details }),
        },
      };
    }
    throw error;
  }
};

/** Admin-only draft projection. The principal and draft bookkeeping stay private. */
export const adminThemeDraft = queryGeneric({
  args: v.object({}),
  returns: v.union(
    v.object({ ok: v.literal(true), value: adminThemeDraftValueReturns }),
    v.object({ ok: v.literal(false), error: themeErrorReturns }),
  ),
  handler: async (ctx) =>
    withTransportErrors(() =>
      readAdminThemeDraft(
        ctx as unknown as ThemeQueryCtx,
        workOsIdentityResolver,
      ),
    ),
});

/** Admin-only bounded history. Publisher identities never enter the frame. */
export const listThemeVersions = queryGeneric({
  // The boundary accepts an optional cursor. Domain validation owns the exact
  // shape so an invalid cursor keeps its stable typed error across transport.
  args: v.object({ cursor: v.optional(v.any()) }),
  returns: v.union(
    v.object({ ok: v.literal(true), value: adminThemeHistoryValueReturns }),
    v.object({ ok: v.literal(false), error: themeErrorReturns }),
  ),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      listThemeVersionsBoundary(
        ctx as unknown as ThemeQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** Save the whole closed token object after server-side validation. */
export const saveThemeDraft = mutationGeneric({
  // The closed theme domain, rather than an early transport validator, owns
  // malformed-token diagnostics so clients receive tokens_invalid with paths.
  args: v.object({ tokens: v.any() }),
  returns: v.union(
    v.object({ ok: v.literal(true), value: saveThemeDraftValueReturns }),
    v.object({ ok: v.literal(false), error: themeErrorReturns }),
  ),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      saveThemeDraftBoundary(
        ctx as unknown as ThemeMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Discard the persisted draft without changing the published pointer. */
export const discardThemeDraft = mutationGeneric({
  args: v.object({}),
  returns: v.union(
    v.object({ ok: v.literal(true), value: discardThemeDraftValueReturns }),
    v.object({ ok: v.literal(false), error: themeErrorReturns }),
  ),
  handler: async (ctx) =>
    withTransportErrors(() =>
      discardThemeDraftBoundary(
        ctx as unknown as ThemeMutationCtx,
        workOsIdentityResolver,
      ),
    ),
});

/** Publish only the persisted draft. There is deliberately no token argument. */
export const publishThemeDraft = mutationGeneric({
  args: v.object({}),
  returns: v.union(
    v.object({ ok: v.literal(true), value: publishThemeDraftValueReturns }),
    v.object({ ok: v.literal(false), error: themeErrorReturns }),
  ),
  handler: async (ctx) =>
    withTransportErrors(() =>
      publishThemeDraftBoundary(
        ctx as unknown as ThemeMutationCtx,
        workOsIdentityResolver,
        Date.now(),
      ),
    ),
});

/** Revert by creating a new immutable version from an earlier version. */
export const revertThemeToVersion = mutationGeneric({
  // Domain validation preserves stable target errors for malformed requests.
  args: v.object({ targetVersionNumber: v.any() }),
  returns: v.union(
    v.object({ ok: v.literal(true), value: revertThemeToVersionValueReturns }),
    v.object({ ok: v.literal(false), error: themeErrorReturns }),
  ),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      revertThemeToVersionBoundary(
        ctx as unknown as ThemeMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});
