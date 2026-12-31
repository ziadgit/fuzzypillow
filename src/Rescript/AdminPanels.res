@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external contains: (BrowserDom.element, BrowserDom.element) => bool = "contains"

type adminPanel = {
  details: BrowserDom.element,
  summary: BrowserDom.element,
  host: BrowserDom.element,
}

type adminPanels = {
  /** Append one closed panel, named by its entry attribute and its title. */
  add: (~entry: string, ~title: string) => adminPanel,
  destroy: unit => unit,
}

/**
 * The administrator's group: admin panels and admin controls that stay hidden
 * until the server has answered this viewer as an active admin. Make this before
 * mounting any panel content: its subscription must hear of lost access first,
 * while focus is still inside the group.
 */
let make = (
  group: BrowserDom.element,
  source: option<AdminGrantSource.adminGrantSource>,
  ~moveFocus: unit => unit,
  ~onGranted: unit => unit,
): adminPanels => {
  let panels: ref<array<BrowserDom.element>> = ref([])
  let isAdmin = ref(false)
  group->WakeHistoryUi.setHidden(true)
  let holdsFocus = () =>
    switch document->activeElement->Nullable.toOption {
    | Some(active) => group->contains(active)
    | None => false
    }
  let setAccess = allowed =>
    if allowed != isAdmin.contents {
      let hadFocus = !allowed && holdsFocus()
      isAdmin := allowed
      group->WakeHistoryUi.setHidden(!allowed)
      panels.contents->Array.forEach(panel => panel->WakeHistoryUi.setHidden(!allowed))
      if hadFocus {
        moveFocus()
      }
      if allowed {
        onGranted()
      }
    }
  let stopAccess = switch source {
  | Some(source) => source.subscribeAccess(setAccess)
  | None => () => ()
  }

  {
    add: (~entry, ~title) => {
      let details = document->createElement("details")
      details->setAttribute(entry, "true")
      details->WakeHistoryUi.setHidden(!isAdmin.contents)
      let summary = WakeHistoryUi.makeChild("summary", title)
      let host = document->createElement("div")
      details->appendChild(summary)
      details->appendChild(host)
      group->appendChild(details)
      panels := Array.concat(panels.contents, [details])
      {details, summary, host}
    },
    destroy: () => {
      stopAccess()
      setAccess(false)
    },
  }
}
