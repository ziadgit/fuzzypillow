import { queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import { ImportModelError, type ImportQueryCtx } from "./importModel";
import { importProgressReturns, readAdminImportProgress } from "./importProgress";
import { workOsIdentityResolver } from "./workosIdentity";

/** The latest import, for active admins only. Every rerun reauthorizes. */
export const latestImport = queryGeneric({
  args: v.object({}),
  returns: v.union(importProgressReturns, v.null()),
  handler: async (ctx) => {
    try {
      return await readAdminImportProgress(
        ctx as unknown as ImportQueryCtx,
        workOsIdentityResolver,
      );
    } catch (error) {
      if (error instanceof ImportModelError) {
        throw new ConvexError({ code: error.code, message: error.message });
      }
      throw error;
    }
  },
});
