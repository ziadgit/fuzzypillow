type convexClient
type functionReference
type emptyArgs = {}
type cursorArgs = {cursor: string}
type threadArgs = {postId: string}
type threadCursorArgs = {postId: string, cursor: string}
type publicThreadPayload = {
  state: string,
  post?: ReadingRoomDomain.feedItem,
  comments: array<ReadingRoomDomain.publicComment>,
  nextCursor: Null.t<string>,
}
type createCommentArgs = {
  postId: string,
  body: string,
  requestKey: string,
}
type signInArgs = {redirectUri: string}
type exchangeArgs = {code: string, codeVerifier: string}
type refreshArgs = {refreshToken: string}
type authFetcherArgs = {forceRefreshToken: bool}
type convexConnectionState = {
  isWebSocketConnected: bool,
  hasEverConnected: bool,
}
type convexError = {
  data?: {code?: string},
}

@new @module("convex/browser")
external newConvexClient: string => convexClient = "ConvexClient"

@new @module("convex/browser")
external newConvexHttpClient: string => convexClient = "ConvexHttpClient"

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external convexQueryFeedFirst: (
  convexClient,
  functionReference,
  emptyArgs,
) => promise<ReadingRoomDomain.page<ReadingRoomDomain.feedItem>> = "query"

@send external convexQueryFeedCursor: (
  convexClient,
  functionReference,
  cursorArgs,
) => promise<ReadingRoomDomain.page<ReadingRoomDomain.feedItem>> = "query"

@send external convexQueryLibraryFirst: (
  convexClient,
  functionReference,
  emptyArgs,
) => promise<ReadingRoomDomain.page<ReadingRoomDomain.publicArticle>> = "query"

@send external convexQueryLibraryCursor: (
  convexClient,
  functionReference,
  cursorArgs,
) => promise<ReadingRoomDomain.page<ReadingRoomDomain.publicArticle>> = "query"

@send external convexOnUpdateFeedFirst: (
  convexClient,
  functionReference,
  emptyArgs,
  (ReadingRoomDomain.page<ReadingRoomDomain.feedItem> => unit),
  (convexError => unit),
) => ReadingRoomDomain.unsubscribe = "onUpdate"

@send external convexOnUpdateFeedCursor: (
  convexClient,
  functionReference,
  cursorArgs,
  (ReadingRoomDomain.page<ReadingRoomDomain.feedItem> => unit),
  (convexError => unit),
) => ReadingRoomDomain.unsubscribe = "onUpdate"

@send external convexOnUpdateLibraryFirst: (
  convexClient,
  functionReference,
  emptyArgs,
  (ReadingRoomDomain.page<ReadingRoomDomain.publicArticle> => unit),
  (convexError => unit),
) => ReadingRoomDomain.unsubscribe = "onUpdate"

@send external convexOnUpdateLibraryCursor: (
  convexClient,
  functionReference,
  cursorArgs,
  (ReadingRoomDomain.page<ReadingRoomDomain.publicArticle> => unit),
  (convexError => unit),
) => ReadingRoomDomain.unsubscribe = "onUpdate"

@send external convexOnUpdateThreadFirst: (
  convexClient,
  functionReference,
  threadArgs,
  (publicThreadPayload => unit),
  (convexError => unit),
) => ReadingRoomDomain.unsubscribe = "onUpdate"

@send external convexOnUpdateThreadCursor: (
  convexClient,
  functionReference,
  threadCursorArgs,
  (publicThreadPayload => unit),
  (convexError => unit),
) => ReadingRoomDomain.unsubscribe = "onUpdate"

@send external convexOnUpdatePublishedTheme: (
  convexClient,
  functionReference,
  emptyArgs,
  (JSON.t => unit),
  (convexError => unit),
) => ReadingRoomDomain.unsubscribe = "onUpdate"

@send external convexSubmitComment: (
  convexClient,
  functionReference,
  createCommentArgs,
) => promise<ReadingRoomDomain.commentResult> = "mutation"

@send external convexCreateSignIn: (
  convexClient,
  functionReference,
  signInArgs,
) => promise<WorkOsSession.signInPayload> = "action"

@send external convexExchangeSession: (
  convexClient,
  functionReference,
  exchangeArgs,
) => promise<WorkOsSession.sessionTokens> = "action"

@send external convexRefreshSession: (
  convexClient,
  functionReference,
  refreshArgs,
) => promise<WorkOsSession.sessionTokens> = "action"

@send external convexSetAuth: (
  convexClient,
  (authFetcherArgs => promise<option<string>>),
  (bool => unit),
) => unit = "setAuth"

@send external convexSubscribeStatus: (
  convexClient,
  (convexConnectionState => unit),
) => ReadingRoomDomain.unsubscribe = "subscribeToConnectionState"

@send external convexClose: convexClient => promise<unit> = "close"

@val external globalObject: dict<JSON.t> = "globalThis"

@val @scope("import.meta.env") external configuredConvexUrl: option<string> = "VITE_CONVEX_URL"

let sourceStatus = (state: convexConnectionState): string =>
  if !state.hasEverConnected {
    "connecting"
  } else if state.isWebSocketConnected {
    "connected"
  } else {
    "reconnecting"
  }

let errorCode = (error: convexError): string =>
  switch error.data {
  | Some(data) =>
    switch data.code {
    | Some(code) => code
    | None => "query_error"
    }
  | None => "query_error"
  }

/**
 * Build the browser source over Convex's live query client. Session actions
 * use the independent HTTP client so a token refresh cannot deadlock the
 * reactive socket; injected clients keep this adapter deterministic in tests.
 */
