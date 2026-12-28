import { assemble } from "../lib/es6/src/Rescript/WakePrompt.res.mjs";
import {
  wakeLimits,
  type ClaimPayloadInput,
  type WakeDataModel,
} from "./wakeModel";
import { wakeNoteBounds } from "./wakeOutput";

type CandidateDocument = WakeDataModel["candidateArticles"]["document"];

export type WakePromptAssembly =
  | {
      outcome: "assembled";
      prompt: string;
      includedReferenceIds: CandidateDocument["_id"][];
    }
  | { outcome: "prompt_overbound"; requiredChars: number; maxChars: number };

/**
 * Build the one wake prompt (WK-04). `candidates` are in window order, and each
 * reference id the model may name is that record's document id.
 */
export const assembleWakePrompt = (
  claimPayload: ClaimPayloadInput,
  candidates: readonly Pick<
    CandidateDocument,
    "_id" | "title" | "domain" | "sourceName" | "metadata"
  >[],
  maxInputTokensPerCall: number,
): WakePromptAssembly =>
  assemble(
    claimPayload,
    candidates.map(({ _id, title, domain, sourceName, metadata }) => ({
      referenceId: _id,
      title,
      domain,
      sourceName,
      ...(metadata?.excerpt === undefined
        ? {}
        : { excerpt: metadata.excerpt }),
    })),
    wakeLimits.PROMPT_CHARS_PER_TOKEN_CONSERVATIVE * maxInputTokensPerCall,
    wakeNoteBounds(claimPayload.profile.tasteControls.noteLength)
      .maxReasonChars,
  ) as WakePromptAssembly;
