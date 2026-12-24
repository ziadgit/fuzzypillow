/**
 * Shared window arithmetic for abuse-policy enforcement. A trailing window
 * includes records created exactly at its start and excludes future records.
 */
let abuseWindowStart = (now: float, windowMs: float): float => now -. windowMs

let abuseWindowContains = (createdAt: float, now: float, windowMs: float): bool =>
  createdAt >= abuseWindowStart(now, windowMs) && createdAt <= now
