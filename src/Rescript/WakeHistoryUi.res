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
@send external focusElement: BrowserDom.element => unit = "focus"

type row = {
  element: BrowserDom.element,
  show: WakeHistorySource.run => unit,
}

type usageView =
  | UsageLoading
  | UsageFailed(string)
  | UsageReady(WakeHistorySource.usage)

let dayMs = 86_400_000.0
/** Allows for a browser clock that runs slightly ahead of the server's. */
let periodChangeSlackMs = 60_000.0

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

let hasFocus = (element: BrowserDom.element): bool =>
  document->activeElement->Nullable.toOption->Option.mapOr(false, active => element->contains(active))

/** Hiding a focused button would drop focus, so it moves to `next` first. */
let hideButton = (button: BrowserDom.element, hidden: bool, ~next: BrowserDom.element) => {
  if hidden && hasFocus(button) {
    next->focusElement
  }
  setHidden(button, hidden)
}

/** Writing unchanged text would make a screen reader announce it again. */
let textWriter = (element: BrowserDom.element): (string => unit) => {
  let shown = ref("")
  text =>
    if text != shown.contents {
      shown := text
      element->setText(text)
    }
}

/**
 * The exact amount, from integers only. `minorUnitScale` is the number of minor
 * units in one major unit; any scale but a power of ten has no decimal form.
 */
let amountText = (~units: float, ~currency: string, ~minorUnitScale: float): string => {
  let scaleText = Float.toString(minorUnitScale)
  if units < 0.0 || !(/^10*$/->RegExp.test(scaleText)) {
    "Amount cannot be shown"
  } else {
    let remainder = units % minorUnitScale
    let whole = Float.toString((units - remainder) / minorUnitScale)
    let digits = String.length(scaleText) - 1
    let decimals =
      digits == 0
        ? ""
        : Float.toString(remainder)
          ->String.padStart(digits, "0")
          ->String.replaceRegExp(/0+$/, "")
          ->String.padEnd(Math.Int.min(digits, 2), "0")
    `${whole}${decimals == "" ? "" : "."}${decimals} ${String.toUpperCase(currency)}`
  }
}

let periodText = (periodKey: string): string =>
  String.length(periodKey) == 7
    ? `Usage for the month ${periodKey} (UTC)`
    : `Usage for ${periodKey} (UTC)`

/** Newest first, as the server orders runs. `newer` wins for a run in both. */
let mergeRuns = (
  older: array<WakeHistorySource.run>,
  newer: array<WakeHistorySource.run>,
): array<WakeHistorySource.run> =>
  Array.concat(newer, older)
  ->ReadingRoomDomain.dedupeBy(run => run.runId)
  ->Array.toSorted((left, right) =>
    left.createdAt == right.createdAt
      ? String.compare(right.runId, left.runId)
      : Float.compare(right.createdAt, left.createdAt)
  )

let triggerText = (trigger: string): string =>
  switch trigger {
  | "owner" => "You woke this agent."
  | "scheduled" => "Scheduled wake."
  | _ => ""
  }

