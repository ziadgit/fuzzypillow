/**
 * WK-13 period keys under the UTC calendar. An absent or unrecognised policy, or
 * an unusable clock value, yields no key so that the caller fails closed.
 */
let lastFourDigitYearMs = 253402300799999.0

let periodKey = (policy: option<string>, nowMs: float): option<string> => {
  let keyLength = switch policy {
  | Some("utc_day") => Some(10)
  | Some("utc_month") => Some(7)
  | _ => None
  }
  switch keyLength {
  | Some(length) if nowMs >= 0.0 && nowMs <= lastFourDigitYearMs =>
    Some(Date.fromTime(nowMs)->Date.toISOString->String.slice(~start=0, ~end=length))
  | _ => None
  }
}
