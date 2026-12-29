@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external insertBefore: (
  BrowserDom.element,
  BrowserDom.element,
  Null.t<BrowserDom.element>,
) => unit = "insertBefore"
@get external children: BrowserDom.element => array<BrowserDom.element> = "children"
@send external remove: BrowserDom.element => unit = "remove"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
@get external elementValue: BrowserDom.element => string = "value"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@send external focusElement: BrowserDom.element => unit = "focus"

let makeChild = WakeHistoryUi.makeChild
let setHidden = WakeHistoryUi.setHidden
let hasFocus = WakeHistoryUi.hasFocus
let dateText = ReportReviewUi.dateText

type runQueueHandle = {destroy: unit => unit}

type kind = Recover | Settle | Release

type decision =
  | MarkUnknown({note: string})
  | SettleAt({units: float, note: string})
  | ReleaseHold({note: string})

type mode =
  | Idle
  | Editing(kind)
  | Confirming(kind, decision)

type row = {
  element: BrowserDom.element,
  mutable run: RunQueueSource.run,
  mutable mode: mode,
  mutable working: bool,
  /** The state in which a decision here ended, until the queue shows the next. */
  mutable decidedState: option<string>,
  /** Sent, but neither an answer nor the saved state has shown it. */
  mutable unconfirmed: option<decision>,
  mutable update: RunQueueSource.run => unit,
  mutable setWorking: bool => unit,
  mutable setMode: mode => unit,
  mutable showStatus: string => unit,
}

let stateOptions = [
  ("usage_unknown", "Cost unknown, needs a decision"),
  ("calling", "Calling the model"),
  ("claimed", "Preparing"),
  ("reserved", "Cost held, model not called yet"),
  ("succeeded", "Shared or commented"),
  ("passed", "Passed"),
  ("failed", "Failed"),
  ("cancelled", "Cancelled"),
]
let triggerOptions = [
  ("", "Every wake"),
  ("owner", "Woken by the owner"),
  ("scheduled", "Woken by the schedule"),
]
let labelOf = (options, value) =>
  options->Array.find(((name, _)) => name == value)->Option.mapOr(value, ((_, label)) => label)

/** Stored reasons are short codes such as `stale_call`. */
let codeText = (code: string): string => code->String.replaceAll("_", " ")

let unitsText = (units: float, reservation: RunQueueSource.reservation): string => {
  let {currency, minorUnitScale} = reservation
  `${WakeHistoryUi.amountText(~units, ~currency, ~minorUnitScale)} (${Float.toString(units)} units)`
}

let agentText = (run: RunQueueSource.run): string =>
  run.agentDisplayName->Option.getOr(`Agent with reference ${run.agentId}`)

let runText = (run: RunQueueSource.run): string => `${agentText(run)}, ${dateText(run.createdAt)}`

let actionText = (
  {action, at}: RunQueueSource.resolutionAction,
  reservation: RunQueueSource.reservation,
): string => {
  let what = switch action {
  | "recovered" => "marked its cost as unknown"
  | "settled" =>
    reservation.actualUnits->Option.mapOr("settled it", units =>
      `settled it at ${unitsText(units, reservation)}`
    )
  | _ => "released its hold"
  }
  `An administrator ${what} on ${dateText(at)}`
}

/** Where a run stands now, naming the last administrator decision if any. */
let currentText = (run: RunQueueSource.run): string => {
  let reservation = run.reservation->Null.toOption
  switch reservation->Option.flatMap(({resolutionActions}) => resolutionActions->Array.at(-1)) {
  | Some(action) =>
    `${reservation->Option.mapOr("", reservation => actionText(action, reservation))}.`
  | None => `Its state is now: ${labelOf(stateOptions, run.state)}.`
  }
}

let holdText = (reservation: RunQueueSource.reservation): string => {
  let held = unitsText(reservation.reservedUnits, reservation)
  switch reservation.state {
  | "held" => `Held: ${held}`
  | "unknown" => `Held until an administrator decides: ${held}`
  | "released" => `Released without a cost: ${held}`
  | _ => `Was held: ${held}`
  }
}

