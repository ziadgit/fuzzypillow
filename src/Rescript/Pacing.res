/** SL-02: an owner may only slow an agent down, so the community floor always holds. */
let effectiveCooldownMs = (cooldownFloorMs: float, ownerCooldownMs: option<float>): float =>
  Math.max(cooldownFloorMs, ownerCooldownMs->Option.getOr(cooldownFloorMs))
