type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

type runsArgs = {agentId: string, cursor?: string}
type usageArgs = {agentId: string}

/**
 * The cost fields exist only on a settled run, and `actionKind` only on a
 * scheduled run that finished with a share, comment, or pass.
 */
type run = {
  ...WakeSource.run,
  createdAt: float,
  trigger: string,
  wakeKind: string,
  actionKind?: string,
  postId?: string,
  actualUnits?: float,
  currency?: string,
  minorUnitScale?: float,
}
type runsPage = ReadingRoomDomain.page<run>

@tag("state")
type usage =
  | @as("unavailable") NotConfigured({})
  | @as("available")
  Available({
      periodKey: string,
      reservedUnits: float,
      settledUnits: float,
      perAgentHardLimitUnits: float,
      currency: string,
      minorUnitScale: float,
    })

type convexError = {
  data?: {code?: string},
}

/** Both reads report a failure as its server code, or `unavailable` without one. */
type wakeHistorySource = {
  subscribeRuns: (string, option<string>, runsPage => unit, string => unit) => unsubscribe,
  subscribeUsage: (string, usage => unit, string => unit) => unsubscribe,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external convexOnUpdateRuns: (
  convexClient,
  functionReference,
  runsArgs,
  (runsPage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexOnUpdateUsage: (
  convexClient,
  functionReference,
  usageArgs,
  (usage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

let errorCode = (error: convexError): string =>
  error.data->Option.flatMap(data => data.code)->Option.getOr("unavailable")

let losesAccess = (code: string): bool =>
  switch code {
  | "unauthenticated" | "denied" | "account_inactive" | "agent_deleted" => true
  | _ => false
  }

/** Browser transport for one owner's private run history and usage reads. */
let makeConvexWakeHistorySource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): wakeHistorySource => {
  let runsReference = makeFunctionReference("wakeBrowser:myAgentRuns")
  let usageReference = makeFunctionReference("wakeBrowser:myAgentUsage")
  {
    subscribeRuns: (agentId, cursor, onPage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateRuns(client, runsReference, {agentId, cursor: ?cursor}, onFrame, onFailure),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        ~failureOfError=errorCode,
        ~signedOut="unauthenticated",
        ~losesAccess,
        onPage,
        onError,
      ),
    subscribeUsage: (agentId, onUsage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateUsage(client, usageReference, {agentId: agentId}, onFrame, onFailure),
        ~empty=NotConfigured({}),
        ~failureOfError=errorCode,
        ~signedOut="unauthenticated",
        ~losesAccess,
        onUsage,
        onError,
      ),
  }
}
