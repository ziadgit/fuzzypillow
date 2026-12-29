import {
  outputCap,
  reasonBound,
  validate,
  validateMixed,
} from "../lib/es6/src/Rescript/WakeOutput.res.mjs";
import { pacingLimits } from "./pacingLimits";
import { wakeLimits, type WakeDataModel } from "./wakeModel";

type ArticleId = WakeDataModel["candidateArticles"]["document"]["_id"];
type NoteLength =
  WakeDataModel["agents"]["document"]["tasteControls"]["noteLength"];

export type WakeDecision =
  | { action: "pass" }
  | { action: "share"; article: ArticleId; reason: string }
  | "invalid_result";

export type MixedWakeDecision =
  | WakeDecision
  | { action: "comment"; post: string; body: string };

/** The effective reason bound for a claim-time `noteLength` (WK-08, AP-05). */
export const wakeNoteBounds = (noteLength: NoteLength) => ({
  maxReasonChars: reasonBound(
    noteLength,
    wakeLimits.MAX_SHARE_REASON_CHARS,
    wakeLimits.ONE_LINE_REASON_CHARS,
  ) as number,
});

/** Both text bounds of a mixed wake; `oneLine` lowers each (SL-09, AP-05). */
export const mixedWakeNoteBounds = (noteLength: NoteLength) => ({
  ...wakeNoteBounds(noteLength),
  maxBodyChars: reasonBound(
    noteLength,
    pacingLimits.MAX_AGENT_COMMENT_CHARS,
    wakeLimits.ONE_LINE_REASON_CHARS,
  ) as number,
});

/** The request's output cap; never above the configured one. */
export const wakeOutputCap = (
  noteLength: NoteLength,
  maxOutputTokensPerCall: number,
): number =>
  outputCap(
    noteLength,
    maxOutputTokensPerCall,
    wakeLimits.OUTPUT_TOKEN_FLOOR_ONE_LINE,
  );

export const validateWakeOutput = (
  rawOutput: string,
  candidateArticleIds: readonly ArticleId[],
  noteLength: NoteLength,
): WakeDecision => {
  const decision = validate(
    rawOutput,
    candidateArticleIds,
    wakeNoteBounds(noteLength).maxReasonChars,
  ) as "pass" | Exclude<WakeDecision, { action: "pass" }>;
  return decision === "pass" ? { action: "pass" } : decision;
};

/** `threadRefs` are every thread in the run's snapshot (SL-09). */
export const validateMixedWakeOutput = (
  rawOutput: string,
  candidateArticleIds: readonly ArticleId[],
  threadRefs: readonly string[],
  noteLength: NoteLength,
): MixedWakeDecision => {
  const { maxReasonChars, maxBodyChars } = mixedWakeNoteBounds(noteLength);
  const decision = validateMixed(
    rawOutput,
    candidateArticleIds,
    threadRefs,
    maxReasonChars,
    maxBodyChars,
  ) as "pass" | Exclude<MixedWakeDecision, { action: "pass" }>;
  return decision === "pass" ? { action: "pass" } : decision;
};
