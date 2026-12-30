type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe
type emptyArgs = {}
type policyFrame

/** The only principal field a browser sends: the person an admin names. */
type grantArgs = {@as("subjectId") userId: string}
type grantResponse = {allowed: bool, state?: string, code?: string}

type convexError = {
  data?: {code?: string},
}

type grantOutcome =
  | Granted
  | AlreadyAdmin

/** `Denied` never says why, because the server does not. */
type failure =
  | SignedOut
  | Denied
  | Unconfirmed

type adminGrantSource = {
  /** `true` only while the server confirms that the reader is an active admin. */
  subscribeAccess: (bool => unit) => unsubscribe,
  grant: string => promise<result<grantOutcome, failure>>,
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

@send external convexGrant: (
  convexClient,
  functionReference,
  grantArgs,
) => promise<grantResponse> = "action"

let failureOfCode = (code: option<string>): failure =>
  switch code {
  | Some("unauthenticated") => SignedOut
  | Some("denied" | "account_inactive") => Denied
  | _ => Unconfirmed
  }

/** Browser transport for making one existing user an admin. */
let makeConvexAdminGrantSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): adminGrantSource => {
  // Only an active admin gets an answer from this query, and the community
  // limits already keep it live, so it adds no new read.
  let accessReference = makeFunctionReference("abusePolicyBrowser:currentPolicy")
  let grantReference = makeFunctionReference("workosAuth:grantWorkOsAdmin")
  {
    subscribeAccess: onAccess =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onValue, onFailure) =>
          convexOnUpdatePolicy(client, accessReference, {}, _ => onValue(true), onFailure),
        ~empty=false,
        ~failureOfError=(error: convexError) => failureOfCode(error.data->Option.flatMap(it => it.code)),
        ~signedOut=SignedOut,
        ~losesAccess=failure => failure != Unconfirmed,
        onAccess,
        _ => (),
      ),
    grant: userId =>
      promiseThen(
        convexGrant(client, grantReference, {userId: userId}),
        response =>
          Promise.resolve(
            switch response {
            | {allowed: true, state: "existing"} => Ok(AlreadyAdmin)
            | {allowed: true} => Ok(Granted)
            | {code: ?code} => Error(failureOfCode(code))
            },
          ),
        error => Promise.resolve(Error(failureOfCode(error.data->Option.flatMap(it => it.code)))),
      ),
  }
}
