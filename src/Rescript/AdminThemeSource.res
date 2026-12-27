type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type emptyArgs = {}
type historyCursorArgs = {cursor: string}
type saveThemeDraftArgs = {tokens: JSON.t}
type revertThemeToVersionArgs = {targetVersionNumber: float}
type unsubscribe = unit => unit

type adminThemeDraftFrame = {
  state: string,
  draftTokens?: JSON.t,
  draftUpdatedAt?: float,
  draftUpdatedByHandle?: string,
}

type contrastPair = {
  pair: string,
  ratio: float,
  floor: float,
  pass: bool,
}

type adminThemeHistoryItem = {
  versionNumber: float,
  publishedAt: float,
  revertedFromVersionId?: string,
  tokens: JSON.t,
  isCurrent: bool,
}

type adminThemeHistoryPage = {
  items: array<adminThemeHistoryItem>,
  nextCursor: Null.t<string>,
}

type saveThemeDraftValue = {
  draftUpdatedAt: float,
  warnings: array<contrastPair>,
}

type discardThemeDraftValue = {state: string}
type publishThemeDraftValue = {versionNumber: float, publishedAt: float}
type revertThemeToVersionValue = {
  versionNumber: float,
  revertedFromVersionId: string,
}

type tokenIssue = {path: string, code: string}

type themeFailureDetails = {
  issues?: array<tokenIssue>,
  pairs?: array<contrastPair>,
}

type serverThemeError = {
  code: string,
  details?: JSON.t,
}

type convexError = {
  data?: {code?: string, details?: JSON.t},
}

type serverThemeResult<'value> = {
  ok: bool,
  value?: 'value,
  error?: serverThemeError,
}

type themeFailureCode =
  | Unauthenticated
  | Denied
  | AccountInactive
  | TokensInvalid
  | ContrastFailure
  | DraftMissing
  | RevertTargetIsCurrent
  | RevertTargetUnknown
  | CursorInvalid
  | InvalidTimestamp
  | NetworkError
  | Unknown

type themeFailure = {
  kind: themeFailureCode,
  code: string,
  message: string,
  details?: themeFailureDetails,
}

type adminThemeResult<'value> = {
  ok: bool,
  value?: 'value,
  failure?: themeFailure,
}

