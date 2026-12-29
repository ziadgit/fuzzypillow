import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
  WithoutSystemFields,
} from "convex/server";
import { safetyLimits } from "./communityModel";
import { makePublicOrderKey } from "./publicOrder";
import schema from "./schema";

export type WakeDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type WakeMutationCtx = GenericMutationCtx<WakeDataModel>;
export type WakeQueryCtx = GenericQueryCtx<WakeDataModel>;

type AgentId = WakeDataModel["agents"]["document"]["_id"];
type AgentDocument = WakeDataModel["agents"]["document"];
type WithoutOrderKey<Document> = Document extends unknown
  ? Omit<Document, "orderKey">
  : never;
type AgentRunInsert = WithoutOrderKey<
  WithoutSystemFields<WakeDataModel["agentRuns"]["document"]>
>;
type AgentRun = WakeDataModel["agentRuns"]["document"];
type AgentRunId = WakeDataModel["agentRuns"]["document"]["_id"];
type ArticleId = WakeDataModel["candidateArticles"]["document"]["_id"];
type CommentId = WakeDataModel["comments"]["document"]["_id"];
type PostId = WakeDataModel["posts"]["document"]["_id"];
type UsageAccount = WakeDataModel["usageAccounts"]["document"];
type UsageAccountId = UsageAccount["_id"];
type UsageReservation = WakeDataModel["usageReservations"]["document"];
type UsageReservationId = UsageReservation["_id"];
type TasteControls = WakeDataModel["agents"]["document"]["tasteControls"];

export const wakeLimits = {
  MAX_CANDIDATES_PER_WAKE: 10,
  MAX_SHELF_SELECTION_SCAN: 1_000,
  MAX_SHARE_REASON_CHARS: 480,
  ONE_LINE_REASON_CHARS: 140,
  OUTPUT_TOKEN_FLOOR_ONE_LINE: 128,
  /** Low on purpose, so the character bound stays inside the input-token cap. */
  PROMPT_CHARS_PER_TOKEN_CONSERVATIVE: 2,
  MAX_REQUEST_KEY_CHARS: 128,
  MAX_PERIOD_KEY_CHARS: 64,
  MAX_CURRENCY_CHARS: 16,
  MAX_PRICE_VERSION_CHARS: 128,
  MAX_PROVIDER_LABEL_CHARS: 80,
  MAX_PAUSE_CANCEL_SCAN: 100,
  MAX_ROLLOVER_CARRY_SCAN: 100,
  MAX_CONVERSATION_SOURCE_LOOKUP: 100,
  MAX_COPY_SCRUB_TRANSACTION_BYTES: 8 * 1024 * 1024,
  PROFILE_COPY_SCRUB_BATCH: 50,
  MIN_MODEL_CALL_TIMEOUT_MS: 1_000,
  MAX_MODEL_CALL_TIMEOUT_MS: 120_000,
  /** Added to a call's own timeout before an admin may recover it. */
  STALE_CALL_GRACE_MS: 30_000,
  MAX_RUN_HISTORY_PAGE_ITEMS: 20,
  MAX_BREACHED_ACCOUNTS: 50,
} as const;

export class WakeModelError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "WakeModelError";
    this.code = code;
    this.details = details;
  }
}

export const requireSafeInteger = (
  value: unknown,
  field: string,
  minimum = 0,
): number => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  ) {
    throw new WakeModelError(
      "invalid_wake_model_field",
      `${field} must be a safe integer greater than or equal to ${minimum}`,
    );
  }
  return value;
};

/** Every ledger account or reservation mutation must validate units before writing. */
export const assertLedgerUnits = (
  units: Readonly<Record<string, number>>,
): void => {
  for (const [field, value] of Object.entries(units)) {
    requireSafeInteger(value, field);
  }
};

export const requireText = (value: unknown, field: string, maxChars: number): string => {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maxChars
  ) {
    throw new WakeModelError(
      "invalid_wake_model_field",
      `${field} must be non-empty bounded text`,
    );
  }
  return value;
};

const requireAgentScope = (
  scope: "global" | "agent",
  agentId: AgentId | undefined,
): void => {
  if (scope === "global" && agentId !== undefined) {
    throw new WakeModelError(
      "invalid_usage_account_scope",
      "a global usage account cannot have an agentId",
    );
  }
  if (scope === "agent" && agentId === undefined) {
    throw new WakeModelError(
      "invalid_usage_account_scope",
      "an agent usage account requires an agentId",
    );
  }
};

