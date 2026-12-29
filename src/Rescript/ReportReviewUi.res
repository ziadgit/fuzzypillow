@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external insertBefore: (
  BrowserDom.element,
  BrowserDom.element,
  Null.t<BrowserDom.element>,
) => unit = "insertBefore"
@get external children: BrowserDom.element => array<BrowserDom.element> = "children"
@send external contains: (BrowserDom.element, BrowserDom.element) => bool = "contains"
@send external remove: BrowserDom.element => unit = "remove"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
@get external elementValue: BrowserDom.element => string = "value"
type focusOptions = {preventScroll: bool}
@send external focusElement: (BrowserDom.element, focusOptions) => unit = "focus"

type reportReviewHandle = {destroy: unit => unit}

type row = {
  report: ModerationSource.reportItem,
  element: BrowserDom.element,
  mutable buttons: array<BrowserDom.element>,
  mutable working: bool,
  mutable reviewing: bool,
}

/** Matches the server's `MAX_RESOLUTION_NOTE_CHARS`. */
let maxResolutionNoteChars = 500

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

let focus = (element: BrowserDom.element) => element->focusElement({preventScroll: true})

let hasFocus = (element: BrowserDom.element): bool =>
  switch document->activeElement->Nullable.toOption {
  | Some(active) => element === active || element->contains(active)
  | None => false
  }

let setWorking = (row: row, working: bool) => {
  row.working = working
  // `disabled` would drop keyboard focus while a request is running.
  row.buttons->Array.forEach(button =>
    working
      ? button->setAttribute("aria-disabled", "true")
      : button->removeAttribute("aria-disabled")
  )
}

let targetNoun = (report: ModerationSource.reportItem): string =>
  report.targetType == "post" ? "post" : "comment"

let reasonText = (reason: string): string =>
  switch reason {
  | "spam" => "Spam"
  | "misattributed" => "Wrong attribution"
  | "broken_link" => "Broken link"
  | _ => "Something else"
  }

let dateText = (createdAt: float): string => {
  let iso = Date.fromTime(createdAt)->Date.toISOString
  `${iso->String.slice(~start=0, ~end=10)} ${iso->String.slice(~start=11, ~end=16)} UTC`
}

/** The server rejects the same notes; this only explains why beforehand. */
let noteProblem = (note: string): option<string> =>
  if note == "" {
    Some("Write a short note explaining the decision.")
  } else if String.length(note) > maxResolutionNoteChars {
    Some(`The note can contain at most ${Int.toString(maxResolutionNoteChars)} characters.`)
  } else if /[\p{Cc}\p{Cf}]/u->RegExp.test(note) {
    Some("Use plain text on one line, without line breaks or hidden characters.")
  } else {
    None
  }

let closedMessage = (
  report: ModerationSource.reportItem,
  decision: ModerationSource.disposition,
  value: option<ModerationSource.reviewResult>,
): string => {
  let noun = targetNoun(report)
  let action = value->Option.flatMap(value => value.action)
  switch (decision, action) {
  | (Dismiss, _) => "Report dismissed."
  | (DeleteTarget, Some({state: "already_deleted", promptCopies: "cleared"})) =>
    `Report closed. The ${noun} had already been deleted.`
  | (DeleteTarget, Some({promptCopies: "cleared"})) => `Report closed. The ${noun} was deleted.`
  | (DeleteTarget, _) =>
    `Report closed. The ${noun} is no longer shown, but erasing its stored copies is not finished. Choose “${ErasureResume.buttonLabel}” to continue.`
  | (RequireRename, Some({state: "already_held"})) =>
    "Report closed. The agent was already required to change its name."
  | (RequireRename, _) => "Report closed. The agent is now required to change its name."
  }
}

let failureMessage = (
  decision: ModerationSource.disposition,
  failure: option<ModerationSource.moderationFailure>,
): string =>
  switch (failure, decision) {
  | (Some({kind: ReportAlreadyReviewed}), _) =>
    "That report was already closed. No further change was made."
  | (Some({kind: Unauthenticated}), _) => "Sign in again to review reports."
  | (Some({kind: Denied | AccountInactive}), _) => "Only administrators can review reports."
  | (Some({kind: NetworkError}), _) =>
    "We could not confirm that the decision was saved. It is safe to try again."
  | (Some({kind: DispositionInvalid}), RequireRename) =>
    "The report is still open. A new name can be required only for content from an existing agent."
  | (Some({kind: TargetNotAvailable}), _) =>
    "The report is still open. The report or its content could not be found."
  | _ => "The decision could not be saved. Please try again."
  }

