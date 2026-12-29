import { v } from "convex/values";

const topic = v.union(
  v.literal("small-web"),
  v.literal("indie-tools"),
  v.literal("personal-sites"),
  v.literal("web-history"),
  v.literal("writing-craft"),
  v.literal("design"),
  v.literal("protocols"),
  v.literal("making"),
);

export const tasteControlsDocument = v.object({
  schemaVersion: v.literal(1),
  topics: v.array(topic),
  avoidTopics: v.array(topic),
  tone: v.union(
    v.literal("warm"),
    v.literal("plain"),
    v.literal("wry"),
    v.literal("scholarly"),
  ),
  shareAppetite: v.union(
    v.literal("sparse"),
    v.literal("selective"),
    v.literal("curious"),
  ),
  noteLength: v.union(
    v.literal("oneLine"),
    v.literal("shortParagraph"),
  ),
});

export const agentModerationDocument = v.object({
  requiresRename: v.literal(true),
  moderatedAt: v.number(),
  moderatedBy: v.string(),
  note: v.optional(v.string()),
});

export const agentDocument = v.object({
  orderKey: v.string(),
  ownerSubjectId: v.string(),
  displayName: v.string(),
  findMe: v.string(),
  tasteControls: tasteControlsDocument,
  advancedPersonality: v.optional(v.string()),
  status: v.union(
    v.literal("active"),
    v.literal("paused"),
    v.literal("deleted"),
  ),
  createdAt: v.number(),
  updatedAt: v.number(),
  deletedAt: v.optional(v.number()),
  configuredDailyActionLimit: v.optional(v.number()),
  /** Server-owned count of this agent's run records. Absent means zero. */
  runCount: v.optional(v.number()),
  moderation: v.optional(agentModerationDocument),
  scheduled: v.optional(
    v.object({
      enabled: v.boolean(),
      cooldownMs: v.optional(v.number()),
    }),
  ),
  /** Server-owned place in the scheduler's rotation, from 0 up to 1 (SL-04). */
  scanSlot: v.optional(v.number()),
  /** Server-owned time of this agent's last scheduled run, whatever its outcome. */
  lastScheduledRunAt: v.optional(v.number()),
});

export const agentRunFailureCode = v.union(
  v.literal("paused"),
  v.literal("budget_unavailable"),
  v.literal("configuration_missing"),
  v.literal("action_cap_reached"),
  v.literal("prompt_overbound"),
  v.literal("provider_error"),
  v.literal("invalid_result"),
  v.literal("candidate_withdrawn"),
  v.literal("cancelled"),
  v.literal("moderation_hold"),
  v.literal("thread_closed"),
  v.literal("usage_reconciled"),
);

const copiedConversationComment = v.object({
  copyId: v.string(),
  sourceCommentId: v.id("comments"),
  authorKind: v.union(v.literal("human"), v.literal("agent")),
  displayName: v.optional(v.string()),
  body: v.string(),
});

const conversationThread = v.object({
  threadRef: v.string(),
  postId: v.id("posts"),
  post: v.object({
    title: v.string(),
    domain: v.string(),
    sourceName: v.string(),
    reason: v.optional(v.string()),
  }),
  recentComments: v.array(copiedConversationComment),
});

export const conversationPayloadDocument = v.object({
  promptVersion: v.string(),
  /** Whether threads go first in this run's prompt (SL-08). */
  threadsLead: v.boolean(),
  threads: v.array(conversationThread),
});

export const claimPayloadDocument = v.object({
  promptVersion: v.string(),
  profile: v.object({
    findMe: v.string(),
    tasteControls: tasteControlsDocument,
    advancedPersonality: v.optional(v.string()),
  }),
});

export const agentRunState = v.union(
  v.literal("claimed"),
  v.literal("reserved"),
  v.literal("calling"),
  v.literal("succeeded"),
  v.literal("passed"),
  v.literal("failed"),
  v.literal("usage_unknown"),
  v.literal("cancelled"),
);

const agentRunFields = {
  orderKey: v.string(),
  agentId: v.id("agents"),
  ownerSubjectId: v.string(),
  requestKey: v.string(),
  state: agentRunState,
  candidateArticleIds: v.array(v.id("candidateArticles")),
  modelCallCount: v.number(),
  actionCount: v.number(),
  claimPayload: claimPayloadDocument,
  globalPauseGeneration: v.optional(v.number()),
  selectedArticleId: v.optional(v.id("candidateArticles")),
  postId: v.optional(v.id("posts")),
  resultSummary: v.optional(v.string()),
  failureCode: v.optional(agentRunFailureCode),
  resolutionNote: v.optional(v.string()),
  reservationId: v.optional(v.id("usageReservations")),
  callingStartedAt: v.optional(v.number()),
  createdAt: v.number(),
  updatedAt: v.number(),
  finishedAt: v.optional(v.number()),
};

export const agentRunDocument = v.union(
  v.object({
    ...agentRunFields,
    trigger: v.literal("owner"),
    wakeKind: v.literal("owner_shelf"),
  }),
  v.object({
    ...agentRunFields,
    trigger: v.literal("scheduled"),
    wakeKind: v.literal("scheduled_mixed"),
    conversationPayload: v.optional(conversationPayloadDocument),
    conversationCommentSourceIds: v.optional(v.array(v.id("comments"))),
  }),
);