let detailLines = (run: RunQueueSource.run, ~now: float): array<string> => {
  let line = (value, text) => value->Option.mapOr([], value => [text(value)])
  let reservation = run.reservation->Null.toOption
  let ofReservation = read => reservation->Option.mapOr([], read)
  [
    [`State: ${labelOf(stateOptions, run.state)}`],
    [`Started by: ${labelOf(triggerOptions, run.trigger)}`],
    line(run.resultSummary, summary => `Result: ${summary}`),
    line(run.failureCode, code => `Failure: ${codeText(code)}`),
    line(run.resolutionNote, code => `Detail: ${codeText(code)}`),
    line(run.callingStartedAt, at => `Model called: ${dateText(at)}`),
    line(run.finishedAt, at => `Finished: ${dateText(at)}`),
    ofReservation(reservation => [holdText(reservation)]),
    ofReservation(reservation =>
      line(reservation.actualUnits, units => `Settled cost: ${unitsText(units, reservation)}`)
    ),
    ofReservation(reservation =>
      line(reservation.overspendUnits, units =>
        `Cost beyond the held amount: ${unitsText(units, reservation)}`
      )
    ),
    ofReservation(reservation =>
      line(reservation.reportedActualUnits, units =>
        `Late report from the provider: ${unitsText(
            units,
            reservation,
          )}. This is evidence only and is never entered for you.`
      )
    ),
    ofReservation(reservation =>
      reservation.resolutionActions->Array.map(action =>
        `${actionText(action, reservation)} (administrator reference ${action.adminSubjectId}).`
      )
    ),
    ofReservation(reservation =>
      line(reservation.resolutionNote, notes =>
        `Notes: ${notes->String.split("\n")->Array.map(codeText)->Array.join(" / ")}`
      )
    ),
    run.reservationConflict
      ? ["The run and its cost record disagree, so no decision can be made here."]
      : [],
    line(run.recoverableAt->Option.filter(at => at > now), at =>
      `This call may still finish. If it does not, you can mark its cost as unknown after ${dateText(
          at,
        )}.`
    ),
    [`Agent reference: ${run.agentId}`],
    [`Run reference: ${run.runId}`],
  ]->Array.flat
}

/** Only what the server would accept from this run as it was last read. */
let availableKinds = (run: RunQueueSource.run, ~now: float): array<kind> =>
  if run.reservationConflict {
    []
  } else {
    switch (run.state, run.recoverableAt, run.reservation) {
    | ("calling", Some(at), _) if at <= now => [Recover]
    | ("usage_unknown", _, Value({state: "unknown"})) => [Settle, Release]
    | _ => []
    }
  }

/** Whether the saved run carries this very decision. */
let showsDecision = (run: RunQueueSource.run, decision: decision): bool =>
  run.reservation
  ->Null.toOption
  ->Option.mapOr(false, ({resolutionActions, ?resolutionNote, ?actualUnits}) => {
    let has = (name, note) =>
      resolutionActions->Array.some(({action}) => action == name) &&
        resolutionNote->Option.mapOr(false, notes => notes->String.split("\n")->Array.includes(note))
    switch decision {
    | MarkUnknown({note}) => has("recovered", note)
    | SettleAt({units, note}) => has("settled", note) && actualUnits == Some(units)
    | ReleaseHold({note}) => has("released", note)
    }
  })

let questionText = (decision: decision, reservation: RunQueueSource.reservation): string => {
  let held = unitsText(reservation.reservedUnits, reservation)
  switch decision {
  | MarkUnknown({note}) =>
    `Mark the cost of this call as unknown? The held ${held} stays held until an administrator settles or releases it. The model is not called again. Your note: ${note}`
  | SettleAt({units, note}) =>
    `Settle this call at ${unitsText(units, reservation)}? This replaces the held ${held} and closes the run.${units >
      reservation.reservedUnits
        ? " It is more than the held amount, so it may freeze an account."
        : ""} This cannot be undone. Your note: ${note}`
  | ReleaseHold({note}) =>
    `Release the held ${held}? No cost is recorded for this call, and the run is closed. This cannot be undone. Your note: ${note}`
  }
}

