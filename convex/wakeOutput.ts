import {
  outputCap,
  reasonBound,
  validate,
} from "../lib/es6/src/Rescript/WakeOutput.res.mjs";
import { wakeLimits, type WakeDataModel } from "./wakeModel";

type ArticleId = WakeDataModel["candidateArticles"]["document"]["_id"];
type NoteLength =
  WakeDataModel["agents"]["document"]["tasteControls"]["noteLength"];

export type WakeDecision =
  | { action: "pass" }
  | { action: "share"; article: ArticleId; reason: string }
  | "invalid_result";

/** The effective reason bound for a claim-time `noteLength` (WK-08, AP-05). */
export const wakeNoteBounds = (noteLength: NoteLength) => ({
  maxReasonChars: reasonBound(
    noteLength,
    wakeLimits.MAX_SHARE_REASON_CHARS,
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
