type convexClient = ConvexReadingRoomSource.convexClient
type unsubscribe = ReadingRoomDomain.unsubscribe

type resolutionAction = {action: string, adminSubjectId: string, at: float}

type reservation = {
  reservationId: string,
  state: string,
  reservedUnits: float,
  actualUnits?: float,
  overspendUnits?: float,
  /** Usage that arrived too late to settle by itself. Evidence only. */
  reportedActualUnits?: float,
  currency: string,
  minorUnitScale: float,
  resolutionNote?: string,
  resolutionActions: array<resolutionAction>,
}

type run = {
  runId: string,
  agentId: string,
  agentDisplayName?: string,
  trigger: string,
  state: string,
  createdAt: float,
  updatedAt: float,
  finishedAt?: float,
  callingStartedAt?: float,
  /** Absent when the server would never accept a recovery of this run. */
  recoverableAt?: float,
  resultSummary?: string,
  failureCode?: string,
  resolutionNote?: string,
  reservation: Null.t<reservation>,
  reservationConflict: bool,
}
type runsPage = ReadingRoomDomain.page<run>

/** Without `trigger` the queue lists every kind of wake. */
type filter = {state: string, trigger?: string}

type queueArgs = {state: string, trigger?: string, cursor?: string}
type runArgs = {runId: string}
type recoverArgs = {runId: string, resolutionNote: string}
type reconcileArgs = {
  reservationId: string,
  decision: string,
  actualUnits?: float,
  resolutionNote: string,
}

type recovered = {state: string}
type reconciled = {
  state: string,
  overspendUnits?: float,
  breachedAccountIds?: array<string>,
}

type runQueueSource = {
  subscribeRuns: (filter, option<string>, runsPage => unit, string => unit) => unsubscribe,
  /** `None` when the read fails; `Null` when the run does not exist. */
  readRun: string => promise<option<Null.t<run>>>,
  recover: recoverArgs => promise<ModelControlsSource.answer<recovered>>,
  reconcile: reconcileArgs => promise<ModelControlsSource.answer<reconciled>>,
}

/** Browser transport for the admin run queue. The server authorizes every call. */
let makeConvexRunQueueSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): runQueueSource => {
  let reference = name => ModelControlsSource.makeFunctionReference(`wakeAdminBrowser:${name}`)
  let queueReference = reference("adminRunQueue")
  let runReference = reference("adminQueuedRun")
  let recoverReference = reference("markCallUsageUnknown")
  let reconcileReference = reference("reconcileUnknownUsage")
  {
    subscribeRuns: ({state, ?trigger}, cursor, onPage, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onFrame, onFailure) =>
          ModelControlsSource.convexOnUpdate(
            client,
            queueReference,
            ({state, ?trigger, ?cursor}: queueArgs),
            onFrame,
            onFailure,
          ),
        ~empty={ReadingRoomDomain.items: [], nextCursor: Null.null},
        ~failureOfError=ModelControlsSource.errorCode,
        ~signedOut="unauthenticated",
        ~losesAccess=WakeHistorySource.losesAccess,
        onPage,
        onError,
      ),
    readRun: runId =>
      ModelControlsSource.valueOf(
        ModelControlsSource.convexQuery(client, runReference, ({runId: runId}: runArgs)),
      ),
    recover: args =>
      ModelControlsSource.answerOf(
        ModelControlsSource.convexMutation(client, recoverReference, args),
      ),
    reconcile: args =>
      ModelControlsSource.answerOf(
        ModelControlsSource.convexMutation(client, reconcileReference, args),
      ),
  }
}
