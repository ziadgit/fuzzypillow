/**
 * WK-02's rotating window: starts at `priorRuns * size` in the eligible list and
 * wraps past its end without repeating a record. Reducing `priorRuns` first
 * gives the same offset and keeps the product small.
 */
let candidateWindow = (eligible: array<'record>, ~priorRuns: int, ~size: int): array<
  'record,
> => {
  let count = Array.length(eligible)
  if count == 0 || size <= 0 {
    []
  } else {
    let offset = mod(mod(priorRuns, count) * size, count)
    let fromOffset = Array.slice(eligible, ~start=offset, ~end=offset + size)
    let wrapped = Math.Int.min(size - Array.length(fromOffset), offset)
    Array.concat(fromOffset, Array.slice(eligible, ~start=0, ~end=wrapped))
  }
}
