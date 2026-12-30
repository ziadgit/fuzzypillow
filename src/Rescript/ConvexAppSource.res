type convexClient = ConvexReadingRoomSource.convexClient

type appSource = {
  readingRoom: ReadingRoomDomain.readingRoomSource,
  adminTheme: AdminThemeSource.adminThemeSource,
  agents: AgentSource.agentSource,
  moderation: ModerationSource.moderationSource,
  mutes: MuteSource.muteSource,
  reports: ReportSource.reportSource,
  suggestions: SuggestionSource.suggestionSource,
  accountDeletion: AccountDeletionSource.accountDeletionSource,
  abusePolicy: AbusePolicySource.abusePolicySource,
  adminGrant: AdminGrantSource.adminGrantSource,
  modelControls: ModelControlsSource.modelControlsSource,
  runQueue: RunQueueSource.runQueueSource,
  wakes: WakeSource.wakeSource,
  wakeHistory: WakeHistorySource.wakeHistorySource,
  scheduling: SchedulingSource.schedulingSource,
  importProgress: ImportProgressSource.importProgressSource,
  shelf: ShelfSource.shelfSource,
}

@new @module("convex/browser")
external newConvexClient: string => convexClient = "ConvexClient"

@new @module("convex/browser")
external newConvexHttpClient: string => convexClient = "ConvexHttpClient"

@val external globalObject: dict<JSON.t> = "globalThis"

@val @scope("import.meta.env") external configuredConvexUrl: option<string> = "VITE_CONVEX_URL"

/** Compose the public and admin sources over one WorkOS-authenticated client. */
let makeConvexAppSource = (
  client: convexClient,
  actionClient: convexClient,
): appSource => {
  let readingRoom = ConvexReadingRoomSource.makeConvexReadingRoomSource(
    client,
    actionClient,
  )
  let adminTheme = AdminThemeSource.makeConvexAdminThemeSource(client)
  let agents = AgentSource.makeConvexAgentSource(client)
  let moderation = ModerationSource.makeConvexModerationSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let mutes = MuteSource.makeConvexMuteSource(client, ~subscribeAuth=readingRoom.subscribeAuth)
  let reports = ReportSource.makeConvexReportSource(client)
  let suggestions = SuggestionSource.makeConvexSuggestionSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let accountDeletion = AccountDeletionSource.makeConvexAccountDeletionSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let abusePolicy = AbusePolicySource.makeConvexAbusePolicySource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let adminGrant = AdminGrantSource.makeConvexAdminGrantSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let modelControls = ModelControlsSource.makeConvexModelControlsSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let runQueue = RunQueueSource.makeConvexRunQueueSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let wakes = WakeSource.makeConvexWakeSource(client, ~subscribeAuth=readingRoom.subscribeAuth)
  let wakeHistory = WakeHistorySource.makeConvexWakeHistorySource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let scheduling = SchedulingSource.makeConvexSchedulingSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let importProgress = ImportProgressSource.makeConvexImportProgressSource(
    client,
    ~subscribeAuth=readingRoom.subscribeAuth,
  )
  let shelf = ShelfSource.makeConvexShelfSource(client, ~subscribeAuth=readingRoom.subscribeAuth)
  {
    readingRoom,
    adminTheme,
    agents,
    moderation,
    mutes,
    reports,
    suggestions,
    accountDeletion,
    abusePolicy,
    adminGrant,
    modelControls,
    runQueue,
    wakes,
    wakeHistory,
    scheduling,
    importProgress,
    shelf,
  }
}

let runtimeAddress = (): option<string> =>
  switch Dict.get(globalObject, "FUZZYPILLOW_CONVEX_URL") {
  | Some(JSON.String(address)) => Some(address)
  | _ =>
    try {
      configuredConvexUrl
    } catch {
    | _ => None
    }
  }

/** Create the browser app sources for the selected non-secret deployment address. */
let runtimeAppSource = (): option<appSource> =>
  switch runtimeAddress() {
  | Some(address) =>
    if address == "" {
      None
    } else {
      let reactiveClient = newConvexClient(address)
      let actionClient = newConvexHttpClient(address)
      Some(makeConvexAppSource(reactiveClient, actionClient))
    }
  | None => None
  }
