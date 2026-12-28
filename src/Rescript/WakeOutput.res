/**
 * WK-08's closed output schema. Model output is untrusted: a rejection carries
 * only its code, never any part of the text.
 */
@tag("action")
type decision =
  | @as("pass") Pass
  | @as("share") Share({article: string, reason: string})
  | @as("invalid_result") InvalidResult

/** A one-line note can only lower the reason bound. */
let reasonBound = (noteLength: string, ~maxChars: int, ~oneLineChars: int): int =>
  noteLength == "oneLine" ? Math.Int.min(maxChars, oneLineChars) : maxChars

/** A one-line note can only lower the configured output cap. */
let outputCap = (noteLength: string, ~configuredTokens: int, ~oneLineTokens: int): int =>
  noteLength == "oneLine" ? Math.Int.min(configuredTokens, oneLineTokens) : configuredTokens

let controlCharacters = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

let hasExactKeys = (object: dict<JSON.t>, keys: array<string>): bool => {
  let actual = Dict.keysToArray(object)
  Array.length(actual) == Array.length(keys) && keys->Array.every(key => actual->Array.includes(key))
}

let validate = (
  rawOutput: string,
  ~candidateIds: array<string>,
  ~maxReasonChars: int,
): decision => {
  let parsed = try JSON.Decode.object(JSON.parseOrThrow(rawOutput)) catch {
  | _ => None
  }
  switch parsed {
  | None => InvalidResult
  | Some(object) =>
    switch (Dict.get(object, "action"), Dict.get(object, "article"), Dict.get(object, "reason")) {
    | (Some(String("pass")), None, None) if hasExactKeys(object, ["action"]) => Pass
    | (Some(String("share")), Some(String(article)), Some(String(text)))
      if hasExactKeys(object, ["action", "article", "reason"]) =>
      let reason = String.trim(text)
      if (
        candidateIds->Array.includes(article) &&
        reason != "" &&
        String.length(reason) <= maxReasonChars &&
        !RegExp.test(controlCharacters, reason)
      ) {
        Share({article, reason})
      } else {
        InvalidResult
      }
    | _ => InvalidResult
    }
  }
}
