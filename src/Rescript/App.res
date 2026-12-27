@val external document: BrowserDom.document = "document"
@send external querySelector: (BrowserDom.document, string) => Nullable.t<BrowserDom.element> = "querySelector"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@get external elementStyle: BrowserDom.element => BrowserDom.styleDeclaration = "style"
@send external setCssProperty: (BrowserDom.styleDeclaration, string, string) => unit = "setProperty"

let applyPresetTheme = (root: BrowserDom.element) => {
  root->setAttribute("data-fuzzypillow-theme", "preset")
  ThemeDomain.presetThemeToCssVariables()
  ->Dict.toArray
  ->Array.forEach(((name, value)) => root->elementStyle->setCssProperty(name, value))
}

let mount = () => {
  switch document->querySelector("#root")->Nullable.toOption {
  | Some(root) =>
    applyPresetTheme(root)
    root->setText("")
    switch ConvexReadingRoomSource.runtimeReadingRoomSource() {
    | Some(source) =>
      let _ = ReadingRoomUi.mountReadingRoom(root, source)
      let _ = source.initializeAuth()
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
  | None => ()
  }
}

mount()