export type ConversationCommentInput = {
  sourceCommentId: CommentId;
  authorKind: "human" | "agent";
  displayName?: string;
  body: string;
};

export type ConversationThreadInput = {
  threadRef: string;
  postId: WakeDataModel["posts"]["document"]["_id"];
  post: {
    title: string;
    domain: string;
    sourceName: string;
    reason?: string;
  };
  recentComments: ConversationCommentInput[];
};

export type ConversationPayloadInput = {
  promptVersion: string;
  threadsLead: boolean;
  threads: ConversationThreadInput[];
};

export type ClaimPayloadInput = {
  promptVersion: string;
  profile: {
    findMe: string;
    tasteControls: TasteControls;
    advancedPersonality?: string;
  };
};

export type ClaimedAgentRunInput = {
  agentId: AgentId;
  ownerSubjectId: string;
  requestKey: string;
  trigger: "owner" | "scheduled";
  wakeKind: "owner_shelf" | "scheduled_mixed";
  candidateArticleIds: ArticleId[];
  claimPayload: ClaimPayloadInput;
  conversationPayload?: ConversationPayloadInput;
};

export type ClaimedAgentRunResult =
  | { state: "inserted"; runId: AgentRunId }
  | { state: "existing"; runId: AgentRunId };

export const deriveConversationCopyId = (
  runId: string,
  sourceCommentId: string,
): string => `${runId}:${sourceCommentId}`;

const materializeConversationPayload = (
  runId: string,
  payload: ConversationPayloadInput,
) => {
  const sourceCommentIds: CommentId[] = [];
  const seen = new Set<string>();
  const threads = payload.threads.map((thread) => ({
    ...thread,
    recentComments: thread.recentComments.map((comment) => {
      if (seen.has(comment.sourceCommentId)) {
        throw new WakeModelError(
          "duplicate_conversation_source",
          "a source comment may be copied only once per run",
        );
      }
      seen.add(comment.sourceCommentId);
      sourceCommentIds.push(comment.sourceCommentId);
      return {
        ...comment,
        copyId: deriveConversationCopyId(runId, comment.sourceCommentId),
      };
    }),
  }));
  return {
    payload: { ...payload, threads },
    sourceCommentIds,
  };
};

export type ModerationWakeGate =
  | { held: false }
  | { held: true; record: "failed_run"; failureCode: "moderation_hold" }
  | { held: true; record: "none" };

/**
 * SM-04's gate. Both claim paths check it right after identity and ownership,
 * before status, pause, configuration, budget, or call work. An owner wake
 * records one failed run; a scheduled claim skips without a record.
 */
export const evaluateModerationWakeGate = (
  agent: Pick<WakeDataModel["agents"]["document"], "moderation">,
  trigger: "owner" | "scheduled",
): ModerationWakeGate => {
  if (agent.moderation === undefined) return { held: false };
  return trigger === "owner"
    ? { held: true, record: "failed_run", failureCode: "moderation_hold" }
    : { held: true, record: "none" };
};

/** How many run records this agent already has; an absent counter means none. */
export const priorRunCount = (agent: Pick<AgentDocument, "runCount">): number =>
  requireSafeInteger(agent.runCount ?? 0, "runCount");

/**
 * The only place that inserts a run record, whatever its state, so the agent's
 * `runCount` always matches and every run has its history order key. The agent's
 * `updatedAt` stays put: it dates profile edits.
 */
export const insertAgentRun = async (
  ctx: WakeMutationCtx,
  run: AgentRunInsert,
): Promise<AgentRunId> => {
  const agent = await ctx.db.get("agents", run.agentId);
  if (agent === null) {
    throw new WakeModelError(
      "invalid_run_agent",
      "a run must reference an existing agent",
    );
  }
  const runCount = requireSafeInteger(priorRunCount(agent) + 1, "runCount");
  const runId = await ctx.db.insert("agentRuns", { ...run, orderKey: "" });
  await ctx.db.patch("agentRuns", runId, {
    orderKey: makePublicOrderKey(run.createdAt, runId),
  });
  await ctx.db.patch("agents", agent._id, {
    runCount,
    ...(run.trigger === "scheduled"
      ? { lastScheduledRunAt: run.createdAt }
      : {}),
  });
  return runId;
};

