@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@get external elementValue: BrowserDom.element => string = "value"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external remove: BrowserDom.element => unit = "remove"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"

let makeChild = ReportReviewUi.makeChild
let setHidden = ReportReviewUi.setHidden
let focus = ReportReviewUi.focus
let hasFocus = ReportReviewUi.hasFocus

type shelfHandle = {destroy: unit => unit}

type change =
  | Publish
  | Withdraw
  | WithdrawSource
  | Remove

type row = {
  mutable record: ShelfSource.shelfRecord,
  element: BrowserDom.element,
  mutable buttons: array<BrowserDom.element>,
  mutable show: ShelfSource.shelfRecord => unit,
}

let reasons = [
  ("source_request", "The source asked"),
  ("editorial", "Editorial decision"),
  ("invalid_record", "The record is wrong"),
]

let stateText = (state: string): string =>
  switch state {
  | "active" => "On the shelf"
  | "withdrawn" => "Withdrawn. Existing posts stay readable."
  | "removal_unfinished" => "Removal is not finished. Posts or stored copies remain."
  | "removed" => "Removed at the source's request"
  | _ => "Unknown"
  }

let countText = (count: int, noun: string): string =>
  `${Int.toString(count)} ${noun}${count == 1 ? "" : "s"}`

let removalMessage = ({state, removedPosts}: ShelfSource.removalResult): string =>
  switch state {
  | "removed" =>
    `Removal finished. ${countText(removedPosts, "post")} removed now. The link and source name are kept.`
  | "already_removed" => "That article had already been removed."
  | _ => "Removal is not finished. Choose “Continue removal” to go on."
  }

let failureMessage = (failure: ShelfSource.failure): string =>
  switch failure {
  | SignedOut => "Sign in again to change the shelf."
  | Denied => "Only administrators can change the shelf."
  | NotFound => "That article could not be found. Nothing was changed."
  | NotOnShelf => "That article is no longer on the shelf, so nothing was published."
  | TooManyRecords => "That source has too many articles to withdraw at once. Nothing was changed."
  | NetworkError => "We could not confirm that the change was saved. It is safe to try again."
  | CursorInvalid | Unknown => "The change could not be saved. Please try again."
  }

