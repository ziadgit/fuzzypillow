type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type unsubscribe = ReadingRoomDomain.unsubscribe

type pacing = {cooldownFloorMs: float, maxThreadTurns: float}

/** The whole configuration. A save replaces it, so an omitted field is cleared. */
type settings = {
  providerLabel: string,
  inputPricePerMillionMinorUnits: float,
  outputPricePerMillionMinorUnits: float,
  currency: string,
  minorUnitScale: float,
  maxInputTokensPerCall: float,
  maxOutputTokensPerCall: float,
  globalHardLimitUnitsPerPeriod: float,
  perAgentHardLimitUnitsPerPeriod: float,
  budgetPeriodPolicy: string,
  modelCallTimeoutMs: float,
  perAgentDailyActionLimit?: float,
  pacing?: pacing,
}
type configuration = {...settings, priceVersion: string, updatedAt: float}

type usage = {
  periodKey: string,
  currency: string,
  minorUnitScale: float,
  hardLimitUnits: float,
  reservedUnits: float,
  settledUnits: float,
  committedUnits: float,
  overspendUnits?: float,
  breached: bool,
}
type breachedAccount = {
  ...usage,
  scope: string,
  agentId?: string,
  agentDisplayName?: string,
}

type view = {
  globalPaused: bool,
  configuration: Null.t<configuration>,
  globalUsage: Null.t<usage>,
  breachedAccounts: array<breachedAccount>,
  hasMoreBreachedAccounts: bool,
}

@tag("state")
type agentUsage =
  | @as("agent_missing") AgentMissing({})
  | @as("configuration_missing") ConfigurationMissing({})
  | @as("available") Available({
      agentId: string,
      usage: usage,
      /** Absent when the agent has no cap of its own. */
      configuredDailyActionLimit?: float,
    })

/** Without `agentId` this is the account all agents share. */
type limitChange = {
  scope: string,
  agentId?: string,
  hardLimitUnits: float,
  reason: string,
}
type limitResult = {
  periodKey: string,
  previousHardLimitUnits: float,
  hardLimitUnits: float,
}
type capChange = {agentId: string, dailyActionLimit: float}
type capResult = {dailyActionLimit: float}
type pauseResult = {globalPaused: bool}
type configureResult = {priceVersion: string}

type emptyArgs = {}
type agentArgs = {agentId: string}
type pauseArgs = {paused: bool}

type issue = {field: string, message: string}
type details = {issues?: array<issue>}
type errorData = {code?: string, details?: details}
type convexError = {data?: errorData}
type rejection = {code: string, issues: array<issue>}

/** `Ambiguous` means no answer arrived, so the change may have happened. */
type answer<'value> =
  | Saved('value)
  | Rejected(rejection)
  | Ambiguous

/** Subscriptions send `None` when the viewer signs out or loses access. */
type modelControlsSource = {
  subscribeView: (option<view> => unit, string => unit) => unsubscribe,
  readView: unit => promise<option<view>>,
  subscribeAgentUsage: (string, option<agentUsage> => unit, string => unit) => unsubscribe,
  readAgentUsage: string => promise<option<agentUsage>>,
  setPaused: bool => promise<answer<pauseResult>>,
  configure: settings => promise<answer<configureResult>>,
  setLimit: limitChange => promise<answer<limitResult>>,
  setDailyCap: capChange => promise<answer<capResult>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexOnUpdate: (
  convexClient,
  functionReference,
  'args,
  ('value => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexQuery: (convexClient, functionReference, 'args) => promise<'value> = "query"

@send external convexMutation: (
  convexClient,
  functionReference,
  'args,
) => promise<'value> = "mutation"

let errorCode = (error: convexError): string =>
  error.data->Option.flatMap(data => data.code)->Option.getOr("unavailable")

let answerOf = (request: promise<'value>): promise<answer<'value>> =>
  promiseThen(
    request,
    value => Promise.resolve(Saved(value)),
    error =>
      Promise.resolve(
        switch error.data {
        | Some(data) =>
          Rejected({
            code: data.code->Option.getOr("unknown"),
            issues: data.details->Option.flatMap(details => details.issues)->Option.getOr([]),
          })
        | None => Ambiguous
        },
      ),
  )

let valueOf = (request: promise<'value>): promise<option<'value>> =>
  promiseThen(request, value => Promise.resolve(Some(value)), _ => Promise.resolve(None))

/** Browser transport for the admin model controls. The server authorizes every call. */
let makeConvexModelControlsSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): modelControlsSource => {
  let viewReference = makeFunctionReference("wakeAdminBrowser:currentModelConfiguration")
  let agentReference = makeFunctionReference("wakeAdminBrowser:adminAgentUsage")
  let pauseReference = makeFunctionReference("wakeAdminBrowser:setGlobalModelPause")
  let configureReference = makeFunctionReference("wakeAdminBrowser:configureModel")
  let limitReference = makeFunctionReference("wakeAdminBrowser:setUsageAccountLimit")
  let capReference = makeFunctionReference("wakeAdminBrowser:setAgentDailyCap")
  let subscribe = (reference, args, onFrame, onError) =>
    PrivateSubscription.make(
      ~subscribeAuth,
      ~openQuery=(onValue, onFailure) =>
        convexOnUpdate(client, reference, args, value => onValue(Some(value)), onFailure),
      ~empty=None,
      ~failureOfError=errorCode,
      ~signedOut="unauthenticated",
      ~losesAccess=WakeHistorySource.losesAccess,
      onFrame,
      onError,
    )
  {
    subscribeView: (onView, onError) => subscribe(viewReference, ({}: emptyArgs), onView, onError),
    readView: () => valueOf(convexQuery(client, viewReference, ({}: emptyArgs))),
    subscribeAgentUsage: (agentId, onUsage, onError) =>
      subscribe(agentReference, ({agentId: agentId}: agentArgs), onUsage, onError),
    readAgentUsage: agentId =>
      valueOf(convexQuery(client, agentReference, ({agentId: agentId}: agentArgs))),
    setPaused: paused => answerOf(convexMutation(client, pauseReference, {paused: paused})),
    configure: settings => answerOf(convexMutation(client, configureReference, settings)),
    setLimit: change => answerOf(convexMutation(client, limitReference, change)),
    setDailyCap: change => answerOf(convexMutation(client, capReference, change)),
  }
}
