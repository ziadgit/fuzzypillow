@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@get external elementValue: BrowserDom.element => string = "value"
@get external children: BrowserDom.element => array<BrowserDom.element> = "children"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external insertBefore: (
  BrowserDom.element,
  BrowserDom.element,
  Null.t<BrowserDom.element>,
) => unit = "insertBefore"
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

type suggestionReviewHandle = {destroy: unit => unit}

type articlePicker = {
  element: BrowserDom.element,
  start: unit => unit,
  stop: unit => unit,
  chosen: unit => option<string>,
}

type row = {
  item: SuggestionSource.queueItem,
  element: BrowserDom.element,
  mutable buttons: array<BrowserDom.element>,
  mutable working: bool,
  mutable reviewing: bool,
  mutable stopPicker: unit => unit,
}

let views = [("pending", "Waiting for review"), ("approved", "Approved"), ("rejected", "Rejected")]

let makeStatus = (role: string): BrowserDom.element => {
  let status = makeChild("p", "")
  status->setAttribute("data-role", role)
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")
  status
}

/** Rewriting the same text would announce it again. */
let makeAnnouncer = (element: BrowserDom.element): (string => unit) => {
  let shown = ref("")
  text =>
    if shown.contents != text {
      shown := text
      element->setText(text)
    }
}

let makeOption = (value: string, label: string): BrowserDom.element => {
  let option = makeChild("option", label)
  option->setAttribute("value", value)
  option
}

let failureMessage = (failure: SuggestionSource.failure): string =>
  switch failure {
  | SignedOut => "Sign in again to review suggestions."
  | Denied => "That suggestion is not available, or this account can no longer review suggestions."
  | AlreadyReviewed =>
    "That suggestion had already been reviewed or withdrawn. No further change was made."
  | ArticleUnavailable =>
    "The linked article is not on the shelf now, so nothing was saved. Choose another article or none."
  | NoteInvalid => "That note was not accepted, so nothing was saved. Check it and try again."
  | NetworkError =>
    "We could not confirm that the decision was saved. It is safe to try again while the suggestion is still waiting."
  | _ => "The decision could not be saved. Please try again."
  }

/** An optional choice of one active shelf record, live between start and stop. */
let makeArticlePicker = (shelf: ShelfSource.shelfSource, ~id: string): articlePicker => {
  let element = document->createElement("div")
  let label = makeChild("label", "Related shelf article (optional, saved only when approving)")
  label->setAttribute("for", id)
  let select = document->createElement("select")
  select->setAttribute("id", id)
  select->setAttribute("data-role", "suggestion-review-article")
  select->setAttribute("aria-describedby", `${id}-status`)
  select->appendChild(makeOption("", "No article"))
  select->setValue("")
  let status = makeStatus("suggestion-review-article-status")
  status->setAttribute("id", `${id}-status`)
  let announce = makeAnnouncer(status)
  let more = makeChild("button", "")
  more->setAttribute("type", "button")
  more->setAttribute("data-role", "suggestion-review-more-articles")
  setHidden(more, true)
  [label, select, status, more]->Array.forEach(child => element->appendChild(child))

  let pager: ref<option<ReadingRoomDomain.pager<ShelfSource.shelfRecord>>> = ref(None)
  let shown = ref([])

  let render = () =>
    pager.contents->Option.forEach(pager => {
      let failed = pager.hasFailed()
      let pending = pager.isPending()
      let canLoadMore = pager.canLoadMore()
      if !failed && !pending {
        let articles =
          pager.items()
          ->Array.filter(record => record.state == "active")
          ->Array.map(record => (record.articleId, `${record.title} (${record.domain})`))
        let selected = select->elementValue
        // Dropping the choice would let an approval go out without its link.
        let missing =
          selected != "" && !(articles->Array.some(((articleId, _)) => articleId == selected))
        let next = missing
          ? Array.concat([(selected, "Your earlier choice (not in this list now)")], articles)
          : articles
        if next != shown.contents {
          shown := next
          select->setText("")
          select->appendChild(makeOption("", "No article"))
          next->Array.forEach(((articleId, text)) =>
            select->appendChild(makeOption(articleId, text))
          )
          select->setValue(selected)
        }
      }
      announce(
        if failed {
          "Shelf articles could not be loaded."
        } else if pending {
          "Loading shelf articles…"
        } else if canLoadMore {
          "More shelf articles are available."
        } else if shown.contents == [] {
          "The shelf has no articles to choose."
        } else {
          ""
        },
      )
      more->setText(failed ? "Retry loading articles" : "Load more articles")
      let offersMore = failed || canLoadMore
      if !offersMore && hasFocus(more) {
        focus(select)
      }
      setHidden(more, !offersMore)
    })

  more->addEventListener("click", _ =>
    pager.contents->Option.forEach(pager =>
      pager.hasFailed() ? pager.restart() : pager.loadMore()
    )
  )
  {
    element,
    start: () =>
      if pager.contents == None {
        let records = ReadingRoomDomain.makePager(
          ~subscribe=(cursor, onPage, onError) =>
            shelf.subscribeRecords(cursor, onPage, failure =>
              onError(ShelfSource.failureCode(failure))
            ),
          ~key=(record: ShelfSource.shelfRecord) => record.articleId,
          ~onChange=() => render(),
        )
        pager := Some(records)
        records.start()
      },
    stop: () => {
      pager.contents->Option.forEach(pager => pager.destroy())
      pager := None
    },
    chosen: () => {
      let articleId = select->elementValue
      articleId == "" ? None : Some(articleId)
    },
  }
}