export const insertClaimedAgentRun = async (
  ctx: WakeMutationCtx,
  input: ClaimedAgentRunInput,
  now: number,
): Promise<ClaimedAgentRunResult> => {
  requireText(input.ownerSubjectId, "ownerSubjectId", 256);
  requireText(input.requestKey, "requestKey", wakeLimits.MAX_REQUEST_KEY_CHARS);
  requireSafeInteger(now, "now");
  // Account closure finds unscrubbed profile copies by their non-empty findMe.
  if (input.claimPayload.profile.findMe.trim().length === 0) {
    throw new WakeModelError(
      "invalid_wake_model_field",
      "claimPayload.profile.findMe must be non-empty",
    );
  }
  if (
    input.candidateArticleIds.length > wakeLimits.MAX_CANDIDATES_PER_WAKE ||
    new Set(input.candidateArticleIds).size !== input.candidateArticleIds.length
  ) {
    throw new WakeModelError(
      "invalid_candidate_snapshot",
      "candidateArticleIds must be a unique bounded snapshot",
    );
  }
  if (
    (input.trigger === "owner" && input.wakeKind !== "owner_shelf") ||
    (input.trigger === "scheduled" && input.wakeKind !== "scheduled_mixed")
  ) {
    throw new WakeModelError(
      "invalid_run_trigger",
      "trigger and wakeKind must use their canonical pair",
    );
  }
  if (input.trigger === "owner" && input.conversationPayload !== undefined) {
    throw new WakeModelError(
      "invalid_run_trigger",
      "owner_shelf runs cannot carry a conversation payload",
    );
  }

  const existing = await ctx.db
    .query("agentRuns")
    .withIndex("by_agentId_and_requestKey", (query) =>
      query
        .eq("agentId", input.agentId)
        .eq("requestKey", input.requestKey),
    )
    .unique();
  if (existing !== null) {
    return { state: "existing", runId: existing._id };
  }

  // The claim paths apply the gate first; this stops one that forgets.
  const agent = await ctx.db.get("agents", input.agentId);
  if (
    agent !== null &&
    evaluateModerationWakeGate(agent, input.trigger).held
  ) {
    throw new WakeModelError(
      "moderation_hold",
      "the agent needs a new display name before it can wake",
    );
  }

  const base = {
    agentId: input.agentId,
    ownerSubjectId: input.ownerSubjectId,
    requestKey: input.requestKey,
    state: "claimed" as const,
    candidateArticleIds: input.candidateArticleIds,
    modelCallCount: 0,
    actionCount: 0,
    claimPayload: input.claimPayload,
    createdAt: now,
    updatedAt: now,
  };

  if (input.trigger === "owner") {
    const runId = await insertAgentRun(ctx, {
      ...base,
      trigger: "owner",
      wakeKind: "owner_shelf",
    });
    return { state: "inserted", runId };
  }

  const runId = await insertAgentRun(ctx, {
    ...base,
    trigger: "scheduled",
    wakeKind: "scheduled_mixed",
  });
  if (input.conversationPayload !== undefined) {
    const materialized = materializeConversationPayload(
      runId,
      input.conversationPayload,
    );
    await ctx.db.patch("agentRuns", runId, {
      conversationPayload: materialized.payload,
      conversationCommentSourceIds: materialized.sourceCommentIds,
    });
    for (const sourceCommentId of materialized.sourceCommentIds) {
      const duplicate = await ctx.db
        .query("agentRunConversationSources")
        .withIndex("by_runId_and_sourceCommentId", (query) =>
          query
            .eq("runId", runId)
            .eq("sourceCommentId", sourceCommentId),
        )
        .unique();
      if (duplicate !== null) continue;
      await ctx.db.insert("agentRunConversationSources", {
        runId,
        sourceCommentId,
        copyId: deriveConversationCopyId(runId, sourceCommentId),
        createdAt: now,
      });
    }
    const postIds = new Set(
      materialized.payload.threads.map((thread) => thread.postId),
    );
    for (const postId of postIds) {
      await ctx.db.insert("agentRunConversationPosts", {
        runId,
        postId,
        createdAt: now,
      });
    }
  }
  return { state: "inserted", runId };
};

export type UsageAccountInput = {
  scope: "global" | "agent";
  agentId?: AgentId;
  periodKey: string;
  currency: string;
  minorUnitScale: number;
  hardLimitUnits: number;
  updatedBy: string;
};

export type UsageAccountResult =
  | { state: "inserted"; accountId: UsageAccountId }
  | { state: "existing"; accountId: UsageAccountId };