type adminThemeSource = {
  subscribeDraft: (
    (adminThemeDraftFrame => unit),
    (themeFailure => unit),
  ) => unsubscribe,
  listHistory: option<string> => promise<adminThemeResult<adminThemeHistoryPage>>,
  saveDraft: JSON.t => promise<adminThemeResult<saveThemeDraftValue>>,
  discardDraft: unit => promise<adminThemeResult<discardThemeDraftValue>>,
  publishDraft: unit => promise<adminThemeResult<publishThemeDraftValue>>,
  revertVersion: float => promise<adminThemeResult<revertThemeToVersionValue>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexQueryAdminThemeHistoryFirst: (
  convexClient,
  functionReference,
  emptyArgs,
) => promise<serverThemeResult<adminThemeHistoryPage>> = "query"

@send external convexQueryAdminThemeHistoryCursor: (
  convexClient,
  functionReference,
  historyCursorArgs,
) => promise<serverThemeResult<adminThemeHistoryPage>> = "query"

@send external convexOnUpdateAdminThemeDraft: (
  convexClient,
  functionReference,
  emptyArgs,
  (serverThemeResult<adminThemeDraftFrame> => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexSaveThemeDraft: (
  convexClient,
  functionReference,
  saveThemeDraftArgs,
) => promise<serverThemeResult<saveThemeDraftValue>> = "mutation"

@send external convexDiscardThemeDraft: (
  convexClient,
  functionReference,
  emptyArgs,
) => promise<serverThemeResult<discardThemeDraftValue>> = "mutation"

@send external convexPublishThemeDraft: (
  convexClient,
  functionReference,
  emptyArgs,
) => promise<serverThemeResult<publishThemeDraftValue>> = "mutation"

@send external convexRevertThemeToVersion: (
  convexClient,
  functionReference,
  revertThemeToVersionArgs,
) => promise<serverThemeResult<revertThemeToVersionValue>> = "mutation"

let normalizeFailureCode = (code: string): themeFailureCode =>
  switch code {
  | "unauthenticated" => Unauthenticated
  | "denied" => Denied
  | "account_inactive" => AccountInactive
  | "tokens_invalid" => TokensInvalid
  | "contrast_failure" => ContrastFailure
  | "draft_missing" => DraftMissing
  | "revert_target_is_current" => RevertTargetIsCurrent
  | "revert_target_unknown" => RevertTargetUnknown
  | "cursor_invalid" => CursorInvalid
  | "invalid_timestamp" => InvalidTimestamp
  | _ => Unknown
  }

let failureCodeText = (code: themeFailureCode): string =>
  switch code {
  | Unauthenticated => "unauthenticated"
  | Denied => "denied"
  | AccountInactive => "account_inactive"
  | TokensInvalid => "tokens_invalid"
  | ContrastFailure => "contrast_failure"
  | DraftMissing => "draft_missing"
  | RevertTargetIsCurrent => "revert_target_is_current"
  | RevertTargetUnknown => "revert_target_unknown"
  | CursorInvalid => "cursor_invalid"
  | InvalidTimestamp => "invalid_timestamp"
  | NetworkError => "network_error"
  | Unknown => "unknown"
  }

let failureMessage = (code: themeFailureCode): string =>
  switch code {
  | Unauthenticated => "Sign in with your email to administer the theme."
  | Denied | AccountInactive => "Administrator access is required."
  | TokensInvalid => "The theme tokens are invalid."
  | ContrastFailure => "The theme does not meet the required contrast floors."
  | DraftMissing => "Save a theme draft before publishing."
  | RevertTargetIsCurrent => "That theme version is already current."
  | RevertTargetUnknown => "The requested theme version is not available."
  | CursorInvalid => "The theme history cursor is invalid."
  | InvalidTimestamp => "The theme request timestamp is invalid."
  | NetworkError | Unknown => "The theme request could not be completed."
  }

let decodeString = (object: dict<JSON.t>, key: string): option<string> =>
  switch Dict.get(object, key) {
  | Some(value) => JSON.Decode.string(value)
  | None => None
  }

let decodeFloat = (object: dict<JSON.t>, key: string): option<float> =>
  switch Dict.get(object, key) {
  | Some(value) => JSON.Decode.float(value)
  | None => None
  }

let decodeBool = (object: dict<JSON.t>, key: string): option<bool> =>
  switch Dict.get(object, key) {
  | Some(value) => JSON.Decode.bool(value)
  | None => None
  }

let decodeTokenIssue = (value: JSON.t): option<tokenIssue> =>
  switch JSON.Decode.object(value) {
  | None => None
  | Some(object) =>
    switch (decodeString(object, "path"), decodeString(object, "code")) {
    | (Some(path), Some(code)) => Some({path, code})
    | _ => None
    }
  }

let decodeContrastPair = (value: JSON.t): option<contrastPair> =>
  switch JSON.Decode.object(value) {
  | None => None
  | Some(object) =>
    switch (
      decodeString(object, "pair"),
      decodeFloat(object, "ratio"),
      decodeFloat(object, "floor"),
      decodeBool(object, "pass"),
    ) {
    | (Some(pair), Some(ratio), Some(floor), Some(pass)) =>
      Some({pair, ratio, floor, pass})
    | _ => None
    }
  }

let decodeFailureDetails = (value: JSON.t): option<themeFailureDetails> =>
  switch JSON.Decode.object(value) {
  | None => None
  | Some(object) =>
    switch Dict.get(object, "issues") {
    | Some(rawIssues) =>
      switch JSON.Decode.array(rawIssues) {
      | Some(issues) => Some({issues: issues->Array.filterMap(decodeTokenIssue)})
      | None => None
      }
    | None =>
      switch Dict.get(object, "pairs") {
      | Some(rawPairs) =>
        switch JSON.Decode.array(rawPairs) {
        | Some(pairs) => Some({pairs: pairs->Array.filterMap(decodeContrastPair)})
        | None => None
        }
      | None => None
      }
    }
  }

let failureFromServerError = (error: serverThemeError): themeFailure => {
  let kind = normalizeFailureCode(error.code)
  let details =
    switch error.details {
    | Some(rawDetails) => decodeFailureDetails(rawDetails)
    | None => None
    }
  {
    kind,
    code: failureCodeText(kind),
    message: failureMessage(kind),
    details: ?details,
  }
}

let failureFromConvexError = (error: convexError): themeFailure => {
  let kind =
    switch error.data {
    | Some(data) =>
      switch data.code {
      | Some(code) => normalizeFailureCode(code)
      | None => Unknown
      }
    | None => NetworkError
    }
  let details =
    switch error.data {
    | Some(data) =>
      switch data.details {
      | Some(rawDetails) => decodeFailureDetails(rawDetails)
      | None => None
      }
    | None => None
    }
  {
    kind,
    code: failureCodeText(kind),
    message: failureMessage(kind),
    details: ?details,
  }
}

let networkFailure = (): themeFailure => {
  kind: NetworkError,
  code: "network_error",
  message: failureMessage(NetworkError),
}

let success = (value: 'value): adminThemeResult<'value> => {ok: true, value}

let failed = (failure: themeFailure): adminThemeResult<'value> => {
  ok: false,
  failure,
}

let fromServerResult = (
  result: serverThemeResult<'value>,
): adminThemeResult<'value> =>
  switch (result.ok, result.value, result.error) {
  | (true, Some(value), _) => success(value)
  | (_, _, Some(error)) => failed(failureFromServerError(error))
  | _ => failed(failureFromServerError({code: "unknown"}))
  }


/**
 * Browser transport for the authenticated admin theme boundary. The caller
 * supplies the same WorkOS-authenticated Convex client used by the reading
 * room; no identity, role, token-publish, or provider-secret field is accepted.
 */
let makeConvexAdminThemeSource = (client: convexClient): adminThemeSource => {
  let draftReference = makeFunctionReference("adminThemes:adminThemeDraft")
  let historyReference = makeFunctionReference("adminThemes:listThemeVersions")
  let saveReference = makeFunctionReference("adminThemes:saveThemeDraft")
  let discardReference = makeFunctionReference("adminThemes:discardThemeDraft")
  let publishReference = makeFunctionReference("adminThemes:publishThemeDraft")
  let revertReference = makeFunctionReference("adminThemes:revertThemeToVersion")
  {
    subscribeDraft: (onDraft, onError) =>
      convexOnUpdateAdminThemeDraft(
        client,
        draftReference,
        {},
        result =>
          switch (result.ok, result.value, result.error) {
          | (true, Some(value), _) => onDraft(value)
          | (_, _, Some(error)) => onError(failureFromServerError(error))
          | _ => onError(networkFailure())
          },
        error => onError(failureFromConvexError(error)),
      ),
    listHistory: cursor =>
      promiseThen(
        switch cursor {
        | None => convexQueryAdminThemeHistoryFirst(client, historyReference, {})
        | Some(cursor) =>
          convexQueryAdminThemeHistoryCursor(client, historyReference, {cursor: cursor})
        },
        result => Promise.resolve(fromServerResult(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    saveDraft: tokens =>
      promiseThen(
        convexSaveThemeDraft(client, saveReference, {tokens: tokens}),
        result => Promise.resolve(fromServerResult(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    discardDraft: () =>
      promiseThen(
        convexDiscardThemeDraft(client, discardReference, {}),
        result => Promise.resolve(fromServerResult(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    publishDraft: () =>
      promiseThen(
        convexPublishThemeDraft(client, publishReference, {}),
        result => Promise.resolve(fromServerResult(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    revertVersion: targetVersionNumber =>
      promiseThen(
        convexRevertThemeToVersion(client, revertReference, {
          targetVersionNumber: targetVersionNumber,
        }),
        result => Promise.resolve(fromServerResult(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
  }
}

/**
 * Compile-time consumer proof: the admin adapter accepts the exact client
 * type used by the WorkOS-authenticated reading-room transport.
 */
let makeAdminThemeSourceForReadingRoomClient = (
  client: ConvexReadingRoomSource.convexClient,
): adminThemeSource => makeConvexAdminThemeSource(client)