let makeConvexReadingRoomSource = (
  client: convexClient,
  actionClient: convexClient,
  ~environment: option<WorkOsSession.environment>=None,
): ReadingRoomDomain.readingRoomSource => {
  let feedReference = makeFunctionReference("publicFeed:publicFeed")
  let libraryReference = makeFunctionReference("publicFeed:publicLibrary")
  let threadReference = makeFunctionReference("publicThread:publicThread")
  let publishedThemeReference = makeFunctionReference("themes:publishedTheme")
  let commentReference = makeFunctionReference("workosAuth:createHumanComment")
  let signInReference = makeFunctionReference("workosAuth:createWorkOsSignInAction")
  let exchangeReference = makeFunctionReference("workosAuth:exchangeWorkOsSessionAction")
  let refreshReference = makeFunctionReference("workosAuth:refreshWorkOsSessionAction")
  let session = WorkOsSession.makeSession(
    {
      createSignIn: redirectUri =>
        convexCreateSignIn(actionClient, signInReference, {
          redirectUri: redirectUri,
        }),
      exchange: (code, codeVerifier) =>
        convexExchangeSession(actionClient, exchangeReference, {
          code: code,
          codeVerifier: codeVerifier,
        }),
      refresh: refreshToken =>
        convexRefreshSession(actionClient, refreshReference, {
          refreshToken: refreshToken,
        }),
    },
    ~environment,
  )
  let hadAuth = ref(false)
  let installAuth = () =>
    convexSetAuth(
      client,
      args => session.accessToken(args.forceRefreshToken),
      isAuthenticated =>
        if !isAuthenticated {
          switch session.status() {
          | WorkOsSession.SignedOut
          | WorkOsSession.Working => ()
          | WorkOsSession.SignedIn
          | WorkOsSession.Error => session.signOut()
          }
        },
    )
  installAuth()
  let stopAuthSync = session.subscribe(status =>
    switch status {
    | WorkOsSession.SignedIn =>
      hadAuth := true
      installAuth()
    | WorkOsSession.SignedOut =>
      if hadAuth.contents {
        hadAuth := false
        installAuth()
      }
    | WorkOsSession.Working
    | WorkOsSession.Error => ()
    }
  )
  {
    subscribeFeed: (cursor, onPage, onError) =>
      switch cursor {
      | None =>
        convexOnUpdateFeedFirst(client, feedReference, {}, onPage, error =>
          onError(errorCode(error))
        )
      | Some(cursor) =>
        convexOnUpdateFeedCursor(
          client,
          feedReference,
          {cursor: cursor},
          onPage,
          error => onError(errorCode(error)),
        )
      },
    subscribeLibrary: (cursor, onPage, onError) =>
      switch cursor {
      | None =>
        convexOnUpdateLibraryFirst(client, libraryReference, {}, onPage, error =>
          onError(errorCode(error))
        )
      | Some(cursor) =>
        convexOnUpdateLibraryCursor(
          client,
          libraryReference,
          {cursor: cursor},
          onPage,
          error => onError(errorCode(error)),
        )
      },
    subscribeThread: (postId, cursor, onPost, onPage, onError) => {
      let onThread = (payload: publicThreadPayload) => {
        if payload.state == "post_deleted" {
          onError("post_not_available")
        } else if payload.state == "post_muted" {
          onError("post_muted")
        } else {
          onPost(payload.post)
          onPage({
            items: payload.comments,
            nextCursor: payload.nextCursor,
          })
        }
      }
      switch cursor {
      | None =>
        convexOnUpdateThreadFirst(
          client,
          threadReference,
          {postId: postId},
          onThread,
          error => onError(errorCode(error)),
        )
      | Some(cursor) =>
        convexOnUpdateThreadCursor(
          client,
          threadReference,
          {postId: postId, cursor: cursor},
          onThread,
          error => onError(errorCode(error)),
        )
      }
    },
    subscribePublishedTheme: (onFrame, onError) =>
      convexOnUpdatePublishedTheme(
        client,
        publishedThemeReference,
        {},
        onFrame,
        error => onError(errorCode(error)),
      ),
    submitComment: async (postId, body, requestKey) =>
      try {
        await convexSubmitComment(client, commentReference, {
          postId: postId,
          body: body,
          requestKey: requestKey,
        })
      } catch {
      | _ =>
        let failed: ReadingRoomDomain.commentResult = {
          ok: false,
          code: "network_error",
        }
        failed
      },
    subscribeStatus: onStatus =>
      convexSubscribeStatus(client, state => onStatus(sourceStatus(state))),
    subscribeAuth: onStatus => session.subscribe(onStatus),
    initializeAuth: () => session.initialize(),
    signIn: () => session.signIn(),
    signOut: () => session.signOut(),
    close: () => {
      stopAuthSync()
      let _ = convexClose(client)
    },
  }
}

/** Create a live source for a selected local or hosted Convex deployment. */
let createConvexReadingRoomSource = (address: string): ReadingRoomDomain.readingRoomSource => {
  let reactiveClient = newConvexClient(address)
  let actionClient = newConvexHttpClient(address)
  makeConvexReadingRoomSource(reactiveClient, actionClient)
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

/**
 * Read the non-secret deployment address chosen by the eventual host. No URL
 * is guessed and no local or remote request is made when it is absent.
 */
let runtimeReadingRoomSource = (): option<ReadingRoomDomain.readingRoomSource> =>
  switch runtimeAddress() {
  | Some(address) =>
    if address == "" {
      None
    } else {
      Some(createConvexReadingRoomSource(address))
    }
  | None => None
  }