export const ensureUsageAccount = async (
  ctx: WakeMutationCtx,
  input: UsageAccountInput,
  now: number,
): Promise<UsageAccountResult> => {
  requireAgentScope(input.scope, input.agentId);
  requireText(input.periodKey, "periodKey", wakeLimits.MAX_PERIOD_KEY_CHARS);
  requireText(input.currency, "currency", wakeLimits.MAX_CURRENCY_CHARS);
  requireText(input.updatedBy, "updatedBy", 256);
  requireSafeInteger(input.minorUnitScale, "minorUnitScale", 1);
  assertLedgerUnits({ hardLimitUnits: input.hardLimitUnits });
  requireSafeInteger(now, "now");

  const existing =
    input.scope === "global"
      ? await ctx.db
          .query("usageAccounts")
          .withIndex("by_scope_and_periodKey", (query) =>
            query.eq("scope", "global").eq("periodKey", input.periodKey),
          )
          .unique()
      : await ctx.db
          .query("usageAccounts")
          .withIndex("by_agentId_and_periodKey", (query) =>
            query.eq("agentId", input.agentId!).eq("periodKey", input.periodKey),
          )
          .unique();
  if (existing !== null) {
    if (
      existing.currency !== input.currency ||
      existing.minorUnitScale !== input.minorUnitScale
    ) {
      throw new WakeModelError(
        "usage_account_config_mismatch",
        "an existing usage account cannot change currency or precision",
      );
    }
    return { state: "existing", accountId: existing._id };
  }

  const fields = {
    periodKey: input.periodKey,
    currency: input.currency,
    minorUnitScale: input.minorUnitScale,
    hardLimitUnits: input.hardLimitUnits,
    reservedUnits: 0,
    settledUnits: 0,
    breached: false,
    hardLimitUpdatedAt: now,
    hardLimitUpdatedBy: input.updatedBy,
    updatedAt: now,
  };
  const accountId =
    input.scope === "global"
      ? await ctx.db.insert("usageAccounts", {
          ...fields,
          scope: "global",
        })
      : await ctx.db.insert("usageAccounts", {
          ...fields,
          scope: "agent",
          agentId: input.agentId!,
        });
  return { state: "inserted", accountId };
};

export type ModelPriceSnapshot = {
  providerPriceVersion: string;
  inputPricePerMillionMinorUnits: number;
  outputPricePerMillionMinorUnits: number;
  modelCallTimeoutMs: number;
};

export type UsageReservationInput = {
  runId: AgentRunId;
  accountIds: UsageAccountId[];
  reservedUnits: number;
  currency: string;
  minorUnitScale: number;
  configuration: ModelPriceSnapshot;
};

export type UsageReservationResult =
  | { state: "inserted"; reservationId: UsageReservationId }
  | { state: "existing"; reservationId: UsageReservationId };

export const insertUsageReservation = async (
  ctx: WakeMutationCtx,
  input: UsageReservationInput,
  now: number,
): Promise<UsageReservationResult> => {
  assertLedgerUnits({ reservedUnits: input.reservedUnits });
  requireText(input.currency, "currency", wakeLimits.MAX_CURRENCY_CHARS);
  requireSafeInteger(input.minorUnitScale, "minorUnitScale", 1);
  requireSafeInteger(now, "now");
  if (
    input.accountIds.length !== 2 ||
    new Set(input.accountIds).size !== input.accountIds.length
  ) {
    throw new WakeModelError(
      "invalid_reservation_accounts",
      "a reservation must reference one global and one distinct agent account",
    );
  }
  const run = await ctx.db.get("agentRuns", input.runId);
  if (run === null) {
    throw new WakeModelError(
      "invalid_reservation_run",
      "a reservation must reference an existing agent run",
    );
  }
  const accounts = await Promise.all(
    input.accountIds.map((accountId) =>
      ctx.db.get("usageAccounts", accountId),
    ),
  );
  const globalAccount = accounts.find(
    (account) => account?.scope === "global",
  );
  const agentAccount = accounts.find(
    (account) => account?.scope === "agent",
  );
  if (
    accounts.some((account) => account === null) ||
    globalAccount === undefined ||
    agentAccount === undefined
  ) {
    throw new WakeModelError(
      "invalid_reservation_accounts",
      "a reservation must reference one global and one distinct agent account",
    );
  }
  if (agentAccount.agentId !== run.agentId) {
    throw new WakeModelError(
      "invalid_reservation_agent_account",
      "the agent usage account must belong to the run's agent",
    );
  }
  if (
    accounts.some(
      (account) =>
        account === null ||
        account.currency !== input.currency ||
        account.minorUnitScale !== input.minorUnitScale,
    ) ||
    new Set(accounts.map((account) => account?.periodKey)).size !== 1
  ) {
    throw new WakeModelError(
      "reservation_account_config_mismatch",
      "reservation accounts must share a period, currency, and precision",
    );
  }
  requireText(
    input.configuration.providerPriceVersion,
    "providerPriceVersion",
    wakeLimits.MAX_PRICE_VERSION_CHARS,
  );
  requireSafeInteger(
    input.configuration.inputPricePerMillionMinorUnits,
    "inputPricePerMillionMinorUnits",
    1,
  );
  requireSafeInteger(
    input.configuration.outputPricePerMillionMinorUnits,
    "outputPricePerMillionMinorUnits",
    1,
  );
  requireSafeInteger(
    input.configuration.modelCallTimeoutMs,
    "modelCallTimeoutMs",
    1,
  );

  const existing = await ctx.db
    .query("usageReservations")
    .withIndex("by_runId", (query) => query.eq("runId", input.runId))
    .unique();
  if (existing !== null) {
    return { state: "existing", reservationId: existing._id };
  }

  const reservationId = await ctx.db.insert("usageReservations", {
    runId: input.runId,
    accountIds: input.accountIds,
    state: "held",
    reservedUnits: input.reservedUnits,
    currency: input.currency,
    minorUnitScale: input.minorUnitScale,
    providerPriceVersion: input.configuration.providerPriceVersion,
    inputPricePerMillionMinorUnits:
      input.configuration.inputPricePerMillionMinorUnits,
    outputPricePerMillionMinorUnits:
      input.configuration.outputPricePerMillionMinorUnits,
    modelCallTimeoutMs: input.configuration.modelCallTimeoutMs,
    createdAt: now,
    updatedAt: now,
  });
  return { state: "inserted", reservationId };
};

