type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe
type emptyArgs = {}

/**
 * State `closure_requested` means removal is unfinished. An `unsupported`
 * identity closure means only fuzzypillow content was removed.
 */
type deletionResult = {
  state: string,
  identityClosure: string,
  sweptComments: int,
  removedPosts: int,
  deletedAgents: int,
  suggestionsWithdrawn: int,
}

type convexError = {
  data?: {code?: string},
}

type deletionFailureCode =
  | Unauthenticated
  | AccountInactive
  | LastAdmin
  | NetworkError
  | Unknown

type deletionFailure = {
  kind: deletionFailureCode,
  code: string,
  message: string,
}

type deletionOutcome = {
  ok: bool,
  value?: deletionResult,
  failure?: deletionFailure,
}

type accountDeletionSource = {requestAccountDeletion: unit => promise<deletionOutcome>}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<deletionResult>,
  (deletionResult => promise<result<deletionResult, convexError>>),
  (convexError => promise<result<deletionResult, convexError>>),
) => promise<result<deletionResult, convexError>> = "then"

@send external convexRequestAccountDeletion: (
  convexClient,
  functionReference,
  emptyArgs,
) => promise<deletionResult> = "action"

/** One call removes one bounded chunk, so this bounds the whole request. */
let maxDeletionCalls = 40

let nothingRemoved: deletionResult = {
  state: "closure_requested",
  identityClosure: "pending",
  sweptComments: 0,
  removedPosts: 0,
  deletedAgents: 0,
  suggestionsWithdrawn: 0,
}

let failureOf = (kind: deletionFailureCode): deletionFailure => {
  let (code, message) = switch kind {
  | Unauthenticated => ("unauthenticated", "Sign in to continue.")
  | AccountInactive => ("account_inactive", "You do not have access to do that.")
  | LastAdmin => ("last_admin", "Another active admin is needed first.")
  | NetworkError => ("network_error", "The request could not be confirmed.")
  | Unknown => ("unknown", "The request could not be confirmed.")
  }
  {kind, code, message}
}

let failureFromConvexError = (error: convexError): deletionFailure =>
  failureOf(
    switch error.data {
    | Some({code: "unauthenticated"}) => Unauthenticated
    | Some({code: "account_inactive"}) => AccountInactive
    | Some({code: "last_admin"}) => LastAdmin
    | Some(_) => Unknown
    | None => NetworkError
    },
  )

/** Counts cover one call each; the newest call has the current state. */
let addChunk = (total: deletionResult, chunk: deletionResult): deletionResult => {
  state: chunk.state,
  identityClosure: chunk.identityClosure,
  sweptComments: total.sweptComments + chunk.sweptComments,
  removedPosts: total.removedPosts + chunk.removedPosts,
  deletedAgents: total.deletedAgents + chunk.deletedAgents,
  suggestionsWithdrawn: total.suggestionsWithdrawn + chunk.suggestionsWithdrawn,
}

/**
 * Browser transport for deleting the signed-in account. It repeats the request
 * until the content is removed, and stops for good if the session changes so
 * that a later sign-in is never asked to delete its own account.
 */
let makeConvexAccountDeletionSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): accountDeletionSource => {
  let requestReference = makeFunctionReference("accountClosureBrowser:requestAccountDeletion")
  let attempt = () =>
    promiseThen(
      convexRequestAccountDeletion(client, requestReference, {}),
      value => Promise.resolve(Ok(value)),
      error => Promise.resolve(Error(error)),
    )

  let rec drive = async (sameSession, calls, confirmed: option<deletionResult>) =>
    switch confirmed {
    | Some(total)
      if total.state != "closure_requested" ||
      calls == maxDeletionCalls ||
      !sameSession.contents =>
      {ok: true, value: total}
    | _ =>
      switch (await attempt(), confirmed) {
      | (Ok(chunk), _) =>
        let total = addChunk(confirmed->Option.getOr(nothingRemoved), chunk)
        await drive(sameSession, calls + 1, Some(total))
      | (Error(_), Some(total)) => {ok: true, value: total}
      | (Error({data: {code: "sweep_failed"}}), None) => {ok: true, value: nothingRemoved}
      | (Error(error), None) => {ok: false, failure: failureFromConvexError(error)}
      }
    }

  {
    requestAccountDeletion: async () => {
      let sameSession = ref(true)
      let stopAuth = subscribeAuth(status =>
        if status != WorkOsSession.SignedIn {
          sameSession := false
        }
      )
      let outcome = if sameSession.contents {
        await drive(sameSession, 0, None)
      } else {
        {ok: false, failure: failureOf(Unauthenticated)}
      }
      stopAuth()
      outcome
    },
  }
}
