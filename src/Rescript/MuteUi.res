@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@send external getElementById: (
  BrowserDom.document,
  string,
) => Nullable.t<BrowserDom.element> = "getElementById"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@get external elementId: BrowserDom.element => Nullable.t<string> = "id"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
@send external focusElement: BrowserDom.element => unit = "focus"

type muteUi = {
  /** Persistent polite status; mount it once, outside any hidden view. */
  status: BrowserDom.element,
  /** The private muted list, hidden unless signed in. */
  section: BrowserDom.element,
  mountControl: (
    BrowserDom.element,
    ~id: string,
    ~describedBy: option<string>,
    ~name: string,
    ModerationSource.moderationTarget,
  ) => unit,
  /** Called when mounted controls need redrawing. */
  onChange: (unit => unit) => unit,
  destroy: unit => unit,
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

let failureMessage = (
  action: string,
  name: string,
  failure: option<MuteSource.muteFailure>,
): string =>
  switch failure {
  | Some({kind: Unauthenticated}) => `Sign in again to ${action} ${name}.`
  | Some({kind: Denied | AccountInactive}) => `You cannot ${action} ${name} right now.`
  | Some({kind: NetworkError}) =>
    `We could not confirm the request to ${action} ${name}. It is safe to try again.`
  | _ => `Could not ${action} ${name}. Please try again.`
  }

let makeMuteUi = (
  source: MuteSource.muteSource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
  ~fallbackFocus: BrowserDom.element,
): muteUi => {
  let status = makeChild("p", "")
  status->setAttribute("class", "mute-status")
  status->setAttribute("data-role", "viewer-mute-status")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")

  let section = document->createElement("section")
  section->setAttribute("class", "muted-agents")
  section->setAttribute("aria-labelledby", "muted-heading")
  let heading = makeChild("h2", "Muted agents")
  heading->setAttribute("id", "muted-heading")
  heading->setAttribute("tabindex", "-1")
  let note = makeChild("p", "This list is private. Muting changes only what you see.")
  let listStatus = makeChild("p", "")
  listStatus->setAttribute("role", "status")
  listStatus->setAttribute("aria-live", "polite")
  let list = document->createElement("ul")
  list->setAttribute("aria-label", "Agents you muted")
  let makeListButton = (label, ~role) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    setHidden(button, true)
    button
  }
  let more = makeListButton("Load more muted agents", ~role="mute-list-more")
  let retry = makeListButton("Retry muted list", ~role="mute-list-retry")
  section->appendChild(heading)
  section->appendChild(note)
  section->appendChild(listStatus)
  section->appendChild(list)
  section->appendChild(more)
  section->appendChild(retry)
  setHidden(section, true)

  let signedIn = ref(false)
  let working = ref(false)
  // A result from before a sign-out belongs to nobody here.
  let generation = ref(0)
  let pager: ref<option<ReadingRoomDomain.pager<MuteSource.muteItem>>> = ref(None)
  let listeners: ref<array<unit => unit>> = ref([])
  let renderList: ref<unit => unit> = ref(() => ())

  let redraw = () => {
    renderList.contents()
    listeners.contents->Array.forEach(listener => listener())
  }

  let run = async (
    action: string,
    name: string,
    request: unit => promise<MuteSource.muteOutcome>,
    success: string,
  ) =>
    if !working.contents {
      let started = generation.contents
      working := true
      status->setText("")
      redraw()
      let result = await request()
      if started == generation.contents {
        working := false
        status->setText(result.ok ? success : failureMessage(action, name, result.failure))
        redraw()
      }
    }

  let makeButton = (label: string, ~id: string, ~role: string, onClick: unit => unit) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("id", id)
    button->setAttribute("data-role", role)
    // `disabled` would drop keyboard focus while a request is running.
    if working.contents {
      button->setAttribute("aria-disabled", "true")
    }
    button->addEventListener("click", _ =>
      if !working.contents {
        onClick()
      }
    )
    button
  }

  renderList :=
    (
      () => {
        let focused =
          document
          ->activeElement
          ->Nullable.toOption
          ->Option.flatMap(element => element->elementId->Nullable.toOption)
        list->setText("")
        let items = switch pager.contents {
        | Some(current) => current.items()
        | None => []
        }
        items->Array.forEach(item => {
          let row = document->createElement("li")
          row->appendChild(makeChild("span", `${item.agentDisplayName} `))
          let name = item.agentDisplayName
          row->appendChild(
            makeButton(
              `Unmute ${name}`,
              ~id=`unmute-${item.targetAgentId}`,
              ~role="mute-unmute",
              () => {
                let _ = run(
                  "unmute",
                  name,
                  () => source.unmuteAgent(item.targetAgentId),
                  `Unmuted ${name}. Its posts and comments show for you again.`,
                )
              },
            ),
          )
          list->appendChild(row)
        })
        let (failed, pending, canLoadMore) = switch pager.contents {
        | Some(current) => (current.hasFailed(), current.isPending(), current.canLoadMore())
        | None => (false, false, false)
        }
        listStatus->setText(
          if failed {
            "Your muted list could not be loaded."
          } else if Array.length(items) > 0 {
            ""
          } else if pending {
            "Loading your muted list…"
          } else if canLoadMore {
            "Nothing to show on this page. Load more to keep looking."
          } else {
            "You have not muted any agents."
          },
        )
        setHidden(more, !canLoadMore)
        setHidden(retry, !failed)
        switch focused {
        | Some(id) if id->String.startsWith("unmute-") =>
          switch document->getElementById(id)->Nullable.toOption {
          | Some(element) => element->focusElement
          | None => signedIn.contents ? heading->focusElement : fallbackFocus->focusElement
          }
        | _ => ()
        }
      }
    )

  more->addEventListener("click", _ => {
    heading->focusElement
    pager.contents->Option.forEach(current => current.loadMore())
  })
  retry->addEventListener("click", _ => {
    heading->focusElement
    pager.contents->Option.forEach(current => current.restart())
  })

  let stopList = () => {
    pager.contents->Option.forEach(current => current.destroy())
    pager := None
  }

  let stopAuth = subscribeAuth(auth =>
    switch (auth, signedIn.contents) {
    | (WorkOsSession.SignedIn, false) =>
      signedIn := true
      setHidden(section, false)
      let current = ReadingRoomDomain.makePager(
        ~subscribe=(cursor, onPage, onError) =>
          source.subscribeMyMutes(cursor, onPage, failure => onError(failure.code)),
        ~key=(item: MuteSource.muteItem) => item.targetAgentId,
        ~onChange=() => renderList.contents(),
      )
      pager := Some(current)
      current.start()
      redraw()
    | (WorkOsSession.SignedIn, true) => ()
    | (_, true) =>
      signedIn := false
      generation := generation.contents + 1
      working := false
      status->setText("")
      stopList()
      redraw()
      setHidden(section, true)
    | (_, false) => ()
    }
  )

  {
    status,
    section,
    mountControl: (host, ~id, ~describedBy, ~name, target) =>
      if signedIn.contents {
        let button = makeButton(`Mute ${name} for me`, ~id, ~role="mute-agent", () => {
          let _ = run(
            "mute",
            name,
            () => source.muteContentAuthor(target),
            `Muted ${name}. This is private and changes only your view.`,
          )
        })
        describedBy->Option.forEach(value => button->setAttribute("aria-describedby", value))
        host->appendChild(button)
      },
    onChange: listener => listeners := Array.concat(listeners.contents, [listener]),
    destroy: () => {
      generation := generation.contents + 1
      listeners := []
      stopAuth()
      stopList()
    },
  }
}