let makeRow = (run: WakeHistorySource.run, ~onOpenPost: string => unit): row => {
  let element = document->createElement("li")
  element->setAttribute("data-run-id", run.runId)
  element->setAttribute("tabindex", "-1")
  let time = ReportReviewUi.dateText(run.createdAt)
  let timeElement = makeChild("time", time)
  timeElement->setAttribute("datetime", Date.fromTime(run.createdAt)->Date.toISOString)
  let outcome = document->createElement("p")
  let cost = document->createElement("p")
  cost->setAttribute("data-role", "agent-run-cost")
  let trigger = makeChild("p", triggerText(run.trigger))
  trigger->setAttribute("data-role", "agent-run-trigger")
  let openPost = document->createElement("button")
  openPost->setAttribute("type", "button")
  openPost->setAttribute("data-role", "agent-run-post")
  element->appendChild(timeElement)
  element->appendChild(trigger)
  element->appendChild(outcome)
  element->appendChild(cost)
  element->appendChild(openPost)

  let postId = ref(None)
  openPost->addEventListener("click", _ => postId.contents->Option.forEach(onOpenPost))
  let showOutcome = textWriter(outcome)
  let showCost = textWriter(cost)
  let showOpenPost = textWriter(openPost)
  {
    element,
    show: run => {
      postId := run.postId
      showOutcome(WakeUi.outcomeText((run :> WakeSource.run)))
      let costText = switch (run.actualUnits, run.currency, run.minorUnitScale) {
      | (Some(units), Some(currency), Some(minorUnitScale)) =>
        `Cost: ${amountText(~units, ~currency, ~minorUnitScale)}`
      | _ => ""
      }
      showCost(costText)
      setHidden(cost, costText == "")
      showOpenPost(
        run.actionKind == Some("comment")
          ? `Open the post commented on ${time}`
          : `Open the post shared ${time}`,
      )
      setHidden(openPost, run.postId == None)
    },
  }
}

/**
 * One agent's run history and usage, read only while the owner has them open.
 * The caller keeps the element across list renders.
 */
