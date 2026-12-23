import { internalQueryGeneric } from "convex/server";
import { proofValue } from "../lib/es6/src/Rescript/ImportProof.res.mjs";

export const rescriptImportProof = internalQueryGeneric({
  args: {},
  handler: async () => proofValue(),
});
