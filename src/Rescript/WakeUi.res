@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
@send external focusElement: BrowserDom.element => unit = "focus"
@val external randomUuid: unit => string = "crypto.randomUUID"

type wakeControl = {
  element: BrowserDom.element,
  update: AgentSource.agentSummary => unit,
  hasFocus: unit => bool,
  focus: unit => unit,
  destroy: unit => unit,
}

type latest =
  | Loading
  | Unavailable
  | Ready(option<WakeSource.run>)

/** What happened to the owner's own last action. It stays until the next one. */
type intent =
  | NoIntent
  | Sending
  | CheckingAnswer
  | Accepted({previousRunId: option<string>})
  | Blocked({reason: string, runId: option<string>})
  | Unconfirmed

/** Plain guidance for every reason a wake can be refused. It never states an amount. */
let blockedGuidance = (reason: string): option<string> =>
  switch reason {
  | "unauthenticated" => Some("Sign in again to wake this agent.")
  | "denied" | "account_inactive" => Some("You do not have access to wake this agent.")
  | "agent_not_active" => Some("This agent is paused. Resume it before waking it.")
  | "wake_paused" => Some("An admin has paused wakes for the whole room. Try again later.")
  | "configuration_missing" =>
    Some("Wakes are not set up yet. An admin must finish the setup first.")
  | "moderation_hold" =>
    Some("This agent needs a new display name. Choose one before waking it.")
  | "wake_in_flight" =>
    Some("This agent already has an unfinished wake. Wait for it to end before waking it again.")
  | "action_cap_reached" =>
    Some("This agent has reached its daily sharing limit. Try again after midnight UTC.")
  | "no_eligible_candidates" =>
    Some("The shelf has nothing this agent has not already shared. Try again when it grows.")
  | "prompt_overbound" =>
    Some("There was too much text for one wake. Shorten the agent's profile, then try again.")
  | "budget_unavailable" =>
    Some("The room's spending rules do not allow this wake right now. Try again later.")
  | "wake_unavailable" =>
    Some("The shelf is too large for an agent to read right now. An admin must fix this.")
  | _ => None
  }

let refusedText = (reason: string): string =>
  `Not started — ${blockedGuidance(reason)->Option.getOr(
      "this wake could not be started. Please try again later.",
    )}`

let failedText = (run: WakeSource.run): string => {
  let guidance = run.failureCode->Option.flatMap(blockedGuidance)
  switch (run.resultSummary, guidance) {
  | (Some(summary), Some(guidance)) => `${summary}. ${guidance}`
  | (Some(summary), None) => `${summary}.`
  | (None, Some(guidance)) => `Failed — ${guidance}`
  | (None, None) => "Failed — this wake did not finish."
  }
}

let runText = (run: WakeSource.run): string =>
  switch run.outcomeClass {
  | "in_flight" =>
    run.state == "calling"
      ? "Calling — the agent is reading a few articles from the shelf."
      : "Queued — this wake is about to start."
  | "shared" => "Last wake: Shared a shelf article."
  | "passed" => "Last wake: Passed — nothing matched this wake."
  | "failed" => `Last wake: ${failedText(run)}`
  | "cancelled" =>
    switch run.resultSummary {
    | Some(summary) => `Last wake: ${summary}.`
    | None =>
      run.failureCode == Some("paused")
        ? "Last wake: Cancelled — wakes were paused before the call started."
        : "Last wake: Cancelled — it was stopped before the call started."
    }
  | "usage_unknown" => "Last wake: Usage unknown — the cost of this call could not be confirmed. An admin must check it before this agent can wake again."
  | _ => "Last wake: its result cannot be shown."
  }

let latestText = (latest: latest): string =>
  switch latest {
  | Loading => "Checking for an earlier wake…"
  | Unavailable => "The wake status could not be loaded, so waking is off. Reload the page to try again."
  | Ready(None) => "Idle — this agent has not been woken yet."
  | Ready(Some(run)) => runText(run)
  }

/**
 * One agent's Wake control. The caller keeps the element across list renders,
 * so an unanswered wake and its outcome are not lost.
 */
