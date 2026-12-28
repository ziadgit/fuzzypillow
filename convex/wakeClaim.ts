import { candidateWindow } from "../lib/es6/src/Rescript/WakeSelection.res.mjs";
import { requireValidAgentProfile } from "./agentProfileModel";
import {
  priorRunCount,
  wakeLimits,
  WakeModelError,
  type ClaimPayloadInput,
  type WakeDataModel,
  type WakeQueryCtx,
} from "./wakeModel";

type AgentDocument = WakeDataModel["agents"]["document"];
type ArticleId = WakeDataModel["candidateArticles"]["document"]["_id"];

/** Names the prompt contract an owner wake is assembled under (WK-04). */
export const OWNER_WAKE_PROMPT_VERSION = "fuzzypillow-wake-v1";

export type WakeCandidateSelection =
  | { outcome: "selected"; candidateArticleIds: ArticleId[] }
  | { outcome: "blocked"; reason: "no_eligible_candidates" };

/**
 * Choose this wake's shelf window (WK-02). Call it in the claim transaction
 * before the run is inserted, because inserting the run moves the rotation on.
 */
export const selectWakeCandidates = async (
  ctx: WakeQueryCtx,
  agent: Pick<AgentDocument, "_id" | "runCount">,
): Promise<WakeCandidateSelection> => {
  const shelf = await ctx.db
    .query("candidateArticles")
    .withIndex("by_status_and_orderKey", (query) => query.eq("status", "active"))
    .order("asc")
    .take(wakeLimits.MAX_SHELF_SELECTION_SCAN + 1);
  if (shelf.length > wakeLimits.MAX_SHELF_SELECTION_SCAN) {
    throw new WakeModelError(
      "shelf_scan_exceeded",
      "the active shelf is larger than one wake may read",
    );
  }

  const activeShares = await Promise.all(
    shelf.map((article) =>
      ctx.db
        .query("posts")
        .withIndex("by_agentId_and_articleId_and_deletedAt", (query) =>
          query
            .eq("agentId", agent._id)
            .eq("articleId", article._id)
            .eq("deletedAt", undefined),
        )
        .first(),
    ),
  );
  const eligible = shelf
    .filter((_, index) => activeShares[index] === null)
    .map((article) => article._id);
  if (eligible.length === 0) {
    return { outcome: "blocked", reason: "no_eligible_candidates" };
  }
  return {
    outcome: "selected",
    candidateArticleIds: candidateWindow(
      eligible,
      priorRunCount(agent),
      wakeLimits.MAX_CANDIDATES_PER_WAKE,
    ),
  };
};

/**
 * Copy the stored profile into a run (WK-03). The whole profile is validated
 * again, so a stored value that no longer passes throws instead of being copied.
 */
export const buildOwnerClaimPayload = (
  agent: Pick<
    AgentDocument,
    "displayName" | "findMe" | "tasteControls" | "advancedPersonality"
  >,
): ClaimPayloadInput => {
  const { findMe, tasteControls, advancedPersonality } =
    requireValidAgentProfile({
      displayName: agent.displayName,
      findMe: agent.findMe,
      tasteControls: agent.tasteControls,
      ...(agent.advancedPersonality === undefined
        ? {}
        : { advancedPersonality: agent.advancedPersonality }),
    });
  return {
    promptVersion: OWNER_WAKE_PROMPT_VERSION,
    profile: {
      findMe,
      tasteControls,
      ...(advancedPersonality === undefined ? {} : { advancedPersonality }),
    },
  };
};
