type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

type limits = {
  maxAgentsPerOwner: float,
  maxCommentsPerWindow: float,
  commentWindowMs: float,
  maxReportsPerWindow: float,
  reportWindowMs: float,
  maxSuggestionsPerWindow: float,
  suggestionWindowMs: float,
}
type savedLimits = {...limits, updatedAt: float}

/** `null` means unconfigured, so every limited action is closed. */
type policyFrame = {policy: Null.t<savedLimits>}
type configureResult = {state: string}
type emptyArgs = {}

type convexError = {
  data?: {code?: string},
}

type failure =
  | SignedOut
  | Denied
  | Invalid
  | NetworkError
  | Unknown

type abusePolicySource = {
  subscribePolicy: (policyFrame => unit, failure => unit) => unsubscribe,
  configure: limits => promise<result<configureResult, failure>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexOnUpdatePolicy: (
  convexClient,
  functionReference,
  emptyArgs,
  (policyFrame => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexConfigurePolicy: (
  convexClient,
  functionReference,
  limits,
) => promise<configureResult> = "mutation"

let failureFromConvexError = (error: convexError): failure =>
  switch error.data {
  | Some({code: "denied"}) => Denied
  | Some({code: "invalid_abuse_policy"}) => Invalid
  | Some(_) => Unknown
  | None => NetworkError
  }

/** Browser transport for the admin-only community limits. */
let makeConvexAbusePolicySource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): abusePolicySource => {
  let currentReference = makeFunctionReference("abusePolicyBrowser:currentPolicy")
  let configureReference = makeFunctionReference("abusePolicyBrowser:configurePolicy")
  {
    subscribePolicy: (onFrame, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onValue, onFailure) =>
          convexOnUpdatePolicy(client, currentReference, {}, onValue, onFailure),
        ~empty={policy: Null.null},
        ~failureOfError=failureFromConvexError,
        ~signedOut=SignedOut,
        ~losesAccess=failure => failure == SignedOut || failure == Denied,
        onFrame,
        onError,
      ),
    configure: limits =>
      promiseThen(
        convexConfigurePolicy(client, configureReference, limits),
        value => Promise.resolve(Ok(value)),
        error => Promise.resolve(Error(failureFromConvexError(error))),
      ),
  }
}