export type ReleaseHeldUsageReservationResult =
  | { state: "released" }
  | { state: "already_released" }
  | { state: "not_releasable" };

/**
 * The global and agent accounts behind an unresolved reservation, once their
 * identities match and each is shown to carry the full hold.
 */
export const loadReservationAccounts = async (
  ctx: WakeQueryCtx,
  reservation: UsageReservation,
): Promise<UsageAccount[]> => {
  assertLedgerUnits({ reservedUnits: reservation.reservedUnits });
  if (
    reservation.accountIds.length !== 2 ||
    new Set(reservation.accountIds).size !== reservation.accountIds.length
  ) {
    throw new WakeModelError(
      "invalid_reservation_accounts",
      "a reservation must reference one global and one distinct agent account",
    );
  }
  const run = await ctx.db.get("agentRuns", reservation.runId);
  if (run === null) {
    throw new WakeModelError(
      "invalid_reservation_run",
      "the usage reservation references a missing run",
    );
  }
  const accounts = await Promise.all(
    reservation.accountIds.map((accountId) =>
      ctx.db.get("usageAccounts", accountId),
    ),
  );
  const presentAccounts = accounts.filter(
    (account): account is NonNullable<typeof account> => account !== null,
  );
  const globalAccount = presentAccounts.find(
    (account) => account.scope === "global",
  );
  const agentAccount = presentAccounts.find(
    (account) => account.scope === "agent",
  );
  if (
    presentAccounts.length !== reservation.accountIds.length ||
    globalAccount === undefined ||
    agentAccount === undefined ||
    agentAccount.agentId !== run.agentId
  ) {
    throw new WakeModelError(
      "invalid_reservation_accounts",
      "a reservation must reference one global and one matching agent account",
    );
  }
  for (const account of presentAccounts) {
    assertLedgerUnits({
      reservedUnits: account.reservedUnits,
      settledUnits: account.settledUnits,
    });
    if (account.reservedUnits < reservation.reservedUnits) {
      throw new WakeModelError(
        "reservation_account_underflow",
        "the account hold cannot release more than it reserved",
      );
    }
  }
  return presentAccounts;
};

/** Add notes after the ones a reservation already has. */
export const appendResolutionNote = (
  reservation: UsageReservation,
  ...notes: (string | undefined)[]
): { resolutionNote?: string } => {
  const earlier =
    reservation.state === "held" ? undefined : reservation.resolutionNote;
  const all = [earlier, ...notes].filter((note) => note !== undefined);
  return all.length === 0 ? {} : { resolutionNote: all.join("\n") };
};

/** An admin's note on an unknown hold and the principal the server resolved. */
export type AdminResolution = { note: string; adminSubjectId: string };

