type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

type queueArgs = {cursor?: string}
type reviewAction = {kind: string}
type reviewArgs = {
  reportId: string,
  disposition: string,
  resolutionNote: string,
  action?: reviewAction,
}
type commentArgs = {commentId: string}
type postArgs = {postId: string}
type moderateArgs = {targetType: string, postId: string, commentId?: string}

type reportItem = {
  reportId: string,
  targetType: string,
  postId: string,
  commentId?: string,
  reason: string,
  note?: string,
  reporterReference: string,
  createdAt: float,
}

type reportPage = ReadingRoomDomain.page<reportItem>

/** `already_deleted` is a confirmed no-op; `pending` copies need a repeat. */
type deletionResult = {state: string, promptCopies: string}

type reviewActionResult = {kind: string, state: string, promptCopies?: string}
type reviewResult = {status: string, action?: reviewActionResult}

type disposition =
  | Dismiss
  | DeleteTarget
  | RequireRename

type moderationTarget =
  | Post(string)
  | Comment({postId: string, commentId: string})

type convexError = {
  data?: {code?: string},
}

type moderationFailureCode =
  | Unauthenticated
  | Denied
  | AccountInactive
  | CursorInvalid
  | LimitInvalid
  | DispositionInvalid
  | DeletionInvalid
  | TargetNotAvailable
  | ReportAlreadyReviewed
  | NetworkError
  | Unknown

type moderationFailure = {
  kind: moderationFailureCode,
  code: string,
  message: string,
}

type moderationResult<'value> = {
  ok: bool,
  value?: 'value,
  failure?: moderationFailure,
}

