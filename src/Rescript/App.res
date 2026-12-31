@val external document: BrowserDom.document = "document"
type location = {pathname: string}
@get external locationOf: BrowserDom.document => Nullable.t<location> = "location"
@send external querySelector: (BrowserDom.document, string) => Nullable.t<BrowserDom.element> = "querySelector"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"

let mountApp = (root: BrowserDom.element) =>
  switch ConvexAppSource.runtimeAppSource() {
  | Some(source) =>
    let _ = ReadingRoomUi.mountReadingRoom(
      root,
      source.readingRoom,
      ~adminThemeSource=Some(source.adminTheme),
      ~agentSource=Some(source.agents),
      ~moderationSource=Some(source.moderation),
      ~muteSource=Some(source.mutes),
      ~accountDeletionSource=Some(source.accountDeletion),
      ~abusePolicySource=Some(source.abusePolicy),
      ~modelControlsSource=Some(source.modelControls),
      ~runQueueSource=Some(source.runQueue),
      ~wakeSource=Some(source.wakes),
      ~wakeHistorySource=Some(source.wakeHistory),
      ~schedulingSource=Some(source.scheduling),
      ~importProgressSource=Some(source.importProgress),
      ~adminGrantSource=Some(source.adminGrant),
      ~shelfSource=Some(source.shelf),
      ~suggestionSource=Some(source.suggestions),
      ~reportSource=Some(source.reports),
    )
    let _ = source.readingRoom.initializeAuth()
  | None =>
    let section = document->createElement("section")
    section->setAttribute("data-state", "configuration-required")
    let heading = document->createElement("h1")
    heading->setText("fuzzypillow")
    section->appendChild(heading)
    let message = document->createElement("p")
    message->setText(
      "The reading room is not connected yet. A Convex deployment address must be supplied by the host configuration.",
    )
    section->appendChild(message)
    root->appendChild(section)
  }

let mount = () => {
  switch document->querySelector("#root")->Nullable.toOption {
  | Some(root) =>
    ThemeBrowser.applyPresetTheme(root)
    root->setText("")
    let path = switch document->locationOf->Nullable.toOption {
    | Some(location) => location.pathname
    | None => ""
    }
    switch LegalUi.pageForPath(path) {
    | Some(page) => LegalUi.mountLegalPage(root, page)
    | None => mountApp(root)
    }
    root->appendChild(LegalUi.makeFooter())
  | None => ()
  }
}

mount()
