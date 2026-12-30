@val external document: BrowserDom.document = "document"
@send external querySelector: (BrowserDom.document, string) => Nullable.t<BrowserDom.element> = "querySelector"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (unknown => unit),
) => unit = "addEventListener"
@get external activeElement: BrowserDom.document => option<BrowserDom.element> = "activeElement"
@get external elementId: BrowserDom.element => option<string> = "id"
@send external getElementById: (
  BrowserDom.document,
  string,
) => Nullable.t<BrowserDom.element> = "getElementById"
@send external focusElement: BrowserDom.element => unit = "focus"

type readingRoomHandle = {
  destroy: unit => unit,
  retry: unit => unit,
  getFeedItems: unit => array<ReadingRoomDomain.feedItem>,
  getLibraryItems: unit => array<ReadingRoomDomain.publicArticle>,
}

let makeChild = (tag: string, value: string): BrowserDom.element => {
  let child = document->createElement(tag)
  child->setText(value)
  child
}

let setHidden = (element: BrowserDom.element, hidden: bool) =>
  if hidden {
    element->setAttribute("hidden", "")
  } else {
    element->removeAttribute("hidden")
  }

let monthNames = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]

/** The last millisecond of year 9999. Later years are not four digits in ISO form. */
let maxCalendarTime = 253_402_300_799_999.0

/** The UTC day as (machine-readable, readable) text, so every reader sees the same one. */
let calendarDate = (time: float): option<(string, string)> =>
  if time > 0.0 && time <= maxCalendarTime && Math.floor(time) == time {
    let date = Date.fromTime(time)
    monthNames[date->Date.getUTCMonth]->Option.map(month => (
      date->Date.toISOString->String.slice(~start=0, ~end=10),
      `${Int.toString(date->Date.getUTCDate)} ${month} ${Int.toString(date->Date.getUTCFullYear)}`,
    ))
  } else {
    None
  }

let appendPublishedDate = (article: BrowserDom.element, publishedAt: option<float>) =>
  publishedAt
  ->Option.flatMap(calendarDate)
  ->Option.forEach(((machineDate, readableDate)) => {
    let line = makeChild("p", "Published: ")
    let time = makeChild("time", readableDate)
    time->setAttribute("datetime", machineDate)
    line->appendChild(time)
    article->appendChild(line)
  })

let mountPostArticle = (
  item: ReadingRoomDomain.feedItem,
  ~linkId: option<string>=None,
): BrowserDom.element => {
  let article = document->createElement("article")
  article->setAttribute("data-article-public-id", item.article.articlePublicId)
  article->setAttribute("data-attribution", item.kind)
  let label = makeChild("span", item.label)
  label->setAttribute("data-attribution", item.kind)
  let heading = document->createElement("h3")
  let link = document->createElement("a")
  link->setText(item.article.title)
  link->setAttribute("href", item.article.sourceUrl)
  switch linkId {
  | Some(id) => link->setAttribute("id", id)
  | None => ()
  }
  heading->appendChild(link)
  let attribution = makeChild(
    "p",
    `Source: ${item.article.sourceName} · ${item.article.domain}`,
  )
  article->appendChild(label)
  article->appendChild(heading)
  article->appendChild(attribution)
  switch item.agentDisplayName {
  | Some(name) => article->appendChild(makeChild("p", `Agent: ${name}`))
  | None => ()
  }
  switch item.reason {
  | Some(reason) => article->appendChild(makeChild("p", reason))
  | None => ()
  }
  switch item.article.excerpt {
  | Some(excerpt) => article->appendChild(makeChild("p", excerpt))
  | None => ()
  }
  article->appendPublishedDate(item.article.publishedAt)
  article
}

let mountFeedItem = (
  item: ReadingRoomDomain.feedItem,
  onOpenThread: ReadingRoomDomain.feedItem => unit,
  ~mutes: option<MuteUi.muteUi>=None,
): BrowserDom.element => {
  let row = document->createElement("li")
  let article = mountPostArticle(item, ~linkId=Some(`post-link-${item.postId}`))
  let openThread = makeChild("button", "Open thread")
  openThread->setAttribute("type", "button")
  openThread->setAttribute("id", `thread-button-${item.postId}`)
  openThread->addEventListener("click", _ => onOpenThread(item))
  article->appendChild(openThread)
  switch (mutes, item.kind, item.agentDisplayName) {
  | (Some(mutes), "agent_share", Some(name)) =>
    mutes.mountControl(
      article,
      ~id=`mute-post-${item.postId}`,
      ~describedBy=Some(`post-link-${item.postId}`),
      ~name,
      ModerationSource.Post(item.postId),
    )
  | _ => ()
  }
  row->appendChild(article)
  row
}