let makeWakeHistory = (
  source: WakeHistorySource.wakeHistorySource,
  initialAgent: AgentSource.agentSummary,
  ~onOpenPost: string => unit,
): WakeUi.agentControl => {
  let agentId = initialAgent.agentId
  let element = document->createElement("div")
  element->setAttribute("data-role", "agent-wake-history")
  let panelId = `agent-wake-history-${agentId}`
  let toggle = document->createElement("button")
  toggle->setAttribute("type", "button")
  toggle->setAttribute("data-role", "agent-history-toggle")
  toggle->setAttribute("aria-expanded", "false")
  toggle->setAttribute("aria-controls", panelId)
  let showName = textWriter(toggle)
  let panel = document->createElement("div")
  panel->setAttribute("id", panelId)
  setHidden(panel, true)
  element->appendChild(toggle)
  element->appendChild(panel)

  let makeStatus = (role: string) => {
    let status = document->createElement("p")
    status->setAttribute("data-role", role)
    status->setAttribute("role", "status")
    status->setAttribute("aria-live", "polite")
    panel->appendChild(status)
    textWriter(status)
  }
  let makeButton = (label: string, ~role: string) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    setHidden(button, true)
    button
  }

  let usageHeading = makeChild("h4", "Usage")
  usageHeading->setAttribute("tabindex", "-1")
  panel->appendChild(usageHeading)
  let showUsageStatus = makeStatus("agent-usage-status")
  let amounts = document->createElement("dl")
  amounts->setAttribute("data-role", "agent-usage-amounts")
  let makeAmount = (label: string) => {
    let value = document->createElement("dd")
    amounts->appendChild(makeChild("dt", label))
    amounts->appendChild(value)
    textWriter(value)
  }
  let showHeld = makeAmount("Held for unfinished wakes")
  let showSettled = makeAmount("Settled")
  let showLimit = makeAmount("Limit for this agent")
  setHidden(amounts, true)
  panel->appendChild(amounts)
  let usageRetry = makeButton("Retry usage", ~role="agent-usage-retry")
  panel->appendChild(usageRetry)

  let historyHeading = makeChild("h4", "Wake history")
  historyHeading->setAttribute("id", `${panelId}-heading`)
  historyHeading->setAttribute("tabindex", "-1")
  panel->appendChild(historyHeading)
  let showHistoryStatus = makeStatus("agent-history-status")
  let list = document->createElement("ol")
  list->setAttribute("aria-labelledby", `${panelId}-heading`)
  panel->appendChild(list)
  let more = makeButton("Load older wakes", ~role="agent-history-more")
  let historyRetry = makeButton("Retry wake history", ~role="agent-history-retry")
  panel->appendChild(more)
  panel->appendChild(historyRetry)

  let pager: ref<option<ReadingRoomDomain.pager<WakeHistorySource.run>>> = ref(None)
  let rows: Map.t<string, row> = Map.make()
  let settledRuns: ref<array<WakeHistorySource.run>> = ref([])
  // The oldest run shown when the owner asked for older ones.
  let loadingAfter: ref<option<string>> = ref(None)

  let showRuns = (runs: array<WakeHistorySource.run>) => {
    let lostFocus = ref(false)
    rows
    ->Map.entries
    ->Array.fromIterator
    ->Array.forEach(((runId, row)) =>
      if !(runs->Array.some(run => run.runId == runId)) {
        lostFocus := lostFocus.contents || hasFocus(row.element)
        row.element->remove
        let _ = rows->Map.delete(runId)
      }
    )
    runs->Array.forEachWithIndex((run, index) => {
      let row = switch rows->Map.get(run.runId) {
      | Some(row) => row
      | None =>
        let row = makeRow(run, ~onOpenPost)
        rows->Map.set(run.runId, row)
        row
      }
      row.show(run)
      // Rows already in place are not moved, because moving one drops its focus.
      let current = list->children->Array.get(index)
      if current !== Some(row.element) {
        list->insertBefore(row.element, current->Null.fromOption)
      }
    })
    if lostFocus.contents {
      historyHeading->focusElement
    }
  }

  // Runs are only ever added, so a run that a new one pushed off the loaded
  // pages is still valid. Pages with no known run may leave a gap below them,
  // and an empty first page means the rows are no longer this viewer's.
  let currentRuns = (current: ReadingRoomDomain.pager<WakeHistorySource.run>) => {
    let items = current.items()
    if current.failureCode()->Option.mapOr(false, WakeHistorySource.losesAccess) {
      settledRuns := []
      []
    } else if current.isPending() || current.hasFailed() {
      mergeRuns(settledRuns.contents, items)
    } else {
      let isKnown = (item: WakeHistorySource.run) =>
        settledRuns.contents->Array.some(run => run.runId == item.runId)
      settledRuns := (items->Array.some(isKnown) ? mergeRuns(settledRuns.contents, items) : items)
      settledRuns.contents
    }
  }

  let renderHistory = () =>
    switch pager.contents {
    | None => ()
    | Some(current) =>
      let runs = currentRuns(current)
      let lastRunId = runs->Array.at(-1)->Option.map(run => run.runId)
      let anchor = loadingAfter.contents
      if (
        anchor != None &&
        anchor == lastRunId &&
        !current.isPending() &&
        !current.hasFailed() &&
        current.canLoadMore()
      ) {
        // That page held only rows already shown.
        current.loadMore()
      } else {
        showRuns(runs)
        if !current.isPending() {
          loadingAfter := None
        }
        let count = Array.length(runs)
        let failed = current.hasFailed()
        let denied = current.failureCode()->Option.mapOr(false, WakeHistorySource.losesAccess)
        showHistoryStatus(
          if denied {
            "You do not have access to this wake history."
          } else if failed {
            count == 0
              ? "The wake history could not be loaded."
              : "Some wakes could not be loaded. The wakes below may be out of date."
          } else if loadingAfter.contents != None {
            "Loading older wakes…"
          } else if count == 0 {
            current.isPending() ? "Loading the wake history…" : "This agent has not been woken yet."
          } else {
            `Showing ${Int.toString(count)} ${count == 1 ? "wake" : "wakes"}.`
          },
        )
        historyRetry->hideButton(!failed || denied, ~next=historyHeading)
        // A `disabled` button would drop keyboard focus while a page loads.
        more->setAttribute("aria-disabled", current.canLoadMore() ? "false" : "true")
        // A live page shift is pending only briefly, so the button stays for it.
        if !current.isPending() {
          let firstNew =
            anchor
            ->Option.map(anchor => runs->Array.findIndex(run => run.runId == anchor) + 1)
            ->Option.flatMap(index => runs[index])
            ->Option.flatMap(run => rows->Map.get(run.runId))
          more->hideButton(
            !current.canLoadMore(),
            ~next=if failed && !denied {
              historyRetry
            } else {
              firstNew->Option.mapOr(historyHeading, row => row.element)
            },
          )
        }
      }
    }

  let stopUsage: ref<ReadingRoomDomain.unsubscribe> = ref(() => ())
  let periodTimer = ref(None)
  let clearPeriodTimer = () => {
    periodTimer.contents->Option.forEach(timer => clearTimeout(timer))
    periodTimer := None
  }
  let rec showUsage = (view: usageView) => {
    clearPeriodTimer()
    showUsageStatus(
      switch view {
      | UsageLoading => "Loading usage…"
      | UsageFailed(code) if WakeHistorySource.losesAccess(code) =>
        "You do not have access to this usage."
      | UsageFailed(_) => "Usage could not be loaded."
      | UsageReady(NotConfigured(_)) => "Usage is not available until an admin finishes the wake setup."
      | UsageReady(Available({periodKey})) => periodText(periodKey)
      },
    )
    let (held, settled, limit) = switch view {
    | UsageReady(Available({
        reservedUnits,
        settledUnits,
        perAgentHardLimitUnits,
        currency,
        minorUnitScale,
      })) =>
      let amount = units => amountText(~units, ~currency, ~minorUnitScale)
      (amount(reservedUnits), amount(settledUnits), amount(perAgentHardLimitUnits))
    | _ => ("", "", "")
    }
    showHeld(held)
    showSettled(settled)
    showLimit(limit)
    setHidden(amounts, limit == "")
    usageRetry->hideButton(
      switch view {
      | UsageFailed(code) => WakeHistorySource.losesAccess(code)
      | _ => true
      },
      ~next=usageHeading,
    )
    switch view {
    | UsageReady(Available(_)) =>
      // The server does not re-run this read when only the date changes.
      let untilNextDay = dayMs - Date.now() % dayMs
      periodTimer :=
        Some(setTimeout(() => openUsage(), Float.toInt(untilNextDay + periodChangeSlackMs)))
    | _ => ()
    }
  }
  and openUsage = () => {
    stopUsage.contents()
    stopUsage :=
      source.subscribeUsage(
        agentId,
        usage => showUsage(UsageReady(usage)),
        code => showUsage(UsageFailed(code)),
      )
  }

  let close = () => {
    pager.contents->Option.forEach(current => current.destroy())
    pager := None
    stopUsage.contents()
    stopUsage := () => ()
    clearPeriodTimer()
    loadingAfter := None
    settledRuns := []
    rows->Map.clear
    list->setText("")
    showUsage(UsageLoading)
    showHistoryStatus("")
    setHidden(panel, true)
    toggle->setAttribute("aria-expanded", "false")
  }
  let open_ = () => {
    setHidden(panel, false)
    toggle->setAttribute("aria-expanded", "true")
    let current = ReadingRoomDomain.makePager(
      ~subscribe=(cursor, onPage, onError) => source.subscribeRuns(agentId, cursor, onPage, onError),
      ~key=(run: WakeHistorySource.run) => run.runId,
      ~onChange=() => renderHistory(),
    )
    pager := Some(current)
    current.start()
    showUsage(UsageLoading)
    openUsage()
  }

  toggle->addEventListener("click", _ => pager.contents == None ? open_() : close())
  more->addEventListener("click", _ =>
    switch pager.contents {
    | Some(current) if loadingAfter.contents == None && current.canLoadMore() =>
      loadingAfter := settledRuns.contents->Array.at(-1)->Option.map(run => run.runId)
      current.loadMore()
    | _ => ()
    }
  )
  historyRetry->addEventListener("click", _ => {
    historyHeading->focusElement
    pager.contents->Option.forEach(current => current.restart())
  })
  usageRetry->addEventListener("click", _ => {
    usageHeading->focusElement
    showUsage(UsageLoading)
    openUsage()
  })

  let update = (agent: AgentSource.agentSummary) =>
    showName(`Wake history and usage for ${agent.displayName}`)
  update(initialAgent)
  {element, update, destroy: close}
}
