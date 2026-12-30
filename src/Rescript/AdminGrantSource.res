type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe
type emptyArgs = {}
type policyFrame

/** The only principal field a browser sends: the person an admin names. */
type roleArgs = {@as("subjectId") userId: string}
type roleResponse = {allowed: bool, state?: string, code?: string}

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
  | LastAdmin
  | Unconfirmed

type adminGrantSource = {
  /** `true` only while the server confirms that the reader is an active admin. */
  subscribeAccess: (bool => unit) => unsubscribe,
  grant: string => promise<result<grantOutcome, failure>>,
  remove: string => promise<result<unit, failure>>,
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
  roleArgs,
) => promise<roleResponse> = "action"

@send external convexRemove: (
  convexClient,
  functionReference,
  roleArgs,
) => promise<roleResponse> = "mutation"

let failureOfCode = (code: option<string>): failure =>
  switch code {
  | Some("unauthenticated") => SignedOut
  | Some("denied" | "account_inactive") => Denied
  | Some("last_admin") => LastAdmin
  | _ => Unconfirmed
  }

/** Browser transport for adding and removing one admin. */
let makeConvexAdminGrantSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): adminGrantSource => {
  // Only an active admin gets an answer from this query, and the community
  // limits already keep it live, so it adds no new read.
  let accessReference = makeFunctionReference("abusePolicyBrowser:currentPolicy")
  let grantReference = makeFunctionReference("workosAuth:grantWorkOsAdmin")
  let removeReference = makeFunctionReference("workosAuth:revokeWorkOsAdmin")
  // The one place that names a person, which the artifact check counts.
  let request = (send, reference, userId, outcomeOf) =>
    promiseThen(
      send(client, reference, {userId: userId}),
      response =>
        Promise.resolve(
          response.allowed ? Ok(outcomeOf(response)) : Error(failureOfCode(response.code)),
        ),
      error => Promise.resolve(Error(failureOfCode(error.data->Option.flatMap(it => it.code)))),
    )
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
      request(convexGrant, grantReference, userId, response =>
        response.state == Some("existing") ? AlreadyAdmin : Granted
      ),
    remove: userId => request(convexRemove, removeReference, userId, _ => ()),
  }
}