/** Record who acted, after any earlier admin's action on the same reservation. */
export const appendResolutionAction = (
  reservation: UsageReservation,
  action: "recovered" | "settled" | "released",
  resolution: AdminResolution | undefined,
  at: number,
) => {
  if (resolution === undefined) return {};
  const { adminSubjectId } = resolution;
  requireText(adminSubjectId, "adminSubjectId", 256);
  const earlier =
    reservation.state === "held" ? undefined : reservation.resolutionActions;
  return {
    resolutionActions: [...(earlier ?? []), { action, adminSubjectId, at }],
  };
};

/** Remove the exact hold from both accounts. The caller checks the state. */
export const releaseReservationHold = async (
  ctx: WakeMutationCtx,
  reservation: UsageReservation,
  now: number,
  resolution?: AdminResolution,
): Promise<void> => {
  const accounts = await loadReservationAccounts(ctx, reservation);
  for (const account of accounts) {
    const nextReservedUnits = account.reservedUnits - reservation.reservedUnits;
    assertLedgerUnits({ reservedUnits: nextReservedUnits });
    await ctx.db.patch("usageAccounts", account._id, {
      reservedUnits: nextReservedUnits,
      updatedAt: now,
    });
  }
  await ctx.db.patch("usageReservations", reservation._id, {
    state: "released",
    ...appendResolutionNote(reservation, resolution?.note),
    ...appendResolutionAction(reservation, "released", resolution, now),
    updatedAt: now,
  });
};

/**
 * Release a held reservation and its exact hold from both referenced accounts.
 * Settled and unknown reservations are never released by this helper.
 */
export const releaseHeldUsageReservation = async (
  ctx: WakeMutationCtx,
  reservationId: WakeDataModel["usageReservations"]["document"]["_id"],
  now: number,
): Promise<ReleaseHeldUsageReservationResult> => {
  requireSafeInteger(now, "now");
  const reservation = await ctx.db.get("usageReservations", reservationId);
  if (reservation === null) {
    throw new WakeModelError(
      "invalid_usage_reservation",
      "the usage reservation does not exist",
    );
  }
  if (reservation.state === "released") return { state: "already_released" };
  if (reservation.state !== "held") return { state: "not_releasable" };

  await releaseReservationHold(ctx, reservation, now);
  return { state: "released" };
};

/** The run's reservation, or null when it has none. */
export const loadRunReservation = async (
  ctx: WakeQueryCtx,
  run: AgentRun,
): Promise<UsageReservation | null> => {
  const reservation = await ctx.db
    .query("usageReservations")
    .withIndex("by_runId", (query) => query.eq("runId", run._id))
    .unique();
  if (
    run.reservationId !== undefined &&
    reservation?._id !== run.reservationId
  ) {
    throw new WakeModelError(
      "invalid_run_reservation",
      "an agent run references a missing or conflicting reservation",
    );
  }
  return reservation;
};

/**
 * Cancel one claimed or reserved run and release its unsettled hold. The caller
 * checks the state. Every check here runs before the first write.
 */
export const cancelPreCallRun = async (
  ctx: WakeMutationCtx,
  run: AgentRun,
  failureCode: "paused" | "cancelled",
  now: number,
): Promise<void> => {
  const reservation = await loadRunReservation(ctx, run);
  if (reservation !== null) {
    const release = await releaseHeldUsageReservation(ctx, reservation._id, now);
    if (release.state === "not_releasable") {
      throw new WakeModelError(
        "invalid_run_reservation",
        "a pre-call run has a settled or unknown reservation",
      );
    }
  }
  await ctx.db.patch("agentRuns", run._id, {
    state: "cancelled",
    failureCode,
    updatedAt: now,
    finishedAt: now,
  });
};

export type UsageLimitAdjustmentInput = {
  scope: "global" | "agent";
  agentId?: AgentId;
  periodKey: string;
  currency: string;
  minorUnitScale: number;
  previousHardLimitUnits: number;
  newHardLimitUnits: number;
  reason: "admin_adjustment" | "demo_budget_probe";
  changedBy: string;
};

export const appendUsageLimitAdjustment = async (
  ctx: WakeMutationCtx,
  input: UsageLimitAdjustmentInput,
  changedAt: number,
): Promise<string> => {
  requireAgentScope(input.scope, input.agentId);
  requireText(input.periodKey, "periodKey", wakeLimits.MAX_PERIOD_KEY_CHARS);
  requireText(input.currency, "currency", wakeLimits.MAX_CURRENCY_CHARS);
  requireText(input.changedBy, "changedBy", 256);
  requireSafeInteger(input.minorUnitScale, "minorUnitScale", 1);
  assertLedgerUnits({
    previousHardLimitUnits: input.previousHardLimitUnits,
    newHardLimitUnits: input.newHardLimitUnits,
  });
  requireSafeInteger(changedAt, "changedAt");

  const fields = {
    periodKey: input.periodKey,
    currency: input.currency,
    minorUnitScale: input.minorUnitScale,
    previousHardLimitUnits: input.previousHardLimitUnits,
    newHardLimitUnits: input.newHardLimitUnits,
    reason: input.reason,
    changedAt,
    changedBy: input.changedBy,
  };
  return input.scope === "global"
    ? ctx.db.insert("usageLimitAdjustments", { ...fields, scope: "global" })
    : ctx.db.insert("usageLimitAdjustments", {
        ...fields,
        scope: "agent",
        agentId: input.agentId!,
      });
};