let savedText = (
  decision: decision,
  reservation: RunQueueSource.reservation,
  result: option<RunQueueSource.reconciled>,
): string =>
  switch decision {
  | MarkUnknown(_) => "Its cost is now marked as unknown. Choose that state above to settle or release it."
  | ReleaseHold(_) => "The hold was released and the run is closed."
  | SettleAt({units}) =>
    let beyondHold =
      result
      ->Option.flatMap(result => result.overspendUnits)
      ->Option.mapOr("", units => ` That is ${unitsText(units, reservation)} beyond the held amount.`)
    let frozen =
      result->Option.flatMap(result => result.breachedAccountIds)->Option.mapOr(0, Array.length)
    `Settled at ${unitsText(units, reservation)}, and the run is closed.${beyondHold}${frozen == 0
        ? ""
        : ` ${Int.toString(frozen)} ${frozen == 1
              ? "account is"
              : "accounts are"} frozen. See the model controls.`}`
  }

let rejectedText = (code: string): string =>
  switch code {
  | "unauthenticated" => "Not saved. Sign in again to decide."
  | "denied" | "account_inactive" => "Not saved. Only administrators can decide."
  | "recovery_invalid" => "Not saved. The server did not accept this yet. The call may still finish, so try again shortly."
  | "reconciliation_invalid" => "Not saved. The server did not accept this decision. Check the amount and the note."
  | _ => "Not saved. The decision could not be made."
  }

/** Newest first, as the server orders runs. */
let isNewerOrSame = (left: RunQueueSource.run, right: RunQueueSource.run): bool =>
  left.createdAt == right.createdAt
    ? String.compare(left.runId, right.runId) >= 0.0
    : left.createdAt > right.createdAt

