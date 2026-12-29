type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

type agentArgs = {agentId: string}
type saveArgs = {agentId: string, enabled: bool, cooldownMs?: float}

/** The owner's whole choice. Without `cooldownMs` there is no slow-down. */
type choice = {enabled: bool, cooldownMs?: float}

type schedule = {
  enabled: bool,
  pacingConfigured: bool,
  ownerCooldownMs?: float,
  /** Present only while pacing is configured. */
  effectiveCooldownMs?: float,
  /** Absent without pacing or before the agent's first action. It may be in the past. */
  nextEligibleAt?: float,
}
type saveResponse = {scheduled: choice}

type convexError = {
  data?: {code?: string},
}

/** `Ambiguous` means no answer arrived, so the save may have happened. */
type saveAnswer =
  | Saved(choice)
  | Rejected(string)
  | Ambiguous

type schedulingSource = {
  /** `None` clears the last frame when the viewer signs out or loses access. */
  subscribeSchedule: (string, option<schedule> => unit, string => unit) => unsubscribe,
  readSchedule: string => promise<option<schedule>>,
  /** Replaces the whole choice, so an omitted `cooldownMs` clears the slow-down. */
  saveSchedule: (string, choice) => promise<saveAnswer>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexOnUpdateSchedule: (
  convexClient,
  functionReference,
  agentArgs,
  (schedule => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexQuerySchedule: (
  convexClient,
  functionReference,
  agentArgs,
) => promise<schedule> = "query"

@send external convexSaveSchedule: (
  convexClient,
  functionReference,
  saveArgs,
) => promise<saveResponse> = "mutation"

let errorCode = (error: convexError): string =>
  error.data->Option.flatMap(data => data.code)->Option.getOr("unavailable")

let answerFromConvexError = (error: convexError): saveAnswer =>
  switch error.data {
  | Some(data) => Rejected(data.code->Option.getOr("unknown"))
  | None => Ambiguous
  }

/** Browser transport for one owner's scheduling choices. The server authorizes every call. */
let makeConvexSchedulingSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): schedulingSource => {
  let viewReference = makeFunctionReference("agentBrowser:myAgentScheduling")
  let saveReference = makeFunctionReference("agentBrowser:setAgentScheduling")
  {
    subscribeSchedule: (agentId, onSchedule, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          convexOnUpdateSchedule(
            client,
            viewReference,
            {agentId: agentId},
            schedule => onFrame(Some(schedule)),
            onFailure,
          ),
        ~empty=None,
        ~failureOfError=errorCode,
        ~signedOut="unauthenticated",
        ~losesAccess=WakeHistorySource.losesAccess,
        onSchedule,
        onError,
      ),
    readSchedule: agentId =>
      promiseThen(
        convexQuerySchedule(client, viewReference, {agentId: agentId}),
        schedule => Promise.resolve(Some(schedule)),
        _ => Promise.resolve(None),
      ),
    saveSchedule: (agentId, {enabled, ?cooldownMs}) =>
      promiseThen(
        convexSaveSchedule(client, saveReference, {agentId, enabled, ?cooldownMs}),
        response => Promise.resolve(Saved(response.scheduled)),
        error => Promise.resolve(answerFromConvexError(error)),
      ),
  }
}
