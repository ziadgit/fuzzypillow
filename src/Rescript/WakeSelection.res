/**
 * WK-02's rotating window. Each pass steps through the eligible list by `size`,
 * and each later pass starts one record further on, so every record in turn leads
 * a window. A prompt may hold fewer records than a window, and without that shift
 * the same trailing records would be left out on every pass.
 */
let candidateWindow = (eligible: array<'record>, ~priorRuns: int, ~size: int): array<
  'record,
> => {
  let count = Array.length(eligible)
  if count == 0 || size <= 0 {
    []
  } else {
    let windowsPerPass = (count - 1) / size + 1
    let pass = priorRuns / windowsPerPass
    let offset = mod(mod(priorRuns, windowsPerPass) * size + mod(pass, count), count)
    let fromOffset = Array.slice(eligible, ~start=offset, ~end=offset + size)
    let wrapped = Math.Int.min(size - Array.length(fromOffset), offset)
    Array.concat(fromOffset, Array.slice(eligible, ~start=0, ~end=wrapped))
  }
}
