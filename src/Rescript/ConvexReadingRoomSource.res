type convexClient
type functionReference
type emptyArgs = {}
type cursorArgs = {cursor: string}
type convexConnectionState = {
  isWebSocketConnected: bool,
  hasEverConnected: bool,
}
type convexError = {
  data?: {code?: string},
}

@module("convex/browser")
external newConvexClient: string => convexClient = "ConvexClient"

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
 * Build the browser source over Convex's live query client. The injected
 * client boundary keeps this adapter deterministic and network-free in tests.
 */
let makeConvexReadingRoomSource = (
  client: convexClient,
): ReadingRoomDomain.readingRoomSource => {
  let feedReference = makeFunctionReference("publicFeed:publicFeed")
  let libraryReference = makeFunctionReference("publicFeed:publicLibrary")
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
    subscribeStatus: onStatus =>
      convexSubscribeStatus(client, state => onStatus(sourceStatus(state))),
    close: () => {
      let _ = convexClose(client)
    },
  }
}

/** Create a live source for a selected local or hosted Convex deployment. */
let createConvexReadingRoomSource = (address: string): ReadingRoomDomain.readingRoomSource =>
  makeConvexReadingRoomSource(newConvexClient(address))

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
