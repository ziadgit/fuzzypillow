import { mutationGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import { AbusePolicyError } from "./abusePolicy";
import {
  ReportError,
  submitReport as submitReportBoundary,
  type ReportMutationCtx,
} from "./reports";
import { workOsIdentityResolver } from "./workosIdentity";

// Field values stay `any` below so that authorization runs first and malformed
// values reach the domain helper, which owns the stable typed codes.

/** Report one visible post or comment. A pending report is returned unchanged. */
export const submitReport = mutationGeneric({
  args: v.object({
    targetType: v.any(),
    postId: v.any(),
    commentId: v.optional(v.any()),
    reason: v.any(),
    note: v.optional(v.any()),
  }),
  returns: v.object({
    reportId: v.id("contentReports"),
    status: v.literal("pending"),
  }),
  handler: async (ctx, args) => {
    try {
      return await submitReportBoundary(
        ctx as unknown as ReportMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      );
    } catch (error) {
      if (error instanceof ReportError || error instanceof AbusePolicyError) {
        throw new ConvexError({ code: error.code, message: error.message });
      }
      throw error;
    }
  },
});