/** Mount the admin run queue. The server authorizes every read and decision. */
let mountRunQueue = (
  root: BrowserDom.element,
  source: RunQueueSource.runQueueSource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
): runQueueHandle => {
  root->setText("")
  let section = document->createElement("section")
  section->setAttribute("class", "run-queue")
  section->setAttribute("aria-labelledby", "run-queue-heading")
  let heading = makeChild("h2", "Model runs")
  heading->setAttribute("id", "run-queue-heading")
  heading->setAttribute("tabindex", "-1")
  section->appendChild(heading)

  let addButton = (parent, label, role, onClick) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    button->addEventListener("click", _ => onClick())
    parent->appendChild(button)
    button
  }
  let filters = document->createElement("div")
  let addFilter = (name, label, options, onInput) => {
    let id = `run-queue-${name}`
    let labelElement = makeChild("label", label)
    labelElement->setAttribute("for", id)
    let select = document->createElement("select")
    select->setAttribute("id", id)
    options->Array.forEach(((value, label)) => {
      let option = makeChild("option", label)
      option->setAttribute("value", value)
      select->appendChild(option)
    })
    select->addEventListener("input", _ => onInput())
    filters->appendChild(labelElement)
    filters->appendChild(select)
    select
  }
  let restartQueue = ref(() => ())
  let stateFilter = addFilter("state", "Show runs that are", stateOptions, () =>
    restartQueue.contents()
  )
  stateFilter->setValue("usage_unknown")
  let triggerFilter = addFilter("trigger", "Started by", triggerOptions, () =>
    restartQueue.contents()
  )
  triggerFilter->setValue("")
  section->appendChild(filters)

  let statusLine = document->createElement("p")
  statusLine->setAttribute("data-role", "run-queue-status")
  statusLine->setAttribute("role", "status")
  statusLine->setAttribute("aria-live", "polite")
  section->appendChild(statusLine)
  let showQueueStatus = WakeHistoryUi.textWriter(statusLine)

  // Results stay here because a decided run leaves the list.
  let results = document->createElement("div")
  results->setAttribute("class", "run-queue-results")
  results->setAttribute("data-role", "run-queue-results")
  results->setAttribute("role", "log")
  results->setAttribute("aria-live", "polite")
  results->setAttribute("aria-label", "Results of your decisions, newest first")
  // It can scroll, so the keyboard must be able to reach it.
  results->setAttribute("tabindex", "0")
  setHidden(results, true)
  section->appendChild(results)
  let addResult = (run, text) => {
    setHidden(results, false)
    results->insertBefore(
      makeChild("p", `${runText(run)}: ${text}`),
      results->children->Array.get(0)->Null.fromOption,
    )
  }

  let list = document->createElement("ol")
  list->setAttribute("aria-label", "Model runs, newest first")

  let pager: ref<option<ReadingRoomDomain.pager<RunQueueSource.run>>> = ref(None)
  let auth = ref(WorkOsSession.SignedOut)
  let rows: ref<array<row>> = ref([])
  // A run being decided keeps its row even if the filters hide it meanwhile.
  let workingRows: ref<array<row>> = ref([])
  // An answer from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)
  let recoveryTimer = ref(None)
  let clearRecoveryTimer = () => {
    recoveryTimer.contents->Option.forEach(timer => clearTimeout(timer))
    recoveryTimer := None
  }

  let retry = addButton(section, "Retry loading runs", "run-queue-retry", () => {
    heading->focusElement
    pager.contents->Option.forEach(pager => pager.restart())
  })
  section->appendChild(list)
  let more = addButton(section, "Load older runs", "run-queue-more", () =>
    pager.contents->Option.forEach(pager => pager.loadMore())
  )

  // Rows stay mounted, so a live frame cannot disturb an entry or confirmation.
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
      let destination = following == None ? next->Array.at(-1) : following
      destination->Option.mapOr(heading, row => row.element)->focusElement
    }
  }

  let clearQueue = () => {
    generation := generation.contents + 1
    workingRows := []
    clearRecoveryTimer()
    results->setText("")
    setHidden(results, true)
    showRows([])
  }

  // Say what became of a run that changed before its open decision was sent.
  let reportChange = async (row: row) => {
    let started = generation.contents
    let found = await source.readRun(row.run.runId)
    if started == generation.contents {
      addResult(
        row.run,
        switch (found, row.unconfirmed) {
        | (Some(Value(run)), Some(decision)) if showsDecision(run, decision) =>
          `The saved state now shows your decision. ${currentText(run)}`
        | (Some(Value(run)), _) if run.state != row.run.state =>
          `This run changed while you were deciding. ${currentText(run)}`
        | _ => "This run left the list while you were deciding. Its present state could not be read."
        },
      )
    }
  }

  let rec render = () => {
    let signedIn = auth.contents == WorkOsSession.SignedIn
    let failure = pager.contents->Option.flatMap(pager => pager.failureCode())
    let denied = failure->Option.mapOr(false, WakeHistorySource.losesAccess)
    let failed = signedIn && !denied && failure != None
    let loading = pager.contents->Option.mapOr(false, pager => pager.isLoading())
    let canLoadMore =
      signedIn && !denied && pager.contents->Option.mapOr(false, pager => pager.canLoadMore())
    if !signedIn || denied {
      clearQueue()
    } else {
      switch pager.contents {
      | Some(pager) if !loading && !failed =>
        let items = pager.items()
        let isListed = (row: row) => items->Array.some(run => run.runId == row.run.runId)
        let last = items->Array.at(-1)
        // Newer runs can push a row past the loaded pages while it is decided.
        let isBelowPages = (row: row) =>
          canLoadMore && !(last->Option.mapOr(false, last => isNewerOrSame(row.run, last)))
        let (kept, dropped) = {
          let missing = rows.contents->Array.filter(row => !isListed(row))
          let isKept = (row: row) =>
            pager.isPending() || ((row.mode != Idle || row.working) && isBelowPages(row))
          (missing->Array.filter(isKept), missing->Array.filter(row => !isKept(row)))
        }
        let listed = items->Array.map(run => {
          let known =
            Array.concat(rows.contents, workingRows.contents)->Array.find(row =>
              row.run.runId == run.runId
            )
          let row = switch known {
          | Some(row) => row
          | None => makeRow(run)
          }
          row.update(run)
          row
        })
        showRows(
          Array.concat(listed, kept)->Array.toSorted((left, right) =>
            isNewerOrSame(left.run, right.run) ? -1.0 : 1.0
          ),
        )
        dropped->Array.forEach(row =>
          if row.mode != Idle && !row.working {
            let _ = reportChange(row)
          }
        )
      | _ => ()
      }
      scheduleRecovery()
    }

    let count = Array.length(rows.contents)
    showQueueStatus(
      switch auth.contents {
      | SignedOut => "Sign in as an administrator to see model runs."
      | Working => "Opening secure sign-in…"
      | Error => "Sign-in could not be completed. Sign in again to see model runs."
      | SignedIn if denied => "Only administrators can see model runs."
      | SignedIn if failed => "The runs could not be loaded. Any runs below may be out of date."
      | SignedIn if loading => "Loading runs…"
      | SignedIn if count == 0 => "No runs match these filters."
      | SignedIn =>
        `Showing ${Int.toString(count)} ${count == 1 ? "run" : "runs"}.${canLoadMore
            ? " Older ones are available."
            : ""}`
      },
    )
    section->setAttribute("aria-busy", loading ? "true" : "false")
    let hide = (element, hidden, ~next) => {
      if hidden && hasFocus(element) {
        next->focusElement
      }
      setHidden(element, hidden)
    }
    filters->hide(!signedIn || denied, ~next=heading)
    retry->hide(!failed, ~next=heading)
    more->hide(
      !canLoadMore,
      ~next=rows.contents->Array.at(-1)->Option.mapOr(heading, row => row.element),
    )
  }
  // Offer a recovery when its time comes, since no new frame arrives then.
  and scheduleRecovery = () => {
    clearRecoveryTimer()
    let now = Date.now()
    let next =
      rows.contents
      ->Array.filterMap(row => row.run.recoverableAt->Option.filter(at => at > now))
      ->Array.reduce(infinity, (left, right) => Math.min(left, right))
    if next != infinity {
      let delay = Math.min(next - now, WakeHistoryUi.dayMs)
      recoveryTimer :=
        Some(
          setTimeout(() => {
            rows.contents->Array.forEach(row => row.update(row.run))
            scheduleRecovery()
          }, Float.toInt(delay)),
        )
    }
  }
  // Send one confirmed decision once. A lost answer is read back, never resent.
  and decide = async (row: row, reservation: RunQueueSource.reservation, decision) => {
    let started = generation.contents
    let isCurrent = () => started == generation.contents
    let {run} = row
    let finish = (~isOver, text) =>
      if isCurrent() {
        workingRows := workingRows.contents->Array.filter(other => other !== row)
        row.setWorking(false)
        if isOver {
          row.decidedState = Some(run.state)
          row.unconfirmed = None
          row.setMode(Idle)
          row.update(row.run)
        }
        row.showStatus(text)
        addResult(run, text)
        render()
      }
    workingRows := Array.concat(workingRows.contents, [row])
    row.setWorking(true)
    row.showStatus("Saving the decision…")
    let {reservationId} = reservation
    let reconcile = async args =>
      switch await source.reconcile(args) {
      | Saved(result) => ModelControlsSource.Saved(savedText(decision, reservation, Some(result)))
      | Rejected(rejection) => Rejected(rejection)
      | Ambiguous => Ambiguous
      }
    let answer = switch decision {
    | MarkUnknown({note}) =>
      switch await source.recover({runId: run.runId, resolutionNote: note}) {
      | Saved(_) => ModelControlsSource.Saved(savedText(decision, reservation, None))
      | Rejected(rejection) => Rejected(rejection)
      | Ambiguous => Ambiguous
      }
    | SettleAt({units, note}) =>
      await reconcile({reservationId, decision: "settle", actualUnits: units, resolutionNote: note})
    | ReleaseHold({note}) =>
      await reconcile({reservationId, decision: "release", resolutionNote: note})
    }
    switch answer {
    | _ if !isCurrent() => ()
    | Saved(text) => finish(~isOver=true, text)
    | Rejected({code}) if WakeHistorySource.losesAccess(code) =>
      finish(~isOver=false, rejectedText(code))
    | Rejected({code}) =>
      switch await source.readRun(run.runId) {
      | Some(Value(found)) if showsDecision(found, decision) =>
        finish(~isOver=true, `This decision was already saved. ${currentText(found)}`)
      | Some(Value(found)) if found.state != run.state =>
        finish(~isOver=true, `Not saved. This run had already changed. ${currentText(found)}`)
      | _ => finish(~isOver=false, rejectedText(code))
      }
    | Ambiguous =>
      row.showStatus("No answer arrived. Checking the run once…")
      row.unconfirmed = Some(decision)
      switch await source.readRun(run.runId) {
      | Some(Value(found)) if showsDecision(found, decision) =>
        finish(~isOver=true, savedText(decision, reservation, None))
      | Some(Value(found)) if found.state != run.state =>
        finish(~isOver=true, `Your decision was not saved, because this run changed first. ${currentText(found)}`)
      | Some(Value(_)) =>
        finish(
          ~isOver=false,
          "We could not confirm this decision, and the saved state does not show it. It was not sent again.",
        )
      | _ =>
        finish(
          ~isOver=false,
          "We could not confirm whether this decision was saved. It was not sent again. Check the run before you try again.",
        )
      }
    }
  }
  and makeRow = (run: RunQueueSource.run): row => {
    let idFor = part => `run-queue-${part}-${run.runId}`
    let element = document->createElement("li")
    element->setAttribute("data-role", "run-queue-row")
    element->setAttribute("data-run-id", run.runId)
    element->setAttribute("tabindex", "-1")
    element->setAttribute("aria-labelledby", idFor("title"))
    let title = document->createElement("h3")
    title->setAttribute("id", idFor("title"))
    let showTitle = WakeHistoryUi.textWriter(title)
    let details = document->createElement("div")
    let status = document->createElement("p")
    status->setAttribute("data-role", "run-queue-row-status")
    let actions = document->createElement("div")
    let form = document->createElement("div")
    form->setAttribute("role", "group")
    form->setAttribute("aria-labelledby", idFor("form-title"))
    let confirmation = document->createElement("div")
    confirmation->setAttribute("class", "run-queue-confirm")
    confirmation->setAttribute("role", "group")
    confirmation->setAttribute("aria-labelledby", idFor("question"))
    ;[title, details, actions, form, confirmation, status]->Array.forEach(child =>
      element->appendChild(child)
    )

    let row = {
      element,
      run,
      mode: Idle,
      working: false,
      decidedState: None,
      unconfirmed: None,
      update: _ => (),
      setWorking: _ => (),
      setMode: _ => (),
      showStatus: WakeHistoryUi.textWriter(status),
    }
    let buttons = []
    let addRowButton = (parent, label, role, onClick) => {
      let button = addButton(parent, label, role, () =>
        if !row.working {
          onClick()
        }
      )
      button->setAttribute("aria-describedby", idFor("title"))
      buttons->Array.push(button)
      button
    }
    let openForm = kind => {
      row.showStatus("")
      row.setMode(Editing(kind))
    }
    let openRecover = addRowButton(actions, "Mark cost as unknown…", "run-queue-recover", () =>
      openForm(Recover)
    )
    let openSettle = addRowButton(actions, "Settle the cost…", "run-queue-settle", () =>
      openForm(Settle)
    )
    let openRelease = addRowButton(actions, "Release the hold…", "run-queue-release", () =>
      openForm(Release)
    )
    let openers = [(Recover, openRecover), (Settle, openSettle), (Release, openRelease)]

    let formTitle = document->createElement("p")
    formTitle->setAttribute("id", idFor("form-title"))
    form->appendChild(formTitle)
    let addField = (name, label, ~parts) => {
      let field = document->createElement("div")
      let labelElement = makeChild("label", label)
      labelElement->setAttribute("for", idFor(name))
      let input = document->createElement("input")
      input->setAttribute("type", "text")
      input->setAttribute("id", idFor(name))
      input->setAttribute("data-role", `run-queue-${name}`)
      input->setAttribute("autocomplete", "off")
      input->setAttribute("aria-required", "true")
      input->setAttribute(
        "aria-describedby",
        parts->Array.map(part => idFor(`${name}-${part}`))->Array.join(" "),
      )
      field->appendChild(labelElement)
      field->appendChild(input)
      let writers = parts->Array.map(part => {
        let line = document->createElement("p")
        line->setAttribute("id", idFor(`${name}-${part}`))
        line->setAttribute("data-role", `run-queue-${name}-${part}`)
        field->appendChild(line)
        WakeHistoryUi.textWriter(line)
      })
      form->appendChild(field)
      let write = (part, text) =>
        writers->Array.get(parts->Array.indexOf(part))->Option.forEach(write => write(text))
      let showProblem = problem => {
        write("problem", problem->Option.getOr(""))
        problem == None
          ? input->removeAttribute("aria-invalid")
          : input->setAttribute("aria-invalid", "true")
      }
      (field, input, write, showProblem)
    }
    let (unitsField, units, writeUnits, showUnitsProblem) = addField(
      "units",
      "Actual cost, in units",
      ~parts=["hint", "readout", "problem"],
    )
    units->setAttribute("inputmode", "numeric")
    units->addEventListener("input", _ =>
      writeUnits(
        "readout",
        switch (ModelControlsUi.parseWhole(ModelControlsUi.entryOf(units)), row.run.reservation) {
        | (Some(value), Value(reservation)) => `Equals ${unitsText(value, reservation)}.`
        | _ => ""
        },
      )
    )
    let (_, note, _, showNoteProblem) = addField(
      "note",
      "Decision note (required, seen only by administrators)",
      ~parts=["problem"],
    )
    note->setAttribute("maxlength", Int.toString(ReportReviewUi.maxResolutionNoteChars))

    let review = kind => {
      let entry = ModelControlsUi.entryOf(note)
      let noteProblem = ReportReviewUi.noteProblem(entry)
      let actual = ModelControlsUi.parseWhole(ModelControlsUi.entryOf(units))
      let needsUnits = kind == Settle && actual == None
      showNoteProblem(noteProblem)
      showUnitsProblem(needsUnits ? Some("Enter a whole number written in digits. Zero is allowed.") : None)
      switch (kind, noteProblem, actual) {
      | (Settle, _, None) => units->focusElement
      | (_, Some(_), _) => note->focusElement
      | (Settle, None, Some(units)) =>
        row.setMode(Confirming(kind, SettleAt({units, note: entry})))
      | (Release, None, _) => row.setMode(Confirming(kind, ReleaseHold({note: entry})))
      | (Recover, None, _) => row.setMode(Confirming(kind, MarkUnknown({note: entry})))
      }
    }
    let _ = addRowButton(form, "Review this decision", "run-queue-review", () =>
      switch row.mode {
      | Editing(kind) => review(kind)
      | _ => ()
      }
    )
    let _ = addRowButton(form, "Decide later", "run-queue-later", () => {
      let opener = switch row.mode {
      | Editing(kind) => openers->Array.find(((other, _)) => other == kind)
      | _ => None
      }
      row.setMode(Idle)
      opener->Option.mapOr(element, ((_, button)) => button)->focusElement
    })

    let question = document->createElement("p")
    question->setAttribute("id", idFor("question"))
    confirmation->appendChild(question)
    let confirm = addRowButton(confirmation, "", "run-queue-confirm", () =>
      switch (row.mode, row.run.reservation) {
      | (Confirming(_, decision), Value(reservation)) =>
        let _ = decide(row, reservation, decision)
      | _ => ()
      }
    )
    let back = addRowButton(confirmation, "Go back", "run-queue-back", () =>
      switch row.mode {
      | Confirming(kind, _) => row.setMode(Editing(kind))
      | _ => ()
      }
    )

    row.setWorking = working => {
      row.working = working
      // `disabled` would drop keyboard focus while a request is running.
      buttons->Array.forEach(button =>
        button->setAttribute("aria-disabled", working ? "true" : "false")
      )
    }
    row.setMode = mode => {
      let hadFocus = hasFocus(element)
      row.mode = mode
      setHidden(actions, mode != Idle)
      let isEditing = switch mode {
      | Editing(_) => true
      | _ => false
      }
      setHidden(form, !isEditing)
      let isConfirming = switch mode {
      | Confirming(_) => true
      | _ => false
      }
      setHidden(confirmation, !isConfirming)
      switch mode {
      | Idle =>
        if hadFocus {
          element->focusElement
        }
      | Editing(kind) =>
        formTitle->setText(
          switch kind {
          | Recover => "Mark the cost of this call as unknown"
          | Settle => "Settle the cost of this call"
          | Release => "Release the hold without a cost"
          },
        )
        setHidden(unitsField, kind != Settle)
        (kind == Settle ? units : note)->focusElement
      | Confirming(kind, decision) =>
        row.run.reservation->Null.forEach(reservation =>
          question->setText(questionText(decision, reservation))
        )
        confirm->setText(
          switch kind {
          | Recover => "Yes, mark as unknown"
          | Settle => "Yes, settle"
          | Release => "Yes, release"
          },
        )
        // Start on the safe choice so a repeated key press decides nothing.
        back->focusElement
      }
    }
    let shownLines = ref([])
    row.update = run => {
      row.run = run
      let now = Date.now()
      showTitle(runText(run))
      let lines = detailLines(run, ~now)
      if lines != shownLines.contents {
        shownLines := lines
        details->setText("")
        lines->Array.forEach(line => details->appendChild(makeChild("p", line)))
      }
      run.reservation->Null.forEach(({currency, minorUnitScale}) =>
        writeUnits(
          "hint",
          `Use the cost you checked with the provider. ${Float.toString(
              minorUnitScale,
            )} units make 1 ${String.toUpperCase(currency)}.`,
        )
      )
      let kinds = row.decidedState == Some(run.state) ? [] : availableKinds(run, ~now)
      openers->Array.forEach(((kind, button)) =>
        WakeHistoryUi.hideButton(button, !(kinds->Array.includes(kind)), ~next=element)
      )
      switch row.mode {
      | (Editing(kind) | Confirming(kind, _)) if !row.working && !(kinds->Array.includes(kind)) =>
        row.setMode(Idle)
        row.showStatus("This decision is no longer possible for this run.")
      | _ => ()
      }
    }
    row.setMode(Idle)
    row
  }

  let stopQueue = () => {
    pager.contents->Option.forEach(pager => pager.destroy())
    pager := None
  }
  let startQueue = () => {
    let filter: RunQueueSource.filter = {
      state: stateFilter->elementValue,
      trigger: ?switch triggerFilter->elementValue {
      | "" => None
      | trigger => Some(trigger)
      },
    }
    let queue = ReadingRoomDomain.makePager(
      ~subscribe=(cursor, onPage, onError) => source.subscribeRuns(filter, cursor, onPage, onError),
      ~key=(run: RunQueueSource.run) => run.runId,
      ~onChange=() => render(),
    )
    pager := Some(queue)
    queue.start()
  }
  restartQueue := (() =>
      if auth.contents == SignedIn {
        stopQueue()
        showRows([])
        startQueue()
      })

  root->appendChild(section)
  let stopAuth = subscribeAuth(status => {
    auth := status
    if status != SignedIn {
      stopQueue()
    } else if pager.contents == None {
      startQueue()
    }
    render()
  })

  {
    destroy: () => {
      stopAuth()
      stopQueue()
      clearQueue()
    },
  }
}
