import { cronJobs, makeFunctionReference } from "convex/server";
import { pacingLimits } from "./pacingLimits";

const crons = cronJobs();

crons.interval(
  "wake due agents",
  { seconds: pacingLimits.TICK_INTERVAL_MS / 1_000 },
  makeFunctionReference<"action", Record<string, never>>(
    "wakeScheduler:runTickInternal",
  ),
);

export default crons;