/** Mount the admin list of shelf records. The server authorizes every request. */
let mountShelf = (
  root: BrowserDom.element,
  source: ShelfSource.shelfSource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
): shelfHandle => {
  root->setText("")
  let section = document->createElement("section")
  section->setAttribute("class", "shelf-records")
  section->setAttribute("aria-labelledby", "shelf-records-heading")
  let heading = makeChild("h2", "Shelf records")
  heading->setAttribute("id", "shelf-records-heading")
  heading->setAttribute("tabindex", "-1")
  let makeStatus = (role: string) => {
    let status = makeChild("p", "")
    status->setAttribute("data-role", role)
    status->setAttribute("role", "status")
    status->setAttribute("aria-live", "polite")
    status
  }
  let listStatus = makeStatus("shelf-status")
  let outcome = makeStatus("shelf-outcome")
  outcome->setAttribute("class", "shelf-outcome")
  let error = makeChild("p", "Shelf records could not be loaded. Try again.")
  error->setAttribute("role", "alert")
  setHidden(error, true)
  let makeListButton = (label, role) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    setHidden(button, true)
    button
  }
  let retry = makeListButton("Retry loading shelf records", "shelf-retry")
  let more = makeListButton("Load more shelf records", "shelf-load-more")
  let list = document->createElement("ol")
  list->setAttribute("aria-label", "Shelf records, oldest first")
  [heading, listStatus, outcome, error, retry, list, more]->Array.forEach(child =>
    section->appendChild(child)
  )
  root->appendChild(section)

  let pager: ref<option<ReadingRoomDomain.pager<ShelfSource.shelfRecord>>> = ref(None)
  let auth = ref(WorkOsSession.SignedOut)
  let rows: ref<array<row>> = ref([])
  let busy = ref(false)
  // A result from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)
  let statusText = ref("")

  let setStatus = (text: string) =>
    // Rewriting the same text would announce it again.
    if statusText.contents != text {
      statusText := text
      listStatus->setText(text)
    }

  let markBusy = (row: row) =>
    // `disabled` would drop keyboard focus while a request is running.
    row.buttons->Array.forEach(button =>
      busy.contents
        ? button->setAttribute("aria-disabled", "true")
        : button->removeAttribute("aria-disabled")
    )
  let setBusy = (value: bool) => {
    busy := value
    rows.contents->Array.forEach(markBusy)
  }

  // Resolves to whether the result still belongs to this session.
  let run = async (change: change, row: row, reason: string): bool => {
    let started = generation.contents
    setBusy(true)
    outcome->setText(
      switch change {
      | Publish => "Publishing the post…"
      | Remove => "Removing the article…"
      | Withdraw | WithdrawSource => "Saving the change…"
      },
    )
    let {articleId, sourceName} = row.record
    let message = switch change {
    | Publish =>
      switch await source.publishEditorPost(articleId) {
      | Ok({state: "existing"}) => "That article already has an Editor-curated post. Nothing was changed."
      | Ok(_) => "The article was published in the Feed as an Editor-curated post."
      | Error(failure) => failureMessage(failure)
      }
    | Withdraw =>
      switch await source.withdraw({articleId, reason}) {
      | Ok({state: "existing"}) => "That article had already been withdrawn."
      | Ok(_) => "The article was withdrawn. Its existing posts stay readable."
      | Error(failure) => failureMessage(failure)
      }
    | WithdrawSource =>
      switch await source.withdrawSource({sourceName, reason}) {
      | Ok({withdrawnCount}) =>
        `${countText(withdrawnCount, "article")} from ${sourceName} withdrawn. Existing posts stay readable.`
      | Error(failure) => failureMessage(failure)
      }
    | Remove =>
      switch await source.removeForSource(articleId) {
      | Ok(result) => removalMessage(result)
      | Error(failure) => failureMessage(failure)
      }
    }
    let current = started == generation.contents
    if current {
      setBusy(false)
      outcome->setText(message)
    }
    current
  }

  let makeRow = (record: ShelfSource.shelfRecord): row => {
    let idFor = (part: string) => `shelf-${part}-${record.articleId}`
    let element = document->createElement("li")
    element->setAttribute("id", idFor("row"))
    element->setAttribute("data-role", "shelf-row")
    element->setAttribute("tabindex", "-1")
    element->setAttribute("aria-labelledby", idFor("title"))
    let title = document->createElement("h3")
    title->setAttribute("id", idFor("title"))
    let link = document->createElement("a")
    link->setAttribute("href", record.sourceUrl)
    title->appendChild(link)
    let state = makeChild("p", "")
    state->setAttribute("data-role", "shelf-state")
    let choices = document->createElement("div")
    let confirmation = document->createElement("div")
    confirmation->setAttribute("class", "shelf-confirm")
    confirmation->setAttribute("role", "group")
    confirmation->setAttribute("aria-labelledby", idFor("question"))
    setHidden(confirmation, true)
    let question = makeChild("p", "")
    question->setAttribute("id", idFor("question"))
    let reasonField = document->createElement("div")
    let label = makeChild("label", "Reason (seen only by administrators)")
    label->setAttribute("for", idFor("reason"))
    let reason = document->createElement("select")
    reason->setAttribute("id", idFor("reason"))
    reason->setAttribute("data-role", "shelf-reason")
    reasons->Array.forEach(((value, text)) => {
      let option = makeChild("option", text)
      option->setAttribute("value", value)
      reason->appendChild(option)
    })
    reasonField->appendChild(label)
    reasonField->appendChild(reason)
    confirmation->appendChild(question)
    confirmation->appendChild(reasonField)
    [
      title,
      makeChild("p", `Source: ${record.sourceName} · ${record.domain}`),
      state,
      choices,
      confirmation,
    ]->Array.forEach(child => element->appendChild(child))

    let row = {record, element, buttons: [], show: _ => ()}
    let addButton = (parent, label, role, onClick) => {
      let button = makeChild("button", label)
      button->setAttribute("type", "button")
      button->setAttribute("data-role", role)
      button->setAttribute("aria-describedby", idFor("title"))
      button->addEventListener("click", _ =>
        if !busy.contents {
          onClick(button)
        }
      )
      row.buttons = Array.concat(row.buttons, [button])
      parent->appendChild(button)
      button
    }

    let confirming = ref(Withdraw)
    let returnFocus = ref(element)
    let close = () => {
      setHidden(confirmation, true)
      setHidden(choices, false)
    }
    let confirm = addButton(confirmation, "", "shelf-confirm", _ => {
      let _ = run(confirming.contents, row, reason->elementValue)->Promise.thenResolve(current =>
        if current {
          let hadFocus = hasFocus(confirmation)
          close()
          if hadFocus {
            focus(element)
          }
        }
      )
    })
    let cancel = addButton(confirmation, "Go back", "shelf-cancel", _ => {
      close()
      focus(returnFocus.contents)
    })
    let ask = (change, trigger, ~prompt, ~confirmLabel) => {
      confirming := change
      returnFocus := trigger
      question->setText(prompt)
      confirm->setText(confirmLabel)
      reason->setValue("source_request")
      setHidden(reasonField, change == Remove || change == Publish)
      setHidden(choices, true)
      setHidden(confirmation, false)
      // Start on the safe choice so a repeated key press changes nothing.
      focus(cancel)
    }

    let publish = addButton(choices, "Publish as Editor-curated post…", "shelf-publish", trigger =>
      ask(
        Publish,
        trigger,
        ~prompt="Publish this article in the Feed as an Editor-curated post? Everyone will see it.",
        ~confirmLabel="Yes, publish post",
      )
    )
    let withdraw = addButton(choices, "Withdraw article…", "shelf-withdraw", trigger =>
      ask(
        Withdraw,
        trigger,
        ~prompt="Withdraw this article from the Library? Its existing posts stay readable. It cannot be put back here.",
        ~confirmLabel="Yes, withdraw article",
      )
    )
    let withdrawSource = addButton(
      choices,
      `Withdraw everything from ${record.sourceName}…`,
      "shelf-withdraw-source",
      trigger =>
        ask(
          WithdrawSource,
          trigger,
          ~prompt=`Withdraw every article from ${record.sourceName}, including any not loaded here? Existing posts stay readable. They cannot be put back here.`,
          ~confirmLabel="Yes, withdraw all of them",
        ),
    )
    let removeButton = addButton(choices, "Remove at source's request…", "shelf-remove", trigger =>
      ask(
        Remove,
        trigger,
        ~prompt="Remove this article's title, all its posts, and stored copies of them for everyone? Only the link and source name are kept. This cannot be undone.",
        ~confirmLabel="Yes, remove article and posts",
      )
    )
    let continueButton = addButton(choices, "Continue removal", "shelf-continue", _ => {
      let _ = run(Remove, row, "")
    })

    row.show = next => {
      row.record = next
      link->setText(next.title)
      state->setText(stateText(next.state))
      [
        (publish, next.state == "active"),
        (withdraw, next.state == "active"),
        (withdrawSource, next.state == "active"),
        (removeButton, next.state == "active" || next.state == "withdrawn"),
        (continueButton, next.state == "removal_unfinished"),
      ]->Array.forEach(((button, visible)) => {
        if !visible && hasFocus(button) {
          focus(element)
        }
        setHidden(button, !visible)
      })
    }
    row
  }

  let clear = () => {
    generation := generation.contents + 1
    busy := false
    outcome->setText("")
    rows.contents->Array.forEach(row => row.element->remove)
    rows := []
  }

  // Rows stay mounted, so a live frame cannot disturb focus or a confirmation.
  let showRecords = (records: array<ShelfSource.shelfRecord>) => {
    let previous = rows.contents
    let next = records->Array.map(record => {
      let row = switch previous->Array.find(row => row.record.articleId == record.articleId) {
      | Some(row) => row
      | None =>
        let row = makeRow(record)
        list->appendChild(row.element)
        markBusy(row)
        row
      }
      row.show(record)
      row
    })
    previous->Array.forEach(row =>
      if !(next->Array.includes(row)) {
        row.element->remove
      }
    )
    rows := next
  }

  let render = () => {
    let signedIn = auth.contents == WorkOsSession.SignedIn
    let failure = pager.contents->Option.flatMap(pager => pager.failureCode())
    let denied = failure == Some("denied") || failure == Some("unauthenticated")
    let failed = signedIn && !denied && failure != None
    let loading = pager.contents->Option.mapOr(false, pager => pager.isLoading())
    if !signedIn || denied {
      clear()
    } else if !loading && !failed {
      pager.contents->Option.forEach(pager => showRecords(pager.items()))
    }
    let canLoadMore =
      signedIn && !denied && pager.contents->Option.mapOr(false, pager => pager.canLoadMore())
    let count = Array.length(rows.contents)
    setStatus(
      switch auth.contents {
      | SignedOut => "Sign in as an administrator to manage the shelf."
      | Working => "Opening secure sign-in…"
      | Error => "Sign-in could not be completed. Sign in again to manage the shelf."
      | SignedIn if denied => "Only administrators can manage the shelf."
      | SignedIn if failed => "Shelf records unavailable"
      | SignedIn if loading => "Loading shelf records…"
      | SignedIn if count == 0 => "The shelf has no records."
      | SignedIn => `${countText(count, "record")} shown.${canLoadMore ? " More are available." : ""}`
      },
    )
    section->setAttribute("aria-busy", loading ? "true" : "false")
    setHidden(error, !failed)
    if !failed && hasFocus(retry) {
      focus(heading)
    }
    setHidden(retry, !failed)
    if !canLoadMore && hasFocus(more) {
      focus(rows.contents->Array.at(-1)->Option.mapOr(heading, row => row.element))
    }
    setHidden(more, !canLoadMore)
  }

  let stopList = () => {
    pager.contents->Option.forEach(pager => pager.destroy())
    pager := None
  }
  retry->addEventListener("click", _ => pager.contents->Option.forEach(pager => pager.restart()))
  more->addEventListener("click", _ => pager.contents->Option.forEach(pager => pager.loadMore()))
  let stopAuth = subscribeAuth(status => {
    auth := status
    if status != WorkOsSession.SignedIn {
      stopList()
    } else if pager.contents == None {
      let records = ReadingRoomDomain.makePager(
        ~subscribe=(cursor, onPage, onError) =>
          source.subscribeRecords(cursor, onPage, failure =>
            onError(ShelfSource.failureCode(failure))
          ),
        ~key=(record: ShelfSource.shelfRecord) => record.articleId,
        ~onChange=() => render(),
      )
      pager := Some(records)
      records.start()
    }
    render()
  })

  {
    destroy: () => {
      stopAuth()
      stopList()
      clear()
    },
  }
}