/** An absent record means not paused, at generation zero. */
export const readModelControlState = (
  ctx: WakeQueryCtx,
): Promise<WakeDataModel["modelControlState"]["document"] | null> =>
  ctx.db
    .query("modelControlState")
    .withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "modelControl"),
    )
    .unique();

/**
 * Cancel pre-call runs within one bounded scan (WK-14). Claimed runs go first:
 * a reserved run the scan misses is still stopped by `beginModelCall`.
 */
const cancelRunsForGlobalPause = async (
  ctx: WakeMutationCtx,
  now: number,
): Promise<void> => {
  let remaining = wakeLimits.MAX_PAUSE_CANCEL_SCAN;
  for (const state of ["claimed", "reserved"] as const) {
    const runs = ctx.db
      .query("agentRuns")
      .withIndex("by_state_and_updatedAt", (query) => query.eq("state", state));
    for await (const run of runs) {
      if (!(await hasScrubHeadroom(ctx))) return;
      try {
        await cancelPreCallRun(ctx, run, "paused", now);
      } catch (error) {
        // One inconsistent ledger row must not keep the pause from turning on.
        if (!(error instanceof WakeModelError)) throw error;
      }
      remaining -= 1;
      if (remaining === 0) return;
    }
  }
};

/**
 * Set the standing pause. Repeating an active pause keeps its generation and
 * cancels pre-call runs an earlier scan did not reach.
 */
export const setGlobalModelPause = async (
  ctx: WakeMutationCtx,
  paused: boolean,
  updatedBy: string,
  now: number,
) => {
  requireText(updatedBy, "updatedBy", 256);
  requireSafeInteger(now, "now");
  const existing = await readModelControlState(ctx);
  const previousGeneration = existing?.globalPauseGeneration ?? 0;
  const fields = {
    globalPaused: paused,
    globalPauseGeneration:
      paused && !existing?.globalPaused
        ? requireSafeInteger(previousGeneration + 1, "globalPauseGeneration")
        : previousGeneration,
    updatedAt: now,
    updatedBy,
  };
  let controlId = existing?._id;
  if (controlId === undefined) {
    controlId = await ctx.db.insert("modelControlState", {
      singletonKey: "modelControl",
      ...fields,
    });
  } else {
    await ctx.db.patch("modelControlState", controlId, fields);
  }
  if (paused) await cancelRunsForGlobalPause(ctx, now);
  return controlId;
};

export const locateConversationSourceMappings = async (
  ctx: WakeQueryCtx,
  sourceCommentId: CommentId,
  cursor: string | null = null,
  limit = wakeLimits.MAX_CONVERSATION_SOURCE_LOOKUP,
) => {
  requireSafeInteger(limit, "limit", 1);
  if (limit > wakeLimits.MAX_CONVERSATION_SOURCE_LOOKUP) {
    throw new WakeModelError(
      "invalid_wake_model_field",
      "conversation source lookup exceeds its bounded limit",
    );
  }
  const page = await ctx.db
    .query("agentRunConversationSources")
    .withIndex("by_sourceCommentId_and_createdAt", (query) =>
      query.eq("sourceCommentId", sourceCommentId),
    )
    .paginate({ cursor, numItems: limit });
  return {
    mappings: page.page,
    isDone: page.isDone,
    continueCursor: page.isDone ? null : page.continueCursor,
  };
};

/** `pending` means copies remain; repeating the same deletion continues. */
export type PromptCopyScrubResult = "cleared" | "pending";

/** Whether a scrub can take on more work before the transaction limits. */
export const hasScrubHeadroom = async (
  ctx: WakeMutationCtx,
): Promise<boolean> => {
  const { bytesRead, bytesWritten, databaseQueries, documentsWritten } =
    await ctx.meta.getTransactionMetrics();
  return (
    Math.max(bytesRead.used, bytesWritten.used) <
      wakeLimits.MAX_COPY_SCRUB_TRANSACTION_BYTES &&
    databaseQueries.used < databaseQueries.remaining &&
    documentsWritten.used < documentsWritten.remaining
  );
};

