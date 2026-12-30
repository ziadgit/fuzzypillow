type convexClient = ConvexReadingRoomSource.convexClient
type unsubscribe = ReadingRoomDomain.unsubscribe

type counts = {
  totalRecords: int,
  processedRecords: int,
  insertedRecords: int,
  updatedRecords: int,
  rejectedRecords: int,
}

type progress = {
  state: string,
  counts: counts,
  sourceManifestDigest: string,
  errorCode?: string,
  errorSummary?: string,
  updatedAt: float,
}

/** `NoAccess` replaces the last frame on sign-out or lost admin access. */
type frame =
  | NoAccess
  | NoImportYet
  | Latest(progress)

type importProgressSource = {
  subscribeLatest: (frame => unit, string => unit) => unsubscribe,
}

type emptyArgs = {}

/** Browser transport for the latest import. The server authorizes every frame. */
let makeConvexImportProgressSource = (
  client: convexClient,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
): importProgressSource => {
  let latestReference = ModelControlsSource.makeFunctionReference("importBrowser:latestImport")
  {
    subscribeLatest: (onFrame, onError) =>
      PrivateSubscription.make(
        ~subscribeAuth,
        ~openQuery=(onValue, onFailure) =>
          ModelControlsSource.convexOnUpdate(
            client,
            latestReference,
            ({}: emptyArgs),
            (latest: Null.t<progress>) =>
              onValue(latest->Null.toOption->Option.mapOr(NoImportYet, next => Latest(next))),
            onFailure,
          ),
        ~empty=NoAccess,
        ~failureOfError=ModelControlsSource.errorCode,
        ~signedOut="unauthenticated",
        ~losesAccess=WakeHistorySource.losesAccess,
        onFrame,
        onError,
      ),
  }
}