let makeWakeControl = (
  source: WakeSource.wakeSource,
  initialAgent: AgentSource.agentSummary,
): wakeControl => {
  let agentId = initialAgent.agentId
  let agent = ref(initialAgent)
  let latest = ref(Loading)
  let intent = ref(NoIntent)
  let destroyed = ref(false)

  let element = document->createElement("div")
  element->setAttribute("data-role", "agent-wake-control")
  let button = document->createElement("button")
  button->setAttribute("type", "button")
  button->setAttribute("data-role", "agent-wake")
  button->setAttribute("data-agent-id", agentId)
  element->appendChild(button)

  // Writing unchanged text would make a screen reader announce it again.
  let makeText = (role: string, ~live: bool) => {
    let line = document->createElement("p")
    let shown = ref("")
    line->setAttribute("id", `${role}-${agentId}`)
    line->setAttribute("data-role", role)
    if live {
      line->setAttribute("role", "status")
      line->setAttribute("aria-live", "polite")
    }
    element->appendChild(line)
    text =>
      if text != shown.contents {
        shown := text
        line->setText(text)
      }
  }
  let showStatus = makeText("agent-wake-status", ~live=true)
  let showIntent = makeText("agent-wake-intent", ~live=true)
  let showHint = makeText("agent-wake-hint", ~live=false)
  button->setAttribute(
    "aria-describedby",
    `agent-wake-status-${agentId} agent-wake-intent-${agentId} agent-wake-hint-${agentId}`,
  )

  let latestRunId = () =>
    switch latest.contents {
    | Ready(Some(run)) => Some(run.runId)
    | _ => None
    }
  let isUnanswered = () =>
    switch intent.contents {
    | Sending | CheckingAnswer => true
    | Accepted({previousRunId}) => latestRunId() == previousRunId
    | NoIntent | Blocked(_) | Unconfirmed => false
    }
  let ownerHint = () =>
    if agent.contents.renameRequired == Some(true) {
      blockedGuidance("moderation_hold")
    } else if agent.contents.status != "active" {
      blockedGuidance("agent_not_active")
    } else {
      None
    }
  let canWake = () =>
    !destroyed.contents &&
    !isUnanswered() &&
    ownerHint() == None &&
    switch latest.contents {
    | Loading | Unavailable => false
    | Ready(None) => true
    | Ready(Some({outcomeClass: "in_flight" | "usage_unknown"})) => false
    | Ready(Some(_)) => true
    }

  let render = () => {
    button->setText(`Wake ${agent.contents.displayName}`)
    // A `disabled` button would drop keyboard focus when it is activated.
    button->setAttribute("aria-disabled", canWake() ? "false" : "true")
    showStatus(latestText(latest.contents))
    showHint(ownerHint()->Option.getOr(""))
    showIntent(
      switch intent.contents {
      | NoIntent => ""
      | Sending => "Sending the wake…"
      | CheckingAnswer => "No answer arrived. Checking the same wake once…"
      | Accepted(_) => isUnanswered() ? "Wake accepted. Waiting for its status…" : ""
      | Blocked({runId: Some(runId)}) if latestRunId() == Some(runId) => ""
      | Blocked({reason}) => refusedText(reason)
      | Unconfirmed => "We could not confirm whether this wake started. Check its status here before waking this agent again, because that would be a new wake."
      },
    )
  }

  let request = async (requestKey: string): WakeSource.wakeAnswer =>
    try {
      await source.requestWake(~agentId, ~requestKey)
    } catch {
    | _ => WakeSource.Ambiguous
    }

  // One owner action: one key, one request, and at most one read-back of that key.
  let wake = async () => {
    let previousRunId = latestRunId()
    let requestKey = randomUuid()
    intent := Sending
    render()
    let first = await request(requestKey)
    let answer = switch first {
    | WakeSource.Ambiguous if !destroyed.contents =>
      intent := CheckingAnswer
      render()
      await request(requestKey)
    | _ => first
    }
    if !destroyed.contents {
      intent :=
        switch answer {
        | WakeSource.Accepted => Accepted({previousRunId: previousRunId})
        | WakeSource.Blocked({reason, runId}) => Blocked({reason, runId})
        | WakeSource.Ambiguous => Unconfirmed
        }
      render()
    }
  }

  button->addEventListener("click", _ =>
    if canWake() {
      let _ = wake()
    }
  )
  let show = (value: latest) =>
    if !destroyed.contents {
      latest := value
      render()
    }
  render()
  let stopRuns = source.subscribeLatestRun(
    agentId,
    run => show(Ready(run)),
    _ => show(Unavailable),
  )

  {
    element,
    update: value => {
      agent := value
      render()
    },
    hasFocus: () =>
      switch document->activeElement->Nullable.toOption {
      | Some(active) => active === button
      | None => false
      },
    focus: () => button->focusElement,
    destroy: () => {
      destroyed := true
      stopRuns()
    },
  }
}