/**
 * Mount the admin queue of pending reports. The server authorizes every read.
 * `onOpenTarget` also receives the action that returns focus to the report, and
 * `onAccessLost` runs whenever this reader may no longer see any report.
 */
let mountReportReview = (
  root: BrowserDom.element,
  source: ModerationSource.moderationSource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
  ~onOpenTarget: (ModerationSource.reportItem, unit => unit) => unit,
  ~onAccessLost: unit => unit,
): reportReviewHandle => {
  root->setText("")
  let section = document->createElement("section")
  section->setAttribute("class", "report-review")
  section->setAttribute("aria-labelledby", "report-review-heading")
  let heading = makeChild("h2", "Reports")
  heading->setAttribute("id", "report-review-heading")
  heading->setAttribute("tabindex", "-1")
  let makeStatus = (role: string) => {
    let status = makeChild("p", "")
    status->setAttribute("data-role", role)
    status->setAttribute("role", "status")
    status->setAttribute("aria-live", "polite")
    status
  }
  let queueStatus = makeStatus("report-queue-status")
  let outcome = makeStatus("report-outcome")
  outcome->setAttribute("class", "report-outcome")
  let unfinished = ErasureResume.make(
    ~role="report-resume",
    ~status=outcome,
    ~fallbackFocus=heading,
  )
  let stopUnfinished = unfinished->ErasureResume.follow(source, Moderated)
  let error = makeChild("p", "Reports could not be loaded. Try again.")
  error->setAttribute("role", "alert")
  setHidden(error, true)
  let retry = makeChild("button", "Retry loading reports")
  retry->setAttribute("type", "button")
  retry->setAttribute("data-role", "report-retry")
  setHidden(retry, true)
  let list = document->createElement("ol")
  list->setAttribute("aria-label", "Pending reports, oldest first")
  let more = makeChild("button", "Load more reports")
  more->setAttribute("type", "button")
  more->setAttribute("data-role", "report-load-more")
  setHidden(more, true)
  [heading, queueStatus, outcome, unfinished.button, error, retry, list, more]->Array.forEach(child =>
    section->appendChild(child)
  )
  root->appendChild(section)

  let pager: ref<option<ReadingRoomDomain.pager<ModerationSource.reportItem>>> = ref(None)
  let auth = ref(WorkOsSession.SignedOut)
  let rows: ref<array<row>> = ref([])
  // Closed here already, though the live queue may still list them.
  let closed: ref<array<string>> = ref([])
  // A result from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)
  let queueText = ref("")

  let setQueueStatus = (text: string) =>
    // Rewriting the same text would announce it again.
    if queueText.contents != text {
      queueText := text
      queueStatus->setText(text)
    }

  // Rows stay mounted, so a live frame cannot disturb a note or confirmation.
  let showRows = (next: array<row>) => {
    let previous = rows.contents
    let isKept = (row: row) => next->Array.includes(row)
    let focusedIndex = previous->Array.findIndex(row => !isKept(row) && hasFocus(row.element))
    rows := next
    previous->Array.forEach(row =>
      if !isKept(row) {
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
      let following = previous->Array.slice(~start=focusedIndex)->Array.find(isKept)
      let destination = switch following {
      | Some(row) => Some(row)
      | None => next->Array.at(-1)
      }
      focus(destination->Option.mapOr(heading, row => row.element))
    }
  }

  let clearQueue = () => {
    generation := generation.contents + 1
    closed := []
    outcome->setText("")
    unfinished.clear()
    showRows([])
    onAccessLost()
  }

  let rec render = () => {
    let signedIn = auth.contents == WorkOsSession.SignedIn
    let failure = pager.contents->Option.flatMap(pager => pager.failureCode())
    let denied = switch failure {
    | Some("unauthenticated" | "denied" | "account_inactive") => true
    | _ => false
    }
    let failed = signedIn && !denied && failure != None
    let loading = switch pager.contents {
    | Some(pager) => pager.isLoading()
    | None => false
    }
    if !signedIn || denied {
      clearQueue()
    } else {
      let reports = switch pager.contents {
      // Until the queue answers again, a retry must not drop unsent notes.
      | Some(pager) if !loading && !failed => pager.items()
      | _ => rows.contents->Array.map(row => row.report)
      }
      let next =
        reports
        ->Array.filter(report => !(closed.contents->Array.includes(report.reportId)))
        ->Array.map(report =>
          switch rows.contents->Array.find(row => row.report.reportId == report.reportId) {
          | Some(row) => row
          | None => makeRow(report)
          }
        )
      let interrupted = rows.contents->Array.some(row =>
        row.reviewing &&
        !row.working &&
        !(closed.contents->Array.includes(row.report.reportId)) &&
        !(next->Array.includes(row))
      )
      showRows(next)
      if interrupted {
        outcome->setText("The report you were reviewing is no longer waiting in this list.")
      }
    }

    let count = Array.length(rows.contents)
    let canLoadMore =
      signedIn && !denied && pager.contents->Option.mapOr(false, pager => pager.canLoadMore())
    setQueueStatus(
      switch auth.contents {
      | SignedOut => "Sign in as an administrator to review reports."
      | Working => "Opening secure sign-in…"
      | Error => "Sign-in could not be completed. Sign in again to review reports."
      | SignedIn if denied => "Only administrators can review reports."
      | SignedIn if failed => "Reports unavailable"
      | SignedIn if loading => "Loading reports…"
      | SignedIn if count == 0 && !canLoadMore => "No reports are waiting."
      | SignedIn =>
        let shown = `${Int.toString(count)} ${count == 1 ? "report" : "reports"}`
        canLoadMore ? `${shown} shown. More are waiting.` : `${shown} waiting.`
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
  and decide = async (row: row, decision: ModerationSource.disposition, note: string) => {
    let started = generation.contents
    let erasure = switch decision {
    | DeleteTarget => ModerationSource.reportTarget(row.report)
    | Dismiss | RequireRename => None
    }
    row->setWorking(true)
    erasure->Option.forEach(target => unfinished.hold(ErasureResume.targetKey(target)))
    outcome->setText("Saving the decision…")
    let result = await source.reviewReport(row.report, decision, note)
    if started == generation.contents {
      row->setWorking(false)
      let isClosed = switch result {
      | {ok: true} | {failure: {kind: ReportAlreadyReviewed}} => true
      | _ => false
      }
      if isClosed {
        closed := Array.concat(closed.contents, [row.report.reportId])
      }
      switch (result, erasure) {
      | ({ok: true, value: {action: {promptCopies: "pending"}}}, Some(target)) =>
        unfinished.add(ErasureResume.targetKey(target), () => source.moderateDelete(target))
      | _ => ()
      }
      erasure->Option.forEach(target => unfinished.release(ErasureResume.targetKey(target)))
      outcome->setText(
        if result.ok {
          closedMessage(row.report, decision, result.value)
        } else if !isClosed && !(rows.contents->Array.includes(row)) {
          "That report is no longer waiting, but we could not confirm how it was closed."
        } else {
          failureMessage(decision, result.failure)
        },
      )
      render()
    }
  }
  and makeRow = (report: ModerationSource.reportItem): row => {
    let noun = targetNoun(report)
    let idFor = (part: string) => `report-${part}-${report.reportId}`
    let element = document->createElement("li")
    element->setAttribute("id", idFor("row"))
    element->setAttribute("data-role", "report-row")
    element->setAttribute("tabindex", "-1")
    element->setAttribute("aria-labelledby", idFor("title"))

    let title = makeChild("h3", `Reported ${noun}: ${reasonText(report.reason)}`)
    title->setAttribute("id", idFor("title"))
    element->appendChild(title)
    switch report.note {
    | Some(note) =>
      element->appendChild(makeChild("p", `Reader's note: ${note}`))
    | None => ()
    }
    let addDetail = (label, value) => element->appendChild(makeChild("p", `${label}: ${value}`))
    addDetail("Reported", dateText(report.createdAt))
    addDetail("Reporter reference", report.reporterReference)
    addDetail("Post reference", report.postId)
    switch report.commentId {
    | Some(commentId) => addDetail("Comment reference", commentId)
    | None => ()
    }

    let row = {report, element, buttons: [], working: false, reviewing: false}
    let addButton = (parent, label, role, onClick) => {
      let button = makeChild("button", label)
      button->setAttribute("type", "button")
      button->setAttribute("data-role", role)
      button->setAttribute("aria-describedby", idFor("title"))
      button->addEventListener("click", _ =>
        if !row.working {
          onClick(button)
        }
      )
      row.buttons = Array.concat(row.buttons, [button])
      parent->appendChild(button)
      button
    }

    let panel = document->createElement("div")
    setHidden(panel, true)
    let label = makeChild("label", "Decision note (required, seen only by administrators)")
    label->setAttribute("for", idFor("note"))
    let note = document->createElement("input")
    note->setAttribute("type", "text")
    note->setAttribute("id", idFor("note"))
    note->setAttribute("data-role", "report-note")
    note->setAttribute("maxlength", Int.toString(maxResolutionNoteChars))
    note->setAttribute("autocomplete", "off")
    note->setAttribute("aria-required", "true")
    note->setAttribute("aria-describedby", idFor("note-error"))
    let noteError = makeChild("p", "")
    noteError->setAttribute("id", idFor("note-error"))
    noteError->setAttribute("data-role", "report-note-error")
    let choices = document->createElement("div")
    let confirmation = document->createElement("div")
    confirmation->setAttribute("class", "report-confirm")
    confirmation->setAttribute("role", "group")
    confirmation->setAttribute("aria-labelledby", idFor("question"))
    setHidden(confirmation, true)
    let question = makeChild("p", "")
    question->setAttribute("id", idFor("question"))
    confirmation->appendChild(question)
    [label, note, noteError, choices, confirmation]->Array.forEach(child =>
      panel->appendChild(child)
    )

    let withNote = (proceed: string => unit) => {
      let text = note->elementValue->String.trim
      switch noteProblem(text) {
      | Some(problem) =>
        noteError->setText(problem)
        note->setAttribute("aria-invalid", "true")
        focus(note)
      | None =>
        noteError->setText("")
        note->removeAttribute("aria-invalid")
        proceed(text)
      }
    }
    let confirming: ref<ModerationSource.disposition> = ref(ModerationSource.DeleteTarget)
    let returnFocus = ref(note)
    let confirm = addButton(confirmation, "", "report-confirm", _ =>
      withNote(text => {
        let _ = decide(row, confirming.contents, text)
      })
    )
    let cancel = addButton(confirmation, "Go back", "report-cancel", _ => {
      setHidden(confirmation, true)
      setHidden(choices, false)
      focus(returnFocus.contents)
    })
    let askToConfirm = (decision, trigger, ~prompt, ~confirmLabel) => {
      confirming := decision
      returnFocus := trigger
      question->setText(prompt)
      confirm->setText(confirmLabel)
      setHidden(choices, true)
      setHidden(confirmation, false)
      // Start on the safe choice so a repeated key press decides nothing.
      focus(cancel)
    }

    let _ = addButton(choices, "Dismiss report", "report-dismiss", _ =>
      withNote(text => {
        let _ = decide(row, Dismiss, text)
      })
    )
    let _ = addButton(choices, `Delete ${noun}…`, "report-delete", trigger =>
      withNote(_ =>
        askToConfirm(
          DeleteTarget,
          trigger,
          ~prompt=`Delete this ${noun} for everyone and close the report? This cannot be undone.`,
          ~confirmLabel=`Yes, delete ${noun}`,
        )
      )
    )
    let _ = addButton(choices, "Require new agent name…", "report-rename", trigger =>
      withNote(_ =>
        askToConfirm(
          RequireRename,
          trigger,
          ~prompt=`Require the agent behind this ${noun} to change its name and close the report? This works only for content written by an agent.`,
          ~confirmLabel="Yes, require new name",
        )
      )
    )

    let _ = addButton(element, `Open reported ${noun}`, "report-view", viewButton =>
      onOpenTarget(report, () => {
        // The report may have been closed while its content was open.
        let destination = rows.contents->Array.includes(row) ? viewButton : heading
        destination->focusElement({preventScroll: false})
      })
    )
    let openReview = addButton(element, "Review this report", "report-open", openButton => {
      row.reviewing = true
      setHidden(openButton, true)
      setHidden(panel, false)
      focus(note)
    })
    let _ = addButton(choices, "Decide later", "report-later", _ => {
      row.reviewing = false
      setHidden(panel, true)
      setHidden(openReview, false)
      focus(openReview)
    })
    element->appendChild(panel)
    row
  }

  let startQueue = () =>
    if pager.contents == None {
      let queue = ReadingRoomDomain.makePager(
        ~subscribe=(cursor, onPage, onError) =>
          source.subscribeReportQueue(cursor, onPage, failure => onError(failure.code)),
        ~key=(report: ModerationSource.reportItem) => report.reportId,
        ~onChange=() => render(),
      )
      pager := Some(queue)
      queue.start()
    }
  let stopQueue = () => {
    pager.contents->Option.forEach(pager => pager.destroy())
    pager := None
  }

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
      stopUnfinished()
      clearQueue()
    },
  }
}
