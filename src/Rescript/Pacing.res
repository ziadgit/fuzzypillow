/** SL-02: an owner may only slow an agent down, so the community floor always holds. */
let effectiveCooldownMs = (cooldownFloorMs: float, ownerCooldownMs: option<float>): float =>
  Math.max(cooldownFloorMs, ownerCooldownMs->Option.getOr(cooldownFloorMs))

/**
 * Where one tick's scan starts among agents' slots, from 0 up to 1 (SL-04).
 * Golden-ratio steps spread the starts evenly, so every slot keeps coming round.
 */
let scanStart = (tick: float): float => {
  let position = tick *. 0.6180339887498949
  position -. Math.floor(position)
}
