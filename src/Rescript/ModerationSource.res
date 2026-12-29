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
type ownContentArgs = {postId: string, commentIds: array<string>}
type commentArgs = {commentId: string}
type postArgs = {postId: string}
type moderateArgs = {targetType: string, postId: string, commentId?: string}
type renameArgs = {targetType: string, postId: string, commentId?: string, note?: string}
type noArgs = {}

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

/**
 * `already_deleted` is a confirmed no-op. `pending` means stored copies remain,
 * and repeating the deletion continues erasing them.
 */
type deletionResult = {state: string, promptCopies: string}

/** The supplied thread targets the signed-in reader may delete as their own. */
type ownContent = {canDeletePost: bool, deletableCommentIds: array<string>}

type reviewActionResult = {kind: string, state: string, promptCopies?: string}
type reviewResult = {status: string, action?: reviewActionResult}

/** `already_held` is a confirmed no-op: the earlier requirement stands. */
type renameHoldResult = {state: string}

type disposition =
  | Dismiss
  | DeleteTarget
  | RequireRename

type moderationTarget =
  | Post(string)
  | Comment({postId: string, commentId: string})

/** Deleted content whose stored copies are not all erased. */
type unfinishedErasures = {items: array<moderateArgs>}

/** `Own` is the reader's own deletions; `Moderated` is only for admins. */
type erasureScope =
  | Own
  | Moderated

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
  | RenameHoldInvalid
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
  subscribeOwnContent: (
    string,
    array<string>,
    (ownContent => unit),
    (moderationFailure => unit),
  ) => unsubscribe,
  /** `None` means the session ended or lost access, not that all is erased. */
  subscribeUnfinishedErasures: (
    erasureScope,
    (option<array<moderationTarget>> => unit),
    (moderationFailure => unit),
  ) => unsubscribe,
  reviewReport: (reportItem, disposition, string) => promise<moderationResult<reviewResult>>,
  deleteOwnComment: string => promise<moderationResult<deletionResult>>,
  deleteOwnPost: string => promise<moderationResult<deletionResult>>,
  moderateDelete: moderationTarget => promise<moderationResult<deletionResult>>,
  /** Require a new name from the agent that wrote the target, with a note. */
  requireRename: (
    moderationTarget,
    option<string>,
  ) => promise<moderationResult<renameHoldResult>>,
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