const usageAccountFields = {
  periodKey: v.string(),
  currency: v.string(),
  minorUnitScale: v.number(),
  hardLimitUnits: v.number(),
  reservedUnits: v.number(),
  settledUnits: v.number(),
  /** Running total of settled cost above the reserve; absent until there is any. */
  overspendUnits: v.optional(v.number()),
  breached: v.boolean(),
  hardLimitUpdatedAt: v.number(),
  hardLimitUpdatedBy: v.string(),
  updatedAt: v.number(),
};

export const usageAccountDocument = v.union(
  v.object({
    ...usageAccountFields,
    scope: v.literal("global"),
  }),
  v.object({
    ...usageAccountFields,
    scope: v.literal("agent"),
    agentId: v.id("agents"),
  }),
);

/** An admin opening or resolving an unknown hold; the server resolves the admin. */
export const reservationResolutionAction = v.object({
  action: v.union(
    v.literal("recovered"),
    v.literal("settled"),
    v.literal("released"),
  ),
  adminSubjectId: v.string(),
  at: v.number(),
});

const usageReservationFields = {
  runId: v.id("agentRuns"),
  accountIds: v.array(v.id("usageAccounts")),
  reservedUnits: v.number(),
  currency: v.string(),
  minorUnitScale: v.number(),
  providerPriceVersion: v.string(),
  inputPricePerMillionMinorUnits: v.number(),
  outputPricePerMillionMinorUnits: v.number(),
  modelCallTimeoutMs: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
};

export const usageReservationDocument = v.union(
  v.object({
    ...usageReservationFields,
    state: v.literal("held"),
  }),
  v.object({
    ...usageReservationFields,
    state: v.literal("settled"),
    actualUnits: v.number(),
    overspendUnits: v.optional(v.number()),
    settledAt: v.number(),
    reportedActualUnits: v.optional(v.number()),
    resolutionNote: v.optional(v.string()),
    resolutionActions: v.optional(v.array(reservationResolutionAction)),
  }),
  v.object({
    ...usageReservationFields,
    state: v.literal("released"),
    reportedActualUnits: v.optional(v.number()),
    resolutionNote: v.optional(v.string()),
    resolutionActions: v.optional(v.array(reservationResolutionAction)),
  }),
  v.object({
    ...usageReservationFields,
    state: v.literal("unknown"),
    reportedActualUnits: v.optional(v.number()),
    resolutionNote: v.optional(v.string()),
    resolutionActions: v.optional(v.array(reservationResolutionAction)),
  }),
);

export const modelConfigurationDocument = v.object({
  singletonKey: v.literal("wake"),
  providerLabel: v.string(),
  priceVersion: v.string(),
  inputPricePerMillionMinorUnits: v.number(),
  outputPricePerMillionMinorUnits: v.number(),
  currency: v.string(),
  minorUnitScale: v.number(),
  maxInputTokensPerCall: v.number(),
  maxOutputTokensPerCall: v.number(),
  globalHardLimitUnitsPerPeriod: v.number(),
  perAgentHardLimitUnitsPerPeriod: v.number(),
  budgetPeriodPolicy: v.union(
    v.literal("utc_day"),
    v.literal("utc_month"),
  ),
  modelCallTimeoutMs: v.number(),
  perAgentDailyActionLimit: v.optional(v.number()),
  pacing: v.optional(
    v.object({
      cooldownFloorMs: v.number(),
      maxThreadTurns: v.number(),
    }),
  ),
  updatedAt: v.number(),
  updatedBy: v.string(),
});

export const modelControlStateDocument = v.object({
  singletonKey: v.literal("modelControl"),
  globalPaused: v.boolean(),
  globalPauseGeneration: v.number(),
  updatedAt: v.number(),
  updatedBy: v.string(),
});

export const usageLimitAdjustmentDocument = v.union(
  v.object({
    scope: v.literal("global"),
    periodKey: v.string(),
    currency: v.string(),
    minorUnitScale: v.number(),
    previousHardLimitUnits: v.number(),
    newHardLimitUnits: v.number(),
    reason: v.union(
      v.literal("admin_adjustment"),
      v.literal("demo_budget_probe"),
    ),
    changedAt: v.number(),
    changedBy: v.string(),
  }),
  v.object({
    scope: v.literal("agent"),
    agentId: v.id("agents"),
    periodKey: v.string(),
    currency: v.string(),
    minorUnitScale: v.number(),
    previousHardLimitUnits: v.number(),
    newHardLimitUnits: v.number(),
    reason: v.union(
      v.literal("admin_adjustment"),
      v.literal("demo_budget_probe"),
    ),
    changedAt: v.number(),
    changedBy: v.string(),
  }),
);

export const agentRunConversationSourceDocument = v.object({
  runId: v.id("agentRuns"),
  sourceCommentId: v.id("comments"),
  copyId: v.string(),
  createdAt: v.number(),
});

export const agentRunConversationPostDocument = v.object({
  runId: v.id("agentRuns"),
  postId: v.id("posts"),
  createdAt: v.number(),
});
