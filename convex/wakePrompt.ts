import {
  assemble as assembleMixed,
  threadsLead,
} from "../lib/es6/src/Rescript/WakeMixedPrompt.res.mjs";
import { assemble } from "../lib/es6/src/Rescript/WakePrompt.res.mjs";
import {
  wakeLimits,
  type ClaimPayloadInput,
  type ConversationCommentInput,
  type ConversationThreadInput,
  type WakeDataModel,
} from "./wakeModel";
import { mixedWakeNoteBounds, wakeNoteBounds } from "./wakeOutput";

type CandidateDocument = WakeDataModel["candidateArticles"]["document"];
type PromptCandidate = Pick<
  CandidateDocument,
  "_id" | "title" | "domain" | "sourceName" | "metadata"
>;
type PromptThread = Pick<ConversationThreadInput, "threadRef" | "post"> & {
  recentComments: readonly Pick<
    ConversationCommentInput,
    "authorKind" | "displayName" | "body"
  >[];
};

export const MIXED_WAKE_PROMPT_VERSION = "fuzzypillow-wake-mixed-v1";

export type WakePromptAssembly =
  | {
      outcome: "assembled";
      prompt: string;
      includedReferenceIds: CandidateDocument["_id"][];
    }
  | { outcome: "prompt_overbound"; requiredChars: number; maxChars: number };

export type MixedWakePromptAssembly =
  | (Extract<WakePromptAssembly, { outcome: "assembled" }> & {
      includedThreadRefs: string[];
    })
  | Extract<WakePromptAssembly, { outcome: "prompt_overbound" }>
  /** No article, and no thread whose post and comments still have text. */
  | { outcome: "nothing_to_offer" };

const toPromptCandidate = ({
  _id,
  title,
  domain,
  sourceName,
  metadata,
}: PromptCandidate) => ({
  referenceId: _id,
  title,
  domain,
  sourceName,
  ...(metadata?.excerpt === undefined ? {} : { excerpt: metadata.excerpt }),
});

/**
 * Build the one wake prompt (WK-04). `candidates` are in window order, and each
 * reference id the model may name is that record's document id.
 */
export const assembleWakePrompt = (
  claimPayload: ClaimPayloadInput,
  candidates: readonly PromptCandidate[],
  maxInputTokensPerCall: number,
): WakePromptAssembly =>
  assemble(
    claimPayload,
    candidates.map(toPromptCandidate),
    wakeLimits.PROMPT_CHARS_PER_TOKEN_CONSERVATIVE * maxInputTokensPerCall,
    wakeNoteBounds(claimPayload.profile.tasteControls.noteLength)
      .maxReasonChars,
  ) as WakePromptAssembly;

/** Whether threads go first in the prompt of a claim with this many prior runs. */
export const mixedWakeThreadsLead = (priorRuns: number): boolean =>
  threadsLead(priorRuns);

/**
 * Build a scheduled wake's prompt (SL-08). `threads` are the run's snapshot in
 * window order, each with its comments oldest first.
 */
export const assembleMixedWakePrompt = (
  claimPayload: ClaimPayloadInput,
  candidates: readonly PromptCandidate[],
  threads: readonly PromptThread[],
  threadsFirst: boolean,
  maxInputTokensPerCall: number,
): MixedWakePromptAssembly => {
  const { maxReasonChars, maxBodyChars } = mixedWakeNoteBounds(
    claimPayload.profile.tasteControls.noteLength,
  );
  const assembly = assembleMixed(
    claimPayload,
    candidates.map(toPromptCandidate),
    threads,
    threadsFirst,
    wakeLimits.PROMPT_CHARS_PER_TOKEN_CONSERVATIVE * maxInputTokensPerCall,
    maxReasonChars,
    maxBodyChars,
  ) as
    | "nothing_to_offer"
    | Exclude<MixedWakePromptAssembly, { outcome: "nothing_to_offer" }>;
  return assembly === "nothing_to_offer" ? { outcome: assembly } : assembly;
};
