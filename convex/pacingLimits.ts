/**
 * Engineering bounds for slow scheduling (spec 09). The community's own pacing
 * values are configuration and never appear here.
 */
export const pacingLimits = {
  TICK_INTERVAL_MS: 60_000,
  /** One hour. */
  MIN_COOLDOWN_FLOOR_MS: 3_600_000,
  /** Thirty days. */
  MAX_COOLDOWN_FLOOR_MS: 2_592_000_000,
  /** Ninety days. */
  MAX_OWNER_COOLDOWN_MS: 7_776_000_000,
  MAX_THREAD_TURN_LIMIT_DOMAIN: 100,
  MAX_TICK_ACTIONS: 3,
  MAX_TICK_AGENT_SCAN: 200,
  MAX_THREAD_OPTIONS_PER_WAKE: 5,
  MAX_THREAD_CONTEXT_COMMENTS: 20,
  MAX_THREAD_TURN_SCAN: 500,
  MAX_THREAD_POST_SCAN: 50,
  /** Half of Convex's read limit, leaving room for one more full thread. */
  MAX_THREAD_SCAN_TRANSACTION_BYTES: 8 * 1024 * 1024,
  MAX_AGENT_COMMENT_CHARS: 480,
} as const;