/**
 * Mount the admin review of source suggestions. The server authorizes every
 * request. Suggested addresses and notes are shown as plain text and never
 * opened, and approving one adds nothing to the shelf.
 */
let mountSuggestionReview = (
  root: BrowserDom.element,
  source: SuggestionSource.suggestionSource,
  ~shelfSource: option<ShelfSource.shelfSource>,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
): suggestionReviewHandle => {
  root->setText("")
  let section = document->createElement("section")
  section->setAttribute("class", "source-suggestions")
  section->setAttribute("aria-labelledby", "suggestion-review-heading")
  let heading = makeChild("h2", "Source suggestions")
  heading->setAttribute("id", "suggestion-review-heading")
  heading->setAttribute("tabindex", "-1")
  let help = makeChild(
    "p",
    "Approving a suggestion only records the decision. It does not open the address or add anything to the shelf.",
  )
  let listStatus = makeStatus("suggestion-review-status")
  let announce = makeAnnouncer(listStatus)
  let outcome = makeStatus("suggestion-review-outcome")
  outcome->setAttribute("class", "suggestion-outcome")
  let viewField = document->createElement("div")
  let viewLabel = makeChild("label", "Show suggestions")
  viewLabel->setAttribute("for", "suggestion-review-view")
  let viewSelect = document->createElement("select")
  viewSelect->setAttribute("id", "suggestion-review-view")
  viewSelect->setAttribute("data-role", "suggestion-review-view")
  views->Array.forEach(((value, label)) => viewSelect->appendChild(makeOption(value, label)))
  viewSelect->setValue("pending")
  viewField->appendChild(viewLabel)
  viewField->appendChild(viewSelect)
  let error = makeChild("p", "Suggestions could not be loaded. Try again.")
  error->setAttribute("role", "alert")
  setHidden(error, true)
  let makeListButton = (label, role) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    setHidden(button, true)
    button
  }
  let retry = makeListButton("Retry loading suggestions", "suggestion-review-retry")
  let more = makeListButton("Load more suggestions", "suggestion-review-load-more")
  let list = document->createElement("ol")
  list->setAttribute("aria-label", "Suggestions, oldest first")
  [heading, help, viewField, listStatus, outcome, error, retry, list, more]->Array.forEach(child =>
    section->appendChild(child)
  )
  root->appendChild(section)

  let pager: ref<option<ReadingRoomDomain.pager<SuggestionSource.queueItem>>> = ref(None)
  let auth = ref(WorkOsSession.SignedOut)
  let view = ref("pending")
  let rows: ref<array<row>> = ref([])
  // Reviewed here already, though the live queue may still list them.
  let closed: ref<array<string>> = ref([])
  // A result from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)

  // Rows stay mounted, so a live frame cannot disturb a note or choice.
  let showRows = (next: array<row>) => {
    let previous = rows.contents
    let isKept = (row: row) => next->Array.includes(row)
    let focusedIndex = previous->Array.findIndex(row => !isKept(row) && hasFocus(row.element))
    let focusedId = previous->Array.get(focusedIndex)->Option.map(row => row.item.suggestionId)
    rows := next
    previous->Array.forEach(row =>
      if !isKept(row) {
        row.stopPicker()
        row.element->remove
      }
    )
    next->Array.forEachWithIndex((row, index) => {
      let current = list->children->Array.get(index)
      if current !== Some(row.element) {
        list->insertBefore(row.element, current->Null.fromOption)
      }
    })
    if focusedIndex >= 0 {
      let destination =
        next
        ->Array.find(row => Some(row.item.suggestionId) == focusedId)
        ->Option.orElse(previous->Array.slice(~start=focusedIndex)->Array.find(isKept))
        ->Option.orElse(next->Array.at(-1))
      focus(destination->Option.mapOr(heading, row => row.element))
    }
  }

  let clear = () => {
    generation := generation.contents + 1
    closed := []
    outcome->setText("")
    showRows([])
  }

  let rec render = () => {
    let signedIn = auth.contents == WorkOsSession.SignedIn
    let failure = pager.contents->Option.flatMap(pager => pager.failureCode())
    let denied = failure == Some("denied")
    let failed = signedIn && !denied && failure != None
    let loading = pager.contents->Option.mapOr(false, pager => pager.isLoading())
    let isClosed = (item: SuggestionSource.queueItem) =>
      view.contents == "pending" && closed.contents->Array.includes(item.suggestionId)
    if !signedIn || denied {
      clear()
    } else {
      let items = switch pager.contents {
      // Until the queue answers again, a retry must not drop unsent notes.
      | Some(pager) if !loading && !failed => pager.items()
      | _ => rows.contents->Array.map(row => row.item)
      }
      let next =
        items
        ->Array.filter(item => !isClosed(item))
        ->Array.map(item =>
          // Closing an account can erase a note from a listed suggestion.
          switch rows.contents->Array.find(row => row.item == item) {
          | Some(row) => row
          | None => makeRow(item)
          }
        )
      let interrupted = rows.contents->Array.some(row =>
        row.reviewing && !row.working && !isClosed(row.item) && !(next->Array.includes(row))
      )
      showRows(next)
      if interrupted {
        outcome->setText("The suggestion you were reviewing is no longer waiting in this list.")
      }
    }

    let count = Array.length(rows.contents)
    let canLoadMore =
      signedIn && !denied && pager.contents->Option.mapOr(false, pager => pager.canLoadMore())
    announce(
      switch auth.contents {
      | SignedOut => "Sign in as an administrator to review suggestions."
      | Working => "Opening secure sign-in…"
      | Error => "Sign-in could not be completed. Sign in again to review suggestions."
      | SignedIn if denied => "Only administrators can review suggestions."
      | SignedIn if failed => "Suggestions unavailable"
      | SignedIn if loading => "Loading suggestions…"
      | SignedIn if count == 0 && !canLoadMore =>
        view.contents == "pending"
          ? "No suggestions are waiting."
          : `There are no ${view.contents} suggestions.`
      | SignedIn =>
        `${Int.toString(count)} ${view.contents} ${count == 1
            ? "suggestion"
            : "suggestions"} shown.${canLoadMore ? " More are available." : ""}`
      },
    )
    section->setAttribute("aria-busy", loading ? "true" : "false")
    let canChooseView = signedIn && !denied
    if !canChooseView && hasFocus(viewField) {
      focus(heading)
    }
    setHidden(viewField, !canChooseView)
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
  and decide = async (row: row, args: SuggestionSource.reviewArgs) => {
    let started = generation.contents
    let setWorking = working => {
      row.working = working
      // `disabled` would drop keyboard focus while a request is running.
      row.buttons->Array.forEach(button =>
        working
          ? button->setAttribute("aria-disabled", "true")
          : button->removeAttribute("aria-disabled")
      )
    }
    setWorking(true)
    outcome->setText("Saving the decision…")
    let result = await source.review(args)
    if started == generation.contents {
      setWorking(false)
      switch result {
      | Ok(_) | Error(AlreadyReviewed) =>
        closed := Array.concat(closed.contents, [args.suggestionId])
      | Error(_) => ()
      }
      outcome->setText(
        switch result {
        | Ok({status: "approved"}) => "Suggestion approved. Nothing was added to the shelf."
        | Ok(_) => "Suggestion rejected."
        | Error(failure) => failureMessage(failure)
        },
      )
      render()
    }
  }
  and makeRow = (item: SuggestionSource.queueItem): row => {
    let idFor = (part: string) => `suggestion-review-${part}-${item.suggestionId}`
    let element = document->createElement("li")
    element->setAttribute("id", idFor("row"))
    element->setAttribute("data-role", "suggestion-review-row")
    element->setAttribute("tabindex", "-1")
    element->setAttribute("aria-labelledby", idFor("address"))
    let address = makeChild("h3", item.submittedUrl)
    address->setAttribute("id", idFor("address"))
    element->appendChild(address)
    let addDetail = (label, value) => element->appendChild(makeChild("p", `${label}: ${value}`))
    item.note->Option.forEach(note => addDetail("Reader's note", note))
    addDetail("Sent", ReportReviewUi.dateText(item.submittedAt))
    addDetail("Reader reference", item.submitterReference)
    item.reviewedAt->Option.forEach(at => addDetail("Reviewed", ReportReviewUi.dateText(at)))
    item.reviewNote->Option.forEach(note => addDetail("Decision note", note))
    item.approvedArticleId->Option.forEach(id => addDetail("Shelf article reference", id))

    let row = {
      item,
      element,
      buttons: [],
      working: false,
      reviewing: false,
      stopPicker: () => (),
    }
    if item.status == "pending" {
      addReview(row, ~idFor)
    }
    row
  }
  and addReview = (row: row, ~idFor: string => string) => {
    let {suggestionId} = row.item
    let addButton = (parent, label, role, onClick) => {
      let button = makeChild("button", label)
      button->setAttribute("type", "button")
      button->setAttribute("data-role", role)
      button->setAttribute("aria-describedby", idFor("address"))
      button->addEventListener("click", _ =>
        if !row.working {
          onClick()
        }
      )
      row.buttons = Array.concat(row.buttons, [button])
      parent->appendChild(button)
      button
    }

    let panel = document->createElement("div")
    setHidden(panel, true)
    let label = makeChild("label", "Decision note (optional, seen only by administrators)")
    label->setAttribute("for", idFor("note"))
    let note = document->createElement("input")
    note->setAttribute("type", "text")
    note->setAttribute("id", idFor("note"))
    note->setAttribute("data-role", "suggestion-review-note")
    note->setAttribute("maxlength", Int.toString(SuggestionUi.maxNoteChars))
    note->setAttribute("autocomplete", "off")
    note->setAttribute("aria-describedby", idFor("note-error"))
    let noteError = makeChild("p", "")
    noteError->setAttribute("id", idFor("note-error"))
    noteError->setAttribute("role", "alert")
    [label, note, noteError]->Array.forEach(child => panel->appendChild(child))
    let picker = shelfSource->Option.map(shelf => makeArticlePicker(shelf, ~id=idFor("article")))
    picker->Option.forEach(picker => {
      row.stopPicker = picker.stop
      panel->appendChild(picker.element)
    })

    let submit = (decision: string, approvedArticleId: option<string>) => {
      let text = note->elementValue->String.trim
      let problem = SuggestionUi.noteProblem(text)
      noteError->setText(problem->Option.getOr(""))
      if problem == None {
        note->removeAttribute("aria-invalid")
        let _ = decide(
          row,
          {
            suggestionId,
            decision,
            reviewNote: ?(text == "" ? None : Some(text)),
            ?approvedArticleId,
          },
        )
      } else {
        note->setAttribute("aria-invalid", "true")
        focus(note)
      }
    }
    let _ = addButton(panel, "Approve suggestion", "suggestion-review-approve", () =>
      submit("approve", picker->Option.flatMap(picker => picker.chosen()))
    )
    let _ = addButton(panel, "Reject suggestion", "suggestion-review-reject", () =>
      submit("reject", None)
    )
    let openButton = ref(None)
    let setReviewing = (reviewing: bool) => {
      row.reviewing = reviewing
      openButton.contents->Option.forEach(button => setHidden(button, reviewing))
      setHidden(panel, !reviewing)
    }
    let _ = addButton(panel, "Decide later", "suggestion-review-later", () => {
      setReviewing(false)
      row.stopPicker()
      openButton.contents->Option.forEach(focus)
    })
    openButton :=
      Some(
        addButton(row.element, "Review this suggestion", "suggestion-review-open", () => {
          setReviewing(true)
          picker->Option.forEach(picker => picker.start())
          focus(note)
        }),
      )
    row.element->appendChild(panel)
  }

  let stopQueue = () => {
    pager.contents->Option.forEach(pager => pager.destroy())
    pager := None
  }
  let startQueue = () =>
    if pager.contents == None {
      let status = view.contents
      let queue = ReadingRoomDomain.makePager(
        ~subscribe=(cursor, onPage, onError) =>
          source.subscribeQueue(status, cursor, onPage, failure =>
            onError(SuggestionSource.failureCode(failure))
          ),
        ~key=(item: SuggestionSource.queueItem) => item.suggestionId,
        ~onChange=() => render(),
      )
      pager := Some(queue)
      queue.start()
    }

  viewSelect->addEventListener("change", _ => {
    let next = viewSelect->elementValue
    if next != view.contents && auth.contents == WorkOsSession.SignedIn {
      stopQueue()
      view := next
      showRows([])
      startQueue()
    }
  })
  retry->addEventListener("click", _ => pager.contents->Option.forEach(pager => pager.restart()))
  more->addEventListener("click", _ => pager.contents->Option.forEach(pager => pager.loadMore()))
  let stopAuth = subscribeAuth(status => {
    auth := status
    if status == WorkOsSession.SignedIn {
      startQueue()
    } else {
      stopQueue()
    }
    render()
  })

  {
    destroy: () => {
      stopAuth()
      stopQueue()
      clear()
    },
  }
}
