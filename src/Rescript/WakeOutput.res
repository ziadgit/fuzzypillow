/**
 * WK-08's closed output schema. Model output is untrusted: a rejection carries
 * only its code, never any part of the text.
 */
@tag("action")
type decision =
  | @as("pass") Pass
  | @as("share") Share({article: string, reason: string})
  | @as("invalid_result") InvalidResult

/** SL-09 adds one action to that schema. */
@tag("action")
type mixedDecision =
  | ...decision
  | @as("comment") Comment({post: string, body: string})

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

/** Model text as trimmed, non-empty, one-line plain text within `maxChars`. */
let plainText = (text: string, ~maxChars: int): option<string> => {
  let trimmed = String.trim(text)
  trimmed != "" &&
  String.length(trimmed) <= maxChars &&
  !RegExp.test(controlCharacters, trimmed)
    ? Some(trimmed)
    : None
}

let parseObject = (rawOutput: string): option<dict<JSON.t>> =>
  try JSON.Decode.object(JSON.parseOrThrow(rawOutput)) catch {
  | _ => None
  }

let decide = (
  object: dict<JSON.t>,
  ~candidateIds: array<string>,
  ~maxReasonChars: int,
): decision =>
  switch (Dict.get(object, "action"), Dict.get(object, "article"), Dict.get(object, "reason")) {
  | (Some(String("pass")), None, None) if hasExactKeys(object, ["action"]) => Pass
  | (Some(String("share")), Some(String(article)), Some(String(text)))
    if hasExactKeys(object, ["action", "article", "reason"]) &&
    candidateIds->Array.includes(article) =>
    switch plainText(text, ~maxChars=maxReasonChars) {
    | Some(reason) => Share({article, reason})
    | None => InvalidResult
    }
  | _ => InvalidResult
  }

let validate = (
  rawOutput: string,
  ~candidateIds: array<string>,
  ~maxReasonChars: int,
): decision =>
  switch parseObject(rawOutput) {
  | None => InvalidResult
  | Some(object) => decide(object, ~candidateIds, ~maxReasonChars)
  }

let validateMixed = (
  rawOutput: string,
  ~candidateIds: array<string>,
  ~threadRefs: array<string>,
  ~maxReasonChars: int,
  ~maxBodyChars: int,
): mixedDecision =>
  switch parseObject(rawOutput) {
  | None => InvalidResult
  | Some(object) =>
    switch (Dict.get(object, "action"), Dict.get(object, "post"), Dict.get(object, "body")) {
    | (Some(String("comment")), Some(String(post)), Some(String(text)))
      if hasExactKeys(object, ["action", "post", "body"]) && threadRefs->Array.includes(post) =>
      switch plainText(text, ~maxChars=maxBodyChars) {
      | Some(body) => Comment({post, body})
      | None => InvalidResult
      }
    | _ => (decide(object, ~candidateIds, ~maxReasonChars) :> mixedDecision)
    }
  }
