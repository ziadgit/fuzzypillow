type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

/** `status` is `pending`, `approved`, `rejected`, or `withdrawn`. */
type suggestion = {
  suggestionId: string,
  submittedUrl: string,
  note?: string,
  status: string,
  submittedAt: float,
  reviewedAt?: float,
}
type suggestionPage = ReadingRoomDomain.page<suggestion>

type listArgs = {cursor?: string}
type submitArgs = {submittedUrl: string, note?: string}
type withdrawArgs = {suggestionId: string}

/** `existing` and `already_withdrawn` are confirmed no-ops. */
type changeResult = {state: string}

type convexError = {
  data?: {code?: string},
}

type failure =
  | SignedOut
  | Denied
  | UrlInvalid
  | NoteInvalid
  | AlreadyReviewed
  | LimitReached
  | Unavailable
  | CursorInvalid
  | NetworkError
  | Unknown

type suggestionSource = {
  subscribeMine: (option<string>, suggestionPage => unit, failure => unit) => unsubscribe,
  submit: submitArgs => promise<result<changeResult, failure>>,
  withdraw: string => promise<result<changeResult, failure>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<changeResult>,
  (changeResult => promise<result<changeResult, failure>>),
  (convexError => promise<result<changeResult, failure>>),
) => promise<result<changeResult, failure>> = "then"

@send external convexOnUpdateMine: (
  convexClient,
  functionReference,
  listArgs,
  (suggestionPage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexSubmit: (
  convexClient,
  functionReference,
  submitArgs,
) => promise<changeResult> = "mutation"

@send external convexWithdraw: (
  convexClient,
  functionReference,
  withdrawArgs,
) => promise<changeResult> = "mutation"

let failureFromConvexError = (error: convexError): failure =>
  switch error.data {
  | Some({code: "unauthenticated"}) => SignedOut
  | Some({code: "denied" | "account_inactive"}) => Denied
  | Some({code: "url_invalid"}) => UrlInvalid
  | Some({code: "note_invalid"}) => NoteInvalid
  | Some({code: "suggestion_already_reviewed"}) => AlreadyReviewed
  | Some({code: "abuse_limit"}) => LimitReached
  | Some({code: "abuse_policy_unconfigured"}) => Unavailable
  | Some({code: "cursor_invalid"}) => CursorInvalid
  | Some(_) => Unknown
  | None => NetworkError
  }

/** The pager restarts on `cursor_invalid`; other codes only name the failure. */
let failureCode = (failure: failure): string =>
  switch failure {
  | CursorInvalid => "cursor_invalid"
  | SignedOut | Denied => "denied"
  | _ => "unavailable"
  }

let settle = (request: promise<changeResult>): promise<result<changeResult, failure>> =>
  promiseThen(
    request,
    value => Promise.resolve(Ok(value)),
    error => Promise.resolve(Error(failureFromConvexError(error))),
  )

/** Browser transport for a reader's own suggestions, live while signed in. */
let makeConvexSuggestionSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): suggestionSource => {
  let mineReference = makeFunctionReference("suggestionBrowser:mySuggestions")
  let submitReference = makeFunctionReference("suggestionBrowser:submitSuggestion")
  let withdrawReference = makeFunctionReference("suggestionBrowser:withdrawSuggestion")
  {
    subscribeMine: (cursor, onPage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateMine(client, mineReference, {cursor: ?cursor}, onFrame, onFailure),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        ~failureOfError=failureFromConvexError,
        ~signedOut=SignedOut,
        ~losesAccess=failure => failure == SignedOut || failure == Denied,
        onPage,
        onError,
      ),
    submit: args => settle(convexSubmit(client, submitReference, args)),
    withdraw: suggestionId =>
      settle(convexWithdraw(client, withdrawReference, {suggestionId: suggestionId})),
  }
}
