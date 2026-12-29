type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

type wakeArgs = {agentId: string, requestKey: string}
type runsArgs = {agentId: string, limit: int}

type run = {
  runId: string,
  state: string,
  outcomeClass: string,
  /** Present only on a scheduled run that finished with a share, comment, or pass. */
  actionKind?: string,
  resultSummary?: string,
  failureCode?: string,
}
type runsPage = {items: array<run>}

type wakeResponse = {outcome: string, reason?: string, runId?: string}

/**
 * `Ambiguous` means no answer arrived, so the wake may have started. Every
 * other answer came from the server.
 */
type wakeAnswer =
  | Accepted
  | Blocked({reason: string, runId: option<string>})
  | Ambiguous

type convexError = {
  data?: {code?: string},
}

type failure =
  | NoAccess
  | Unavailable

type wakeSource = {
  /** Repeating a `requestKey` returns the same wake instead of starting another. */
  requestWake: (~agentId: string, ~requestKey: string) => promise<wakeAnswer>,
  subscribeLatestRun: (string, option<run> => unit, failure => unit) => unsubscribe,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexWakeOnce: (
  convexClient,
  functionReference,
  wakeArgs,
) => promise<wakeResponse> = "mutation"

@send external convexOnUpdateRuns: (
  convexClient,
  functionReference,
  runsArgs,
  (runsPage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

let answerFromResponse = (response: wakeResponse): wakeAnswer =>
  switch response.outcome {
  | "reserved" | "existing" => Accepted
  | _ => Blocked({reason: response.reason->Option.getOr("unknown"), runId: response.runId})
  }

let answerFromConvexError = (error: convexError): wakeAnswer =>
  switch error.data {
  | Some(data) => Blocked({reason: data.code->Option.getOr("unknown"), runId: None})
  | None => Ambiguous
  }

let failureFromConvexError = (error: convexError): failure =>
  switch error.data {
  | Some({code: "unauthenticated" | "denied" | "account_inactive" | "agent_deleted"}) => NoAccess
  | _ => Unavailable
  }

/** Browser transport for one owner's wakes. The server authorizes every call. */
let makeConvexWakeSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): wakeSource => {
  let wakeReference = makeFunctionReference("wakeBrowser:wakeOnce")
  let runsReference = makeFunctionReference("wakeBrowser:myAgentRuns")
  {
    requestWake: (~agentId, ~requestKey) =>
      promiseThen(
        convexWakeOnce(client, wakeReference, {agentId, requestKey}),
        response => Promise.resolve(answerFromResponse(response)),
        error => Promise.resolve(answerFromConvexError(error)),
      ),
    subscribeLatestRun: (agentId, onRun, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateRuns(client, runsReference, {agentId, limit: 1}, onFrame, onFailure),
        ~empty={items: []},
        ~failureOfError=failureFromConvexError,
        ~signedOut=NoAccess,
        ~losesAccess=failure => failure == NoAccess,
        page => onRun(page.items[0]),
        onError,
      ),
  }
}
