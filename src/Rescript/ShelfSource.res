type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

/** `state` is `active`, `withdrawn`, `removal_unfinished`, or `removed`. */
type shelfRecord = {
  articleId: string,
  title: string,
  domain: string,
  sourceName: string,
  sourceUrl: string,
  state: string,
}
type shelfPage = ReadingRoomDomain.page<shelfRecord>

type listArgs = {cursor?: string}
type withdrawArgs = {articleId: string, reason: string}
type withdrawSourceArgs = {sourceName: string, reason: string}
type removeArgs = {articleId: string}
type publishArgs = {articleId: string}

/** `existing` is a confirmed no-op: the earlier post stands. */
type publishResult = {state: string, postId: string}

/** `existing` is a confirmed no-op: an earlier withdrawal stands. */
type withdrawResult = {state: string}
type withdrawSourceResult = {withdrawnCount: int}

/** `unfinished` means posts or stored copies remain; removing again continues. */
type removalResult = {state: string, removedPosts: int}

type convexError = {
  data?: {code?: string},
}

type failure =
  | SignedOut
  | Denied
  | CursorInvalid
  | NotFound
  | NotOnShelf
  | TooManyRecords
  | NetworkError
  | Unknown

type shelfSource = {
  subscribeRecords: (option<string>, shelfPage => unit, failure => unit) => unsubscribe,
  publishEditorPost: string => promise<result<publishResult, failure>>,
  withdraw: withdrawArgs => promise<result<withdrawResult, failure>>,
  withdrawSource: withdrawSourceArgs => promise<result<withdrawSourceResult, failure>>,
  removeForSource: string => promise<result<removalResult, failure>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexOnUpdateRecords: (
  convexClient,
  functionReference,
  listArgs,
  (shelfPage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexPublish: (
  convexClient,
  functionReference,
  publishArgs,
) => promise<publishResult> = "mutation"

@send external convexWithdraw: (
  convexClient,
  functionReference,
  withdrawArgs,
) => promise<withdrawResult> = "mutation"

@send external convexWithdrawSource: (
  convexClient,
  functionReference,
  withdrawSourceArgs,
) => promise<withdrawSourceResult> = "mutation"

@send external convexRemove: (
  convexClient,
  functionReference,
  removeArgs,
) => promise<removalResult> = "mutation"

let failureFromConvexError = (error: convexError): failure =>
  switch error.data {
  | Some({code: "denied"}) => Denied
  | Some({code: "cursor_invalid"}) => CursorInvalid
  | Some({code: "article_not_found" | "invalid_article_id"}) => NotFound
  | Some({code: "article_not_available"}) => NotOnShelf
  | Some({code: "withdraw_scan_exceeded"}) => TooManyRecords
  | Some(_) => Unknown
  | None => NetworkError
  }

/** The pager restarts on `cursor_invalid`; other codes only name the failure. */
let failureCode = (failure: failure): string =>
  switch failure {
  | SignedOut => "unauthenticated"
  | Denied => "denied"
  | CursorInvalid => "cursor_invalid"
  | NotFound => "article_not_found"
  | NotOnShelf => "article_not_available"
  | TooManyRecords => "withdraw_scan_exceeded"
  | NetworkError => "network_error"
  | Unknown => "unknown"
  }

let settle = (request: promise<'value>): promise<result<'value, failure>> =>
  promiseThen(
    request,
    value => Promise.resolve(Ok(value)),
    error => Promise.resolve(Error(failureFromConvexError(error))),
  )

/** One call visits one bounded page of posts, so this bounds one removal. */
let maxRemovalCalls = 40

/**
 * Repeat one started removal until nothing remains. A failure, the call bound,
 * or a changed session stops it while it is still `unfinished`.
 */
let rec removeRemaining = async (
  remove: unit => promise<result<removalResult, failure>>,
  ~sameSession: ref<bool>,
  ~callsLeft: int,
  ~removedPosts: int,
): removalResult =>
  if callsLeft <= 0 || !sameSession.contents {
    {state: "unfinished", removedPosts}
  } else {
    switch await remove() {
    | Ok({state: "unfinished", removedPosts: more}) =>
      await removeRemaining(
        remove,
        ~sameSession,
        ~callsLeft=callsLeft - 1,
        ~removedPosts=removedPosts + more,
      )
    | Ok({removedPosts: more}) => {state: "removed", removedPosts: removedPosts + more}
    | Error(_) => {state: "unfinished", removedPosts}
    }
  }

/** Browser transport for the admin-only shelf records. */
let makeConvexShelfSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): shelfSource => {
  let recordsReference = makeFunctionReference("shelfBrowser:shelfRecords")
  let publishReference = makeFunctionReference("shelfBrowser:publishEditorPost")
  let withdrawReference = makeFunctionReference("shelfBrowser:withdraw")
  let withdrawSourceReference = makeFunctionReference("shelfBrowser:withdrawSource")
  let removeReference = makeFunctionReference("shelfBrowser:removeForSource")
  {
    subscribeRecords: (cursor, onPage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateRecords(client, recordsReference, {cursor: ?cursor}, onFrame, onFailure),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        ~failureOfError=failureFromConvexError,
        ~signedOut=SignedOut,
        ~losesAccess=failure => failure == SignedOut || failure == Denied,
        onPage,
        onError,
      ),
    publishEditorPost: articleId =>
      settle(convexPublish(client, publishReference, {articleId: articleId})),
    withdraw: args => settle(convexWithdraw(client, withdrawReference, args)),
    withdrawSource: args => settle(convexWithdrawSource(client, withdrawSourceReference, args)),
    removeForSource: articleId => {
      let remove = () => settle(convexRemove(client, removeReference, {articleId: articleId}))
      ModerationSource.withSession(~subscribeAuth, async sameSession =>
        switch await remove() {
        | Ok({state: "unfinished", removedPosts}) =>
          Ok(
            await removeRemaining(
              remove,
              ~sameSession,
              ~callsLeft=maxRemovalCalls - 1,
              ~removedPosts,
            ),
          )
        | result => result
        }
      )
    },
  }
}
