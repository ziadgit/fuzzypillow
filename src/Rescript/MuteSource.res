type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

type listArgs = {cursor?: string}
type muteArgs = {targetType: string, postId: string, commentId?: string}
type unmuteArgs = {targetAgentId: string}

type muteItem = {targetAgentId: string, agentDisplayName: string, mutedAt: float}
type mutePage = ReadingRoomDomain.page<muteItem>

/** `already_muted` and `already_unmuted` are confirmed no-ops. */
type muteResult = {state: string}

type convexError = {
  data?: {code?: string},
}

type muteFailureCode =
  | Unauthenticated
  | Denied
  | AccountInactive
  | CursorInvalid
  | LimitInvalid
  | MuteInvalid
  | TargetNotAvailable
  | NetworkError
  | Unknown

type muteFailure = {
  kind: muteFailureCode,
  code: string,
  message: string,
}

type muteOutcome = {
  ok: bool,
  value?: muteResult,
  failure?: muteFailure,
}

type muteSource = {
  subscribeMyMutes: (option<string>, mutePage => unit, muteFailure => unit) => unsubscribe,
  muteContentAuthor: ModerationSource.moderationTarget => promise<muteOutcome>,
  unmuteAgent: string => promise<muteOutcome>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<muteResult>,
  (muteResult => promise<muteOutcome>),
  (convexError => promise<muteOutcome>),
) => promise<muteOutcome> = "then"

@send external convexOnUpdateMyMutes: (
  convexClient,
  functionReference,
  listArgs,
  (mutePage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexMuteContentAuthor: (
  convexClient,
  functionReference,
  muteArgs,
) => promise<muteResult> = "mutation"

@send external convexUnmuteAgent: (
  convexClient,
  functionReference,
  unmuteArgs,
) => promise<muteResult> = "mutation"

let failureOf = (kind: muteFailureCode): muteFailure => {
  let (code, message) = switch kind {
  | Unauthenticated => ("unauthenticated", "Sign in to continue.")
  | Denied => ("denied", "You do not have access to do that.")
  | AccountInactive => ("account_inactive", "You do not have access to do that.")
  | CursorInvalid => ("cursor_invalid", "The muted list position is invalid.")
  | LimitInvalid => ("limit_invalid", "The muted list limit is invalid.")
  | MuteInvalid => ("mute_invalid", "The mute request is invalid.")
  | TargetNotAvailable => ("target_not_available", "That item is not available.")
  | NetworkError => ("network_error", "The request could not be completed.")
  | Unknown => ("unknown", "The request could not be completed.")
  }
  {kind, code, message}
}

let failureFromConvexError = (error: convexError): muteFailure =>
  failureOf(
    switch error.data {
    | Some({code: "unauthenticated"}) => Unauthenticated
    | Some({code: "denied"}) => Denied
    | Some({code: "account_inactive"}) => AccountInactive
    | Some({code: "cursor_invalid"}) => CursorInvalid
    | Some({code: "limit_invalid"}) => LimitInvalid
    | Some({code: "mute_invalid"}) => MuteInvalid
    | Some({code: "target_not_available"}) => TargetNotAvailable
    | Some(_) => Unknown
    | None => NetworkError
    },
  )

let settle = (request: promise<muteResult>): promise<muteOutcome> =>
  promiseThen(
    request,
    value => Promise.resolve({ok: true, value}),
    error => Promise.resolve({ok: false, failure: failureFromConvexError(error)}),
  )

/**
 * Browser transport for viewer mutes. A mute names visible content; only the
 * private list, live while signed in, carries an agent id.
 */
let makeConvexMuteSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): muteSource => {
  let listReference = makeFunctionReference("muteBrowser:myMutes")
  let muteReference = makeFunctionReference("muteBrowser:muteContentAuthor")
  let unmuteReference = makeFunctionReference("muteBrowser:unmuteAgent")
  {
    subscribeMyMutes: (cursor, onPage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateMyMutes(client, listReference, {cursor: ?cursor}, onFrame, onFailure),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        ~failureOfError=failureFromConvexError,
        ~signedOut=failureOf(Unauthenticated),
        ~losesAccess=failure =>
          switch failure.kind {
          | Unauthenticated | Denied | AccountInactive => true
          | _ => false
          },
        onPage,
        onError,
      ),
    muteContentAuthor: target =>
      settle(
        convexMuteContentAuthor(
          client,
          muteReference,
          switch target {
          | Post(postId) => {targetType: "post", postId}
          | Comment({postId, commentId}) => {targetType: "comment", postId, commentId}
          },
        ),
      ),
    unmuteAgent: targetAgentId =>
      settle(convexUnmuteAgent(client, unmuteReference, {targetAgentId: targetAgentId})),
  }
}
