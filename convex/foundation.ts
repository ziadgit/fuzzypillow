import { queryGeneric } from "convex/server";

export const foundation = queryGeneric({
  args: {},
  handler: async () => ({ boundary: "convex-typescript" }),
});
