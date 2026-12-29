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

/** `status` is `pending`, `approved`, or `rejected`. */
type queueItem = {
  suggestionId: string,
  submittedUrl: string,
  note?: string,
  submitterReference: string,
  status: string,
  submittedAt: float,
  reviewedAt?: float,
  reviewNote?: string,
  approvedArticleId?: string,
}
type queuePage = ReadingRoomDomain.page<queueItem>

type listArgs = {cursor?: string}
type queueArgs = {status: string, cursor?: string}
type submitArgs = {submittedUrl: string, note?: string}
type withdrawArgs = {suggestionId: string}

/** `decision` is `approve` or `reject`; only an approval may link an article. */
type reviewArgs = {
  suggestionId: string,
  decision: string,
  reviewNote?: string,
  approvedArticleId?: string,
}

/** `existing` and `already_withdrawn` are confirmed no-ops. */
type changeResult = {state: string}
type reviewResult = {status: string}

type convexError = {
  data?: {code?: string},
}

type failure =
  | SignedOut
  | Denied
  | UrlInvalid
  | NoteInvalid
  | AlreadyReviewed
  | ArticleUnavailable
  | LimitReached
  | Unavailable
  | CursorInvalid
  | NetworkError
  | Unknown

type suggestionSource = {
  subscribeMine: (option<string>, suggestionPage => unit, failure => unit) => unsubscribe,
  submit: submitArgs => promise<result<changeResult, failure>>,
  withdraw: string => promise<result<changeResult, failure>>,
  /** Admin only: one status of the review queue. */
  subscribeQueue: (string, option<string>, queuePage => unit, failure => unit) => unsubscribe,
  review: reviewArgs => promise<result<reviewResult, failure>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<result<'value, failure>>),
  (convexError => promise<result<'value, failure>>),
) => promise<result<'value, failure>> = "then"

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

@send external convexOnUpdateQueue: (
  convexClient,
  functionReference,
  queueArgs,
  (queuePage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexReview: (
  convexClient,
  functionReference,
  reviewArgs,
) => promise<reviewResult> = "mutation"

let failureFromConvexError = (error: convexError): failure =>
  switch error.data {
  | Some({code: "unauthenticated"}) => SignedOut
  | Some({code: "denied" | "account_inactive"}) => Denied
  | Some({code: "url_invalid"}) => UrlInvalid
  | Some({code: "note_invalid"}) => NoteInvalid
  | Some({code: "suggestion_already_reviewed"}) => AlreadyReviewed
  | Some({code: "article_not_available"}) => ArticleUnavailable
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

let settle = (request: promise<'value>): promise<result<'value, failure>> =>
  promiseThen(
    request,
    value => Promise.resolve(Ok(value)),
    error => Promise.resolve(Error(failureFromConvexError(error))),
  )

let losesAccess = (failure: failure): bool => failure == SignedOut || failure == Denied

/** Browser transport for a reader's own suggestions and the admin review queue. */
let makeConvexSuggestionSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): suggestionSource => {
  let mineReference = makeFunctionReference("suggestionBrowser:mySuggestions")
  let submitReference = makeFunctionReference("suggestionBrowser:submitSuggestion")
  let withdrawReference = makeFunctionReference("suggestionBrowser:withdrawSuggestion")
  let queueReference = makeFunctionReference("suggestionBrowser:suggestionQueue")
  let reviewReference = makeFunctionReference("suggestionBrowser:reviewSuggestion")
  {
    subscribeMine: (cursor, onPage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateMine(client, mineReference, {cursor: ?cursor}, onFrame, onFailure),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        ~failureOfError=failureFromConvexError,
        ~signedOut=SignedOut,
        ~losesAccess,
        onPage,
        onError,
      ),
    submit: args => settle(convexSubmit(client, submitReference, args)),
    withdraw: suggestionId =>
      settle(convexWithdraw(client, withdrawReference, {suggestionId: suggestionId})),
    subscribeQueue: (status, cursor, onPage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateQueue(
            client,
            queueReference,
            {status, cursor: ?cursor},
            onFrame,
            onFailure,
          ),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        ~failureOfError=failureFromConvexError,
        ~signedOut=SignedOut,
        ~losesAccess,
        onPage,
        onError,
      ),
    review: args => settle(convexReview(client, reviewReference, args)),
  }
}