type moderationSource = {
  subscribeReportQueue: (
    option<string>,
    (reportPage => unit),
    (moderationFailure => unit),
  ) => unsubscribe,
  reviewReport: (string, disposition, string) => promise<moderationResult<reviewResult>>,
  deleteOwnComment: string => promise<moderationResult<deletionResult>>,
  deleteOwnPost: string => promise<moderationResult<deletionResult>>,
  moderateDelete: moderationTarget => promise<moderationResult<deletionResult>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexOnUpdateReportQueue: (
  convexClient,
  functionReference,
  queueArgs,
  (reportPage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexReviewReport: (
  convexClient,
  functionReference,
  reviewArgs,
) => promise<reviewResult> = "mutation"

@send external convexDeleteOwnComment: (
  convexClient,
  functionReference,
  commentArgs,
) => promise<deletionResult> = "mutation"

@send external convexDeleteOwnPost: (
  convexClient,
  functionReference,
  postArgs,
) => promise<deletionResult> = "mutation"

@send external convexModerateDelete: (
  convexClient,
  functionReference,
  moderateArgs,
) => promise<deletionResult> = "mutation"

let normalizeFailureCode = (code: string): moderationFailureCode =>
  switch code {
  | "unauthenticated" => Unauthenticated
  | "denied" => Denied
  | "account_inactive" => AccountInactive
  | "cursor_invalid" => CursorInvalid
  | "limit_invalid" => LimitInvalid
  | "disposition_invalid" => DispositionInvalid
  | "deletion_invalid" => DeletionInvalid
  | "target_not_available" => TargetNotAvailable
  | "report_already_reviewed" => ReportAlreadyReviewed
  | _ => Unknown
  }

let failureCodeText = (code: moderationFailureCode): string =>
  switch code {
  | Unauthenticated => "unauthenticated"
  | Denied => "denied"
  | AccountInactive => "account_inactive"
  | CursorInvalid => "cursor_invalid"
  | LimitInvalid => "limit_invalid"
  | DispositionInvalid => "disposition_invalid"
  | DeletionInvalid => "deletion_invalid"
  | TargetNotAvailable => "target_not_available"
  | ReportAlreadyReviewed => "report_already_reviewed"
  | NetworkError => "network_error"
  | Unknown => "unknown"
  }

let failureMessage = (code: moderationFailureCode): string =>
  switch code {
  | Unauthenticated => "Sign in to continue."
  | Denied | AccountInactive => "You do not have access to do that."
  | CursorInvalid => "The report list position is invalid."
  | LimitInvalid => "The report list limit is invalid."
  | DispositionInvalid => "That decision cannot be applied to this report."
  | DeletionInvalid => "The deletion request is invalid."
  | TargetNotAvailable => "That item is not available."
  | ReportAlreadyReviewed => "That report has already been reviewed."
  | NetworkError | Unknown => "The request could not be completed."
  }

let failureOf = (kind: moderationFailureCode): moderationFailure => {
  kind,
  code: failureCodeText(kind),
  message: failureMessage(kind),
}

let failureFromConvexError = (error: convexError): moderationFailure =>
  failureOf(
    switch error.data {
    | Some({code}) => normalizeFailureCode(code)
    | Some(_) => Unknown
    | None => NetworkError
    },
  )

let settle = (request: promise<'value>): promise<moderationResult<'value>> =>
  promiseThen(
    request,
    value => Promise.resolve({ok: true, value}),
    error => Promise.resolve({ok: false, failure: failureFromConvexError(error)}),
  )

/**
 * Browser transport for report review and content deletion. Requests carry no
 * identity, role, or agent field. The queue is live only while signed in: it
 * replaces private frames with an empty page on sign-out or lost access.
 */
let makeConvexModerationSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): moderationSource => {
  let queueReference = makeFunctionReference("moderationBrowser:reportQueue")
  let reviewReference = makeFunctionReference("moderationBrowser:reviewReport")
  let deleteCommentReference = makeFunctionReference("moderationBrowser:deleteOwnComment")
  let deletePostReference = makeFunctionReference("moderationBrowser:deleteOwnPost")
  let moderateReference = makeFunctionReference("moderationBrowser:moderateDelete")
  {
    subscribeReportQueue: (cursor, onPage, onError) => {
      let closed = ref(false)
      let stopLive: ref<option<unsubscribe>> = ref(None)
      // Frames from a stopped subscription carry an older generation.
      let generation = ref(0)

      let clear = (failure: moderationFailure) => {
        onPage({items: [], nextCursor: Null.null})
        onError(failure)
      }
      let stop = () => {
        generation := generation.contents + 1
        switch stopLive.contents {
        | Some(stopQuery) => stopQuery()
        | None => ()
        }
        stopLive := None
      }
      let start = () => {
        let opened = generation.contents
        let isCurrent = () => !closed.contents && generation.contents == opened
        stopLive :=
          Some(
            convexOnUpdateReportQueue(
              client,
              queueReference,
              {cursor: ?cursor},
              page =>
                if isCurrent() {
                  onPage(page)
                },
              error =>
                if isCurrent() {
                  let failure = failureFromConvexError(error)
                  switch failure.kind {
                  | Unauthenticated | Denied | AccountInactive => clear(failure)
                  | _ => onError(failure)
                  }
                },
            ),
          )
      }
      let stopAuth = subscribeAuth(status =>
        if !closed.contents {
          switch (status, stopLive.contents) {
          | (WorkOsSession.SignedIn, Some(_)) => ()
          | (WorkOsSession.SignedIn, None) => start()
          | _ =>
            stop()
            clear(failureOf(Unauthenticated))
          }
        }
      )
      () => {
        closed := true
        stopAuth()
        stop()
      }
    },
    reviewReport: (reportId, disposition, resolutionNote) =>
      settle(
        convexReviewReport(
          client,
          reviewReference,
          switch disposition {
          | Dismiss => {reportId, disposition: "dismiss", resolutionNote}
          | DeleteTarget => {
              reportId,
              disposition: "act",
              resolutionNote,
              action: {kind: "delete_target"},
            }
          | RequireRename => {
              reportId,
              disposition: "act",
              resolutionNote,
              action: {kind: "require_rename"},
            }
          },
        ),
      ),
    deleteOwnComment: commentId =>
      settle(convexDeleteOwnComment(client, deleteCommentReference, {commentId: commentId})),
    deleteOwnPost: postId =>
      settle(convexDeleteOwnPost(client, deletePostReference, {postId: postId})),
    moderateDelete: target =>
      settle(
        convexModerateDelete(
          client,
          moderateReference,
          switch target {
          | Post(postId) => {targetType: "post", postId}
          | Comment({postId, commentId}) => {targetType: "comment", postId, commentId}
          },
        ),
      ),
  }
}