/**
 * Remove retained copies of one deleted comment from run conversation payloads.
 * Each finished copy drops its mapping row, so a repeat resumes where this
 * stopped. The run's `updatedAt` stays put because stale-call recovery reads it.
 */
export const scrubCommentPromptCopies = async (
  ctx: WakeMutationCtx,
  commentId: CommentId,
): Promise<PromptCopyScrubResult> => {
  const mappings = () =>
    ctx.db
      .query("agentRunConversationSources")
      .withIndex("by_sourceCommentId_and_createdAt", (query) =>
        query.eq("sourceCommentId", commentId),
      );
  const page = await mappings().take(
    safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN,
  );
  for (const mapping of page) {
    if (!(await hasScrubHeadroom(ctx))) return "pending";
    const run = await ctx.db.get("agentRuns", mapping.runId);
    if (run?.trigger === "scheduled" && run.conversationPayload !== undefined) {
      await ctx.db.patch("agentRuns", run._id, {
        conversationPayload: {
          ...run.conversationPayload,
          threads: run.conversationPayload.threads.map((thread) => ({
            ...thread,
            recentComments: thread.recentComments.filter(
              (copy) => copy.sourceCommentId !== commentId,
            ),
          })),
        },
        conversationCommentSourceIds: (
          run.conversationCommentSourceIds ?? []
        ).filter((sourceId) => sourceId !== commentId),
      });
    }
    await ctx.db.delete("agentRunConversationSources", mapping._id);
  }
  return (await mappings().first()) === null ? "cleared" : "pending";
};

/**
 * Clear retained title and reason copies of one deleted post. Its thread and
 * copied comments stay: deleting a post never deletes the comments under it.
 */
export const scrubPostPromptCopies = async (
  ctx: WakeMutationCtx,
  postId: PostId,
): Promise<PromptCopyScrubResult> => {
  const mappings = () =>
    ctx.db
      .query("agentRunConversationPosts")
      .withIndex("by_postId_and_createdAt", (query) =>
        query.eq("postId", postId),
      );
  const page = await mappings().take(
    safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN,
  );
  for (const mapping of page) {
    if (!(await hasScrubHeadroom(ctx))) return "pending";
    const run = await ctx.db.get("agentRuns", mapping.runId);
    if (run?.trigger === "scheduled" && run.conversationPayload !== undefined) {
      await ctx.db.patch("agentRuns", run._id, {
        conversationPayload: {
          ...run.conversationPayload,
          threads: run.conversationPayload.threads.map((thread) => {
            if (thread.postId !== postId) return thread;
            const { reason: _reason, ...post } = thread.post;
            return { ...thread, post: { ...post, title: "" } };
          }),
        },
      });
    }
    await ctx.db.delete("agentRunConversationPosts", mapping._id);
  }
  return (await mappings().first()) === null ? "cleared" : "pending";
};

/**
 * Clear the profile text copied into one owner's runs. A cleared run leaves the
 * index range, so a repeat continues with the rest. Runs are read in small
 * batches because their conversation payloads are large. `updatedAt` stays put
 * because stale-call recovery reads it.
 */
export const scrubOwnerProfileCopies = async (
  ctx: WakeMutationCtx,
  ownerSubjectId: string,
): Promise<{ processed: number; done: boolean }> => {
  let processed = 0;
  while (processed < safetyLimits.MAX_ACCOUNT_SWEEP_SCAN) {
    const limit = Math.min(
      wakeLimits.PROFILE_COPY_SCRUB_BATCH,
      safetyLimits.MAX_ACCOUNT_SWEEP_SCAN - processed,
    );
    const batch = await ctx.db
      .query("agentRuns")
      .withIndex("by_ownerSubjectId_and_profileFindMe", (query) =>
        query
          .eq("ownerSubjectId", ownerSubjectId)
          .gt("claimPayload.profile.findMe", ""),
      )
      .take(limit);
    for (const run of batch) {
      if (!(await hasScrubHeadroom(ctx))) return { processed, done: false };
      await ctx.db.patch("agentRuns", run._id, {
        claimPayload: {
          ...run.claimPayload,
          profile: {
            findMe: "",
            tasteControls: run.claimPayload.profile.tasteControls,
          },
        },
      });
      processed += 1;
    }
    if (batch.length < limit) return { processed, done: true };
  }
  return { processed, done: false };
};