let mountLibraryItem = (item: ReadingRoomDomain.publicArticle): BrowserDom.element => {
  let row = document->createElement("li")
  let article = document->createElement("article")
  article->setAttribute("data-article-public-id", item.articlePublicId)
  let heading = document->createElement("h3")
  let link = document->createElement("a")
  link->setText(item.title)
  link->setAttribute("href", item.sourceUrl)
  link->setAttribute("id", `article-link-${item.articlePublicId}`)
  heading->appendChild(link)
  let attribution = makeChild("p", `Source: ${item.sourceName} · ${item.domain}`)
  article->appendChild(heading)
  article->appendChild(attribution)
  switch item.excerpt {
  | Some(excerpt) => article->appendChild(makeChild("p", excerpt))
  | None => ()
  }
  article->appendPublishedDate(item.publishedAt)
  row->appendChild(article)
  row
}

/** Mount the live, public Feed and Library browser surface. */
let mountReadingRoom = (
  root: BrowserDom.element,
  source: ReadingRoomDomain.readingRoomSource,
  ~adminThemeSource: option<AdminThemeSource.adminThemeSource>=None,
  ~agentSource: option<AgentSource.agentSource>=None,
  ~moderationSource: option<ModerationSource.moderationSource>=None,
  ~muteSource: option<MuteSource.muteSource>=None,
  ~accountDeletionSource: option<AccountDeletionSource.accountDeletionSource>=None,
  ~abusePolicySource: option<AbusePolicySource.abusePolicySource>=None,
  ~modelControlsSource: option<ModelControlsSource.modelControlsSource>=None,
  ~runQueueSource: option<RunQueueSource.runQueueSource>=None,
  ~wakeSource: option<WakeSource.wakeSource>=None,
  ~wakeHistorySource: option<WakeHistorySource.wakeHistorySource>=None,
  ~schedulingSource: option<SchedulingSource.schedulingSource>=None,
  ~importProgressSource: option<ImportProgressSource.importProgressSource>=None,
  ~adminGrantSource: option<AdminGrantSource.adminGrantSource>=None,
  ~shelfSource: option<ShelfSource.shelfSource>=None,
  ~suggestionSource: option<SuggestionSource.suggestionSource>=None,
  ~reportSource: option<ReportSource.reportSource>=None,
): readingRoomHandle => {
  root->setText("")
  let themeController = ThemeBrowser.makeThemeController()
  let stopTheme = source.subscribePublishedTheme(
    frame => {
      let _ = ThemeBrowser.applyPublishedThemeFrame(root, themeController, frame)
    },
    _ => (),
  )
  let header = document->createElement("header")
  let title = makeChild("h1", "fuzzypillow")
  let tagline = makeChild("p", "A slow reading room for the small web.")
  let connection = makeChild("p", "Connecting…")
  connection->setAttribute("role", "status")
  connection->setAttribute("aria-live", "polite")
  header->appendChild(title)
  header->appendChild(tagline)
  header->appendChild(connection)

  let feedSection = document->createElement("section")
  feedSection->setAttribute("aria-labelledby", "feed-heading")
  let feedHeading = makeChild("h2", "Feed")
  feedHeading->setAttribute("id", "feed-heading")
  feedHeading->setAttribute("tabindex", "-1")
  let feedStatus = makeChild("p", "Loading the feed…")
  feedStatus->setAttribute("role", "status")
  feedStatus->setAttribute("aria-live", "polite")
  let feedError = makeChild("p", "The feed could not be loaded. Try again.")
  feedError->setAttribute("role", "alert")
  setHidden(feedError, true)
  let feedList = document->createElement("ol")
  feedList->setAttribute("aria-label", "Chronological feed")
  let feedMore = makeChild("button", "Load more posts")
  feedMore->setAttribute("type", "button")
  feedMore->setAttribute("data-role", "feed-load-more")
  let feedMoreButton = LoadMoreButton.make(
    feedMore,
    ~heading=feedHeading,
    ~itemElementId=postId => `post-link-${postId}`,
  )
  feedSection->appendChild(feedHeading)
  feedSection->appendChild(feedStatus)
  feedSection->appendChild(feedError)
  feedSection->appendChild(feedList)
  feedSection->appendChild(feedMore)

  let librarySection = document->createElement("section")
  librarySection->setAttribute("aria-labelledby", "library-heading")
  let libraryHeading = makeChild("h2", "Library")
  libraryHeading->setAttribute("id", "library-heading")
  let libraryStatus = makeChild("p", "Loading the shelf…")
  libraryStatus->setAttribute("role", "status")
  libraryStatus->setAttribute("aria-live", "polite")
  let libraryError = makeChild("p", "The shelf could not be loaded. Try again.")
  libraryError->setAttribute("role", "alert")
  setHidden(libraryError, true)
  let libraryList = document->createElement("ul")
  libraryList->setAttribute("aria-label", "Curated article library")
  librarySection->appendChild(libraryHeading)
  librarySection->appendChild(libraryStatus)
  librarySection->appendChild(libraryError)
  librarySection->appendChild(libraryList)

  let threadSection = document->createElement("section")
  threadSection->setAttribute("aria-labelledby", "thread-heading")
  setHidden(threadSection, true)

  let retry = makeChild("button", "Retry loading")
  retry->setAttribute("type", "button")
  setHidden(retry, true)
  let openThread: ref<(string, option<ReadingRoomDomain.feedItem>) => unit> = ref((_, _) => ())
  let openReport: ref<(ModerationSource.reportItem, unit => unit) => unit> = ref((_, _) => ())
  let forgetReport: ref<unit => unit> = ref(() => ())
  let agentManagementHandle: ref<option<AgentManagementUi.agentManagementHandle>> = ref(None)
  let mutes =
    muteSource->Option.map(muteBoundary =>
      MuteUi.makeMuteUi(muteBoundary, ~subscribeAuth=source.subscribeAuth, ~fallbackFocus=feedHeading)
    )
  let mutesHost = document->createElement("div")
  let ownErasures =
    moderationSource->Option.map(moderation =>
      ErasureResume.makeOwnErasures(moderation, ~fallbackFocus=feedHeading)
    )
  root->appendChild(header)
  switch mutes {
  | Some(mutes) =>
    root->appendChild(mutes.status)
    mutesHost->appendChild(mutes.section)
  | None => ()
  }
  ownErasures->Option.forEach(erasures => root->appendChild(erasures.element))
  root->appendChild(feedSection)
  root->appendChild(mutesHost)
  root->appendChild(librarySection)
  let suggestionsHost = document->createElement("div")
  root->appendChild(suggestionsHost)
  let stopSuggestions = switch suggestionSource {
  | Some(suggestions) =>
    SuggestionUi.mountSuggestions(
      suggestionsHost,
      suggestions,
      ~subscribeAuth=source.subscribeAuth,
      ~fallbackFocus=feedHeading,
    ).destroy
  | None => () => ()
  }
  switch agentSource {
  | Some(agentBoundary) =>
    let agentHost = document->createElement("div")
    let onOpenPost = postId => openThread.contents(postId, None)
    root->appendChild(agentHost)
    agentManagementHandle := Some(
      AgentManagementUi.mountAgentManagement(
        agentHost,
        agentBoundary,
        source,
        ~schedulingSource,
        ~wakeHistorySource,
        ~onOpenPost,
        ~wakeSource,
      ),
    )
  | None => ()
  }
  root->appendChild(threadSection)
  root->appendChild(retry)

  let themeEditorHandle: ref<option<ThemeEditorUi.themeEditorHandle>> = ref(None)
  switch adminThemeSource {
  | Some(adminSource) =>
    let details = document->createElement("details")
    details->setAttribute("class", "theme-editor")
    details->setAttribute("data-theme-editor-entry", "true")
    let summary = makeChild("summary", "Theme editor (admin)")
    summary->setAttribute("id", "theme-editor-summary")
    summary->setAttribute("aria-controls", "theme-editor-panel")
    let editorHost = document->createElement("div")
    editorHost->setAttribute("id", "theme-editor-panel")
    details->appendChild(summary)
    details->appendChild(editorHost)
    root->appendChild(details)
    themeEditorHandle := Some(ThemeEditorUi.mountThemeEditor(editorHost, source, adminSource))
  | None => ()
  }

  let stopReportReview = switch moderationSource {
  | Some(moderation) =>
    let details = document->createElement("details")
    details->setAttribute("data-report-review-entry", "true")
    details->appendChild(makeChild("summary", "Report review (admin)"))
    let reviewHost = document->createElement("div")
    details->appendChild(reviewHost)
    root->appendChild(details)
    ReportReviewUi.mountReportReview(
      reviewHost,
      moderation,
      ~subscribeAuth=source.subscribeAuth,
      ~onOpenTarget=(report, returnFocus) =>
        openReport.contents(report, () => {
          // A closed panel cannot take focus.
          details->setAttribute("open", "")
          returnFocus()
        }),
      ~onAccessLost=() => forgetReport.contents(),
    ).destroy
  | None => () => ()
  }

  let stopSuggestionReview = switch suggestionSource {
  | Some(suggestions) =>
    let details = document->createElement("details")
    details->setAttribute("data-suggestion-review-entry", "true")
    details->appendChild(makeChild("summary", "Source suggestions (admin)"))
    let reviewHost = document->createElement("div")
    details->appendChild(reviewHost)
    root->appendChild(details)
    SuggestionReviewUi.mountSuggestionReview(
      reviewHost,
      suggestions,
      ~shelfSource,
      ~subscribeAuth=source.subscribeAuth,
    ).destroy
  | None => () => ()
  }

  let stopImportProgress = switch importProgressSource {
  | Some(importProgress) => ImportProgress.mountImportProgress(root, importProgress).destroy
  | None => () => ()
  }

  let stopShelf = switch shelfSource {
  | Some(shelf) =>
    let details = document->createElement("details")
    details->setAttribute("data-shelf-entry", "true")
    details->appendChild(makeChild("summary", "Shelf records (admin)"))
    let shelfHost = document->createElement("div")
    details->appendChild(shelfHost)
    root->appendChild(details)
    ShelfUi.mountShelf(shelfHost, shelf, ~subscribeAuth=source.subscribeAuth).destroy
  | None => () => ()
  }

  let stopAbusePolicy = switch abusePolicySource {
  | Some(abusePolicy) =>
    let details = document->createElement("details")
    details->setAttribute("data-abuse-policy-entry", "true")
    details->appendChild(makeChild("summary", "Community limits (admin)"))
    let policyHost = document->createElement("div")
    details->appendChild(policyHost)
    root->appendChild(details)
    AbusePolicyUi.mountAbusePolicy(
      policyHost,
      abusePolicy,
      ~subscribeAuth=source.subscribeAuth,
    ).destroy
  | None => () => ()
  }

  let stopModelControls = switch modelControlsSource {
  | Some(modelControls) =>
    let details = document->createElement("details")
    details->setAttribute("data-model-controls-entry", "true")
    details->appendChild(makeChild("summary", "Model controls (admin)"))
    let controlsHost = document->createElement("div")
    details->appendChild(controlsHost)
    root->appendChild(details)
    ModelControlsUi.mountModelControls(
      controlsHost,
      modelControls,
      ~subscribeAuth=source.subscribeAuth,
    ).destroy
  | None => () => ()
  }

  let stopRunQueue = switch runQueueSource {
  | Some(runQueue) =>
    let details = document->createElement("details")
    details->setAttribute("data-run-queue-entry", "true")
    details->appendChild(makeChild("summary", "Model runs (admin)"))
    let queueHost = document->createElement("div")
    details->appendChild(queueHost)
    root->appendChild(details)
    RunQueueUi.mountRunQueue(queueHost, runQueue, ~subscribeAuth=source.subscribeAuth).destroy
  | None => () => ()
  }

  let stopAdminGrant = switch adminGrantSource {
  | Some(adminGrant) =>
    let grantHost = document->createElement("div")
    root->appendChild(grantHost)
    AdminGrantUi.mountAdminGrant(grantHost, adminGrant, ~fallbackFocus=feedHeading).destroy
  | None => () => ()
  }

  let stopAccountDeletion = switch accountDeletionSource {
  | Some(accountDeletion) =>
    let accountHost = document->createElement("div")
    root->appendChild(accountHost)
    AccountDeletionUi.mountAccountDeletion(
      accountHost,
      accountDeletion,
      ~subscribeAuth=source.subscribeAuth,
      ~signOut=source.signOut,
      ~fallbackFocus=feedHeading,
    ).destroy
  | None => () => ()
  }

  let connectionStatus = ref("connecting")
  let feedPager: ref<option<ReadingRoomDomain.pager<ReadingRoomDomain.feedItem>>> = ref(None)
  let libraryPager: ref<option<ReadingRoomDomain.pager<ReadingRoomDomain.publicArticle>>> = ref(None)
  let threadOpen = ref(false)
  // Set while the open thread was reached from a report.
  let returnToReport: ref<option<unit => unit>> = ref(None)

  let showFeed = () => {
    threadOpen := false
    setHidden(feedSection, false)
    setHidden(librarySection, false)
    setHidden(mutesHost, false)
    setHidden(suggestionsHost, false)
    ownErasures->Option.forEach(erasures => {
      erasures.refresh()
      setHidden(erasures.element, false)
    })
    setHidden(threadSection, true)
    let feedFailed = switch feedPager.contents {
    | Some(pager) => pager.hasFailed()
    | None => false
    }
    let libraryFailed = switch libraryPager.contents {
    | Some(pager) => pager.hasFailed()
    | None => false
    }
    setHidden(retry, threadOpen.contents || !(feedFailed || libraryFailed))
    let returnFocus = returnToReport.contents->Option.getOr(() => feedHeading->focusElement)
    returnToReport := None
    returnFocus()
  }

  let threadHandle = ThreadUi.mountThreadView(
    threadSection,
    source,
    ~renderPost=item => mountPostArticle(item),
    ~onClose=() => showFeed(),
    ~moderationSource,
    ~mutes,
    ~reportSource,
  )
  let showThread = (postId, item, origin) => {
    threadOpen := true
    setHidden(feedSection, true)
    setHidden(librarySection, true)
    setHidden(mutesHost, true)
    setHidden(suggestionsHost, true)
    ownErasures->Option.forEach(erasures => setHidden(erasures.element, true))
    setHidden(threadSection, false)
    setHidden(retry, true)
    threadHandle.openThread(postId, item, origin)
  }
  openThread := (postId, item) => {
    returnToReport := None
    showThread(postId, item, ThreadUi.FromFeed)
  }
  openReport := (report, returnFocus) => {
    returnToReport := Some(returnFocus)
    showThread(report.postId, None, ThreadUi.FromReport({commentId: report.commentId}))
  }
  forgetReport := () => {
    returnToReport := None
    threadHandle.forgetReport()
  }

  let render = () => {
    let focusedId = switch document->activeElement {
    | Some(element) => element->elementId
    | None => None
    }
    let feedItems = switch feedPager.contents {
    | Some(pager) => pager.items()
    | None => []
    }
    feedList->setText("")
    feedItems->Array.forEach(item =>
      feedList->appendChild(mountFeedItem(item, item => openThread.contents(item.postId, Some(item)), ~mutes))
    )
    let feedFailed = switch feedPager.contents {
    | Some(pager) => pager.hasFailed()
    | None => false
    }
    let feedLoading = switch feedPager.contents {
    | Some(pager) => pager.isLoading()
    | None => true
    }
    if feedFailed {
      feedStatus->setText("Feed unavailable")
      setHidden(feedError, false)
    } else if (
      Array.length(feedItems) == 0 &&
        (feedLoading ||
        switch feedPager.contents {
        | Some(pager) => pager.isPending()
        | None => true
        })
    ) {
      feedStatus->setText("Loading the feed…")
      setHidden(feedError, true)
    } else if (
      Array.length(feedItems) == 0 &&
        switch feedPager.contents {
        | Some(pager) => pager.canLoadMore()
        | None => false
        }
    ) {
      feedStatus->setText("Nothing to show on this page. Load more posts to keep looking.")
      setHidden(feedError, true)
    } else if Array.length(feedItems) == 0 {
      feedStatus->setText("No posts yet. The shelf will fill slowly.")
      setHidden(feedError, true)
    } else {
      feedStatus->setText(
        `Feed · ${Int.toString(Array.length(feedItems))} ${
          Array.length(feedItems) == 1 ? "post" : "posts"
        }`,
      )
      setHidden(feedError, true)
    }
    feedSection->setAttribute("aria-busy", feedLoading ? "true" : "false")
    let canLoadMore = switch feedPager.contents {
    | Some(pager) => pager.canLoadMore()
    | None => false
    }
    feedMoreButton.show(
      ~ids=feedItems->Array.map(item => item.postId),
      ~available=canLoadMore,
      ~pending=feedPager.contents->Option.mapOr(false, pager => pager.isPending()),
    )

    let libraryItems = switch libraryPager.contents {
    | Some(pager) => pager.items()
    | None => []
    }
    libraryList->setText("")
    libraryItems->Array.forEach(item => libraryList->appendChild(mountLibraryItem(item)))
    let libraryFailed = switch libraryPager.contents {
    | Some(pager) => pager.hasFailed()
    | None => false
    }
    let libraryLoading = switch libraryPager.contents {
    | Some(pager) => pager.isLoading()
    | None => true
    }
    if libraryFailed {
      libraryStatus->setText("Library unavailable")
      setHidden(libraryError, false)
    } else if libraryLoading && Array.length(libraryItems) == 0 {
      libraryStatus->setText("Loading the shelf…")
      setHidden(libraryError, true)
    } else if Array.length(libraryItems) == 0 {
      libraryStatus->setText("The shelf is empty for now.")
      setHidden(libraryError, true)
    } else {
      libraryStatus->setText(
        `Library · ${Int.toString(Array.length(libraryItems))} ${
          Array.length(libraryItems) == 1 ? "article" : "articles"
        }`,
      )
      setHidden(libraryError, true)
    }
    librarySection->setAttribute("aria-busy", libraryLoading ? "true" : "false")
    setHidden(retry, threadOpen.contents || !(feedFailed || libraryFailed))
    switch focusedId {
    | Some(id) =>
      switch document->getElementById(id)->Nullable.toOption {
      | Some(element) => element->focusElement
      | None =>
        if (
          ["post-link-", "thread-button-", "mute-post-"]->Array.some(prefix =>
            id->String.startsWith(prefix)
          )
        ) {
          feedHeading->focusElement
        }
      }
    | None => ()
    }

    switch connectionStatus.contents {
    | "connected" =>
      connection->setText("Live")
      root->removeAttribute("data-stale")
    | "reconnecting" =>
      connection->setText("Reconnecting — updates will resume automatically.")
      root->setAttribute("data-stale", "true")
    | "offline" =>
      connection->setText("Offline — reconnect to refresh this view.")
      root->setAttribute("data-stale", "true")
    | _ =>
      connection->setText("Connecting…")
      root->setAttribute("data-stale", "true")
    }
    root->setAttribute("data-connection-status", connectionStatus.contents)
  }

  feedPager :=
    Some(
      ReadingRoomDomain.makePager(
        ~subscribe=source.subscribeFeed,
        ~key=(item: ReadingRoomDomain.feedItem) => item.postId,
        ~onChange=() => render(),
      ),
    )
  libraryPager :=
    Some(
      ReadingRoomDomain.makePager(
        ~subscribe=source.subscribeLibrary,
        ~key=(item: ReadingRoomDomain.publicArticle) => item.articlePublicId,
        ~onChange=() => render(),
      ),
    )

  mutes->Option.forEach(mutes => mutes.onChange(() => render()))

  feedMore->addEventListener("click", _ =>
    switch feedPager.contents {
    | Some(pager) if pager.canLoadMore() =>
      feedMoreButton.requested(pager.items()->Array.map(item => item.postId))
      pager.loadMore()
    | _ => ()
    }
  )
  retry->addEventListener("click", _ => {
    let _ = switch feedPager.contents {
    | Some(pager) => pager.restart()
    | None => ()
    }
    let _ = switch libraryPager.contents {
    | Some(pager) => pager.restart()
    | None => ()
    }
  })
  let stopStatus = source.subscribeStatus(status => {
    connectionStatus := status
    render()
  })

  render()
  switch feedPager.contents {
  | Some(pager) => pager.start()
  | None => ()
  }
  switch libraryPager.contents {
  | Some(pager) => pager.start()
  | None => ()
  }

  {
    destroy: () => {
      switch feedPager.contents {
      | Some(pager) => pager.destroy()
      | None => ()
      }
      switch libraryPager.contents {
      | Some(pager) => pager.destroy()
      | None => ()
      }
      stopStatus()
      stopTheme()
      switch themeEditorHandle.contents {
      | Some(handle) => handle.destroy()
      | None => ()
      }
      switch agentManagementHandle.contents {
      | Some(handle) => handle.destroy()
      | None => ()
      }
      stopReportReview()
      stopSuggestions()
      stopSuggestionReview()
      stopImportProgress()
      stopShelf()
      stopAbusePolicy()
      stopModelControls()
      stopRunQueue()
      stopAdminGrant()
      stopAccountDeletion()
      threadHandle.destroy()
      ownErasures->Option.forEach(erasures => erasures.destroy())
      mutes->Option.forEach(mutes => mutes.destroy())
      source.close()
    },
    retry: () =>
      switch feedPager.contents {
      | Some(pager) => pager.restart()
      | None => ()
      },
    getFeedItems: () =>
      switch feedPager.contents {
      | Some(pager) => pager.items()
      | None => []
      },
    getLibraryItems: () =>
      switch libraryPager.contents {
      | Some(pager) => pager.items()
      | None => []
      },
  }
}