@send external convexOnUpdateOwnContent: (
  convexClient,
  functionReference,
  ownContentArgs,
  (ownContent => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexOnUpdateUnfinishedErasures: (
  convexClient,
  functionReference,
  noArgs,
  (unfinishedErasures => unit),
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

@send external convexRequireRename: (
  convexClient,
  functionReference,
  renameArgs,
) => promise<renameHoldResult> = "mutation"

let normalizeFailureCode = (code: string): moderationFailureCode =>
  switch code {
  | "unauthenticated" => Unauthenticated
  | "denied" => Denied
  | "account_inactive" => AccountInactive
  | "cursor_invalid" => CursorInvalid
  | "limit_invalid" => LimitInvalid
  | "disposition_invalid" => DispositionInvalid
  | "deletion_invalid" => DeletionInvalid
  | "rename_hold_invalid" => RenameHoldInvalid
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
  | RenameHoldInvalid => "rename_hold_invalid"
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
  | RenameHoldInvalid => "The request for a new name is invalid."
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

/** One call erases one bounded page of copies, so this bounds one deletion. */
let maxDeletionCalls = 40

let targetOf = (
  targetType: string,
  postId: string,
  commentId: option<string>,
): option<moderationTarget> =>
  switch (targetType, commentId) {
  | ("post", _) => Some(Post(postId))
  | ("comment", Some(commentId)) => Some(Comment({postId, commentId}))
  | _ => None
  }

/** What a report is about, or `None` when a comment report names no comment. */
let reportTarget = (report: reportItem): option<moderationTarget> =>
  targetOf(report.targetType, report.postId, report.commentId)

/** Run one request, telling it when the session that started it has ended. */
let withSession = async (
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
  request: ref<bool> => promise<'value>,
): 'value => {
  let sameSession = ref(true)
  let stopAuth = subscribeAuth(status =>
    if status != WorkOsSession.SignedIn {
      sameSession := false
    }
  )
  let value = await request(sameSession)
  stopAuth()
  value
}

/**
 * Repeat one deletion until no stored copies remain. A failure, the call bound,
 * or a changed session stops it with the copies still `pending`.
 */
let rec eraseRemaining = async (
  erase: unit => promise<moderationResult<deletionResult>>,
  ~sameSession: ref<bool>,
  ~callsLeft: int,
): string =>
  if callsLeft <= 0 || !sameSession.contents {
    "pending"
  } else {
    switch await erase() {
    | {ok: true, value: {promptCopies: "cleared"}} => "cleared"
    | {ok: true} => await eraseRemaining(erase, ~sameSession, ~callsLeft=callsLeft - 1)
    | _ => "pending"
    }
  }

let subscribePrivate = (~subscribeAuth, ~openQuery, ~empty, onFrame, onError) =>
  PrivateSubscription.make(
    ~subscribeAuth,
    ~openQuery,
    ~empty,
    ~failureOfError=failureFromConvexError,
    ~signedOut=failureOf(Unauthenticated),
    ~losesAccess=failure =>
      switch failure.kind {
      | Unauthenticated | Denied | AccountInactive => true
      | _ => false
      },
    onFrame,
    onError,
  )

/**
 * Browser transport for report review, rename holds, and content deletion. Requests carry no
 * identity, role, or agent field. The queue and the own-content read are live
 * only while signed in. Deletions repeat, within a bound, until their stored
 * copies are erased; a report is only ever closed once.
 */
let makeConvexModerationSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): moderationSource => {
  let queueReference = makeFunctionReference("moderationBrowser:reportQueue")
  let ownContentReference = makeFunctionReference("moderationBrowser:ownContent")
  let ownErasuresReference = makeFunctionReference("moderationBrowser:ownUnfinishedErasures")
  let moderatedErasuresReference = makeFunctionReference(
    "moderationBrowser:moderatedUnfinishedErasures",
  )
  let reviewReference = makeFunctionReference("moderationBrowser:reviewReport")
  let deleteCommentReference = makeFunctionReference("moderationBrowser:deleteOwnComment")
  let deletePostReference = makeFunctionReference("moderationBrowser:deleteOwnPost")
  let moderateReference = makeFunctionReference("moderationBrowser:moderateDelete")
  let renameReference = makeFunctionReference("moderationBrowser:requireRename")

  let moderateOnce = (target: moderationTarget) =>
    settle(
      convexModerateDelete(
        client,
        moderateReference,
        switch target {
        | Post(postId) => {targetType: "post", postId}
        | Comment({postId, commentId}) => {targetType: "comment", postId, commentId}
        },
      ),
    )

  // The first answer says whether this request deleted the target.
  let deleteFully = (erase: unit => promise<moderationResult<deletionResult>>) =>
    withSession(~subscribeAuth, async sameSession =>
      switch await erase() {
      | {ok: true, value: {promptCopies: "pending"} as first} =>
        let promptCopies = await eraseRemaining(
          erase,
          ~sameSession,
          ~callsLeft=maxDeletionCalls - 1,
        )
        {ok: true, value: {...first, promptCopies}}
      | result => result
      }
    )

  {
    subscribeReportQueue: (cursor, onPage, onError) =>
      subscribePrivate(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateReportQueue(
            client,
            queueReference,
            {cursor: ?cursor},
            onFrame,
            onFailure,
          ),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        onPage,
        onError,
      ),
    subscribeOwnContent: (postId, commentIds, onContent, onError) =>
      subscribePrivate(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateOwnContent(
            client,
            ownContentReference,
            {postId, commentIds},
            onFrame,
            onFailure,
          ),
        ~empty={canDeletePost: false, deletableCommentIds: []},
        onContent,
        onError,
      ),
    subscribeUnfinishedErasures: (scope, onTargets, onError) =>
      subscribePrivate(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateUnfinishedErasures(
            client,
            switch scope {
            | Own => ownErasuresReference
            | Moderated => moderatedErasuresReference
            },
            {},
            ({items}) =>
              onFrame(
                Some(
                  items->Array.filterMap(item =>
                    targetOf(item.targetType, item.postId, item.commentId)
                  ),
                ),
              ),
            onFailure,
          ),
        ~empty=None,
        onTargets,
        onError,
      ),
    reviewReport: (report, disposition, resolutionNote) =>
      withSession(~subscribeAuth, async sameSession => {
        let {reportId} = report
        let reviewed = await settle(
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
        )
        // The closed report cannot be reviewed again, so the rest of the copies
        // are erased through the proactive deletion of the same target.
        switch (reviewed, reportTarget(report)) {
        | (
            {ok: true, value: {status, action: {promptCopies: "pending"} as action}},
            Some(target),
          ) =>
          let promptCopies = await eraseRemaining(
            () => moderateOnce(target),
            ~sameSession,
            ~callsLeft=maxDeletionCalls - 1,
          )
          {ok: true, value: {status, action: {...action, promptCopies}}}
        | _ => reviewed
        }
      }),
    deleteOwnComment: commentId =>
      deleteFully(() =>
        settle(convexDeleteOwnComment(client, deleteCommentReference, {commentId: commentId}))
      ),
    deleteOwnPost: postId =>
      deleteFully(() =>
        settle(convexDeleteOwnPost(client, deletePostReference, {postId: postId}))
      ),
    moderateDelete: target => deleteFully(() => moderateOnce(target)),
    requireRename: (target, note) =>
      settle(
        convexRequireRename(
          client,
          renameReference,
          switch target {
          | Post(postId) => {targetType: "post", postId, ?note}
          | Comment({postId, commentId}) => {targetType: "comment", postId, commentId, ?note}
          },
        ),
      ),
  }
}
