@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
@get external elementValue: BrowserDom.element => string = "value"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@get external isChecked: BrowserDom.element => bool = "checked"
@set external setChecked: (BrowserDom.element, bool) => unit = "checked"
@send external focusElement: BrowserDom.element => unit = "focus"

let unitMs = AbusePolicyUi.unitMs

type access =
  | Loading
  | Failed
  | NoAccess
  | Ready(SchedulingSource.schedule)

/** The server's longest slow-down. The shortest is a community setting only it checks. */
let maxWaitDays = 90.0

let waitProblem = `Enter a wait of up to ${Float.toString(maxWaitDays)} days, or leave it empty for no extra wait.`

let durationText = (ms: float): string => {
  let minutes = Math.ceil(ms /. unitMs("minutes"))
  [
    (Math.floor(minutes /. 1440.0), "day"),
    (Math.floor(minutes % 1440.0 /. 60.0), "hour"),
    (minutes % 60.0, "minute"),
  ]
  ->Array.filter(((count, _)) => count > 0.0)
  ->Array.map(((count, noun)) => `${Float.toString(count)} ${noun}${count == 1.0 ? "" : "s"}`)
  ->Array.join(" ")
}

/** An empty entry means no slow-down. `Error` means the entry is not a usable wait. */
let parseWait = (text: string, unitName: string): result<option<float>, unit> =>
  if text == "" {
    Ok(None)
  } else if /^\d+(\.\d+)?$/->RegExp.test(text) {
    let ms =
      Float.fromString(text)->Option.map(amount =>
        Math.round(amount *. unitMs(unitName))
      )
    switch ms {
    | Some(ms) if ms > 0.0 && ms <= maxWaitDays *. unitMs("days") => Ok(Some(ms))
    | _ => Error()
    }
  } else {
    Error()
  }

let stateText = (access: access): string =>
  switch access {
  | Loading => "Loading the schedule…"
  | Failed => "The schedule could not be loaded. Reload the page to try again."
  | NoAccess => "You do not have access to this schedule."
  | Ready({pacingConfigured: false, enabled}) =>
    `Scheduled waking is inactive — pacing is not configured by admins.${enabled
        ? " Your choice to take part is saved."
        : ""}`
  | Ready({enabled: true}) => "Scheduled waking is on."
  | Ready({enabled: false}) => "Scheduled waking is off. This agent wakes only when you wake it."
  }

let waitText = (access: access): string =>
  switch access {
  | Ready({effectiveCooldownMs, ?ownerCooldownMs}) =>
    let wait = `This agent waits at least ${durationText(effectiveCooldownMs)} after it shares, comments, or has a scheduled wake before the next scheduled wake.`
    switch ownerCooldownMs {
    | Some(own) if own < effectiveCooldownMs =>
      `${wait} Your saved wait of ${durationText(own)} is shorter than the community's, so the community's applies.`
    | _ => wait
    }
  | _ => ""
  }

let nextText = (access: access): string =>
  switch access {
  | Ready({enabled: true, pacingConfigured: true, ?nextEligibleAt}) =>
    switch nextEligibleAt {
    | Some(time) =>
      `Earliest possible scheduled wake: ${ReportReviewUi.dateText(time)}. This is not a promise that it will wake then.`
    | None => "This agent has not shared, commented, or had a scheduled wake yet, so it has no wait to finish. This is not a promise that it will wake soon."
    }
  | _ => ""
  }

let rejectedText = (code: string): string =>
  switch code {
  | "pacing_unconfigured" => "Not saved — admins have not configured pacing. Until they do, you can only turn scheduled waking off."
  | "slowdown_invalid" => `Not saved — the extra wait must be at least the community's shortest wait and at most ${Float.toString(
        maxWaitDays,
      )} days. Enter a longer wait, or leave it empty.`
  | "unauthenticated" => "Not saved — sign in again to change this schedule."
  | "denied" | "account_inactive" | "agent_deleted" => "Not saved — you do not have access to change this schedule."
  | _ => "Not saved — the schedule could not be changed. Please try again."
  }

let choiceOf = (schedule: SchedulingSource.schedule): SchedulingSource.choice => {
  enabled: schedule.enabled,
  cooldownMs: ?schedule.ownerCooldownMs,
}

let sameChoice = (left: SchedulingSource.choice, right: SchedulingSource.choice): bool =>
  left.enabled == right.enabled && left.cooldownMs == right.cooldownMs

/**
 * One agent's scheduling state and controls. The caller keeps the element
 * across list renders, so an unsaved entry is not lost.
 */
let makeScheduling = (
  source: SchedulingSource.schedulingSource,
  initialAgent: AgentSource.agentSummary,
): WakeUi.agentControl => {
  let agentId = initialAgent.agentId
  let idOf = name => `agent-schedule-${name}-${agentId}`
  let element = document->createElement("div")
  element->setAttribute("data-role", "agent-scheduling")
  element->setAttribute("role", "group")
  element->setAttribute("aria-labelledby", idOf("heading"))
  let heading = document->createElement("h4")
  heading->setAttribute("id", idOf("heading"))
  heading->setAttribute("tabindex", "-1")
  element->appendChild(heading)
  let showName = WakeHistoryUi.textWriter(heading)

  let makeText = (parent, name, ~live) => {
    let line = document->createElement("p")
    line->setAttribute("id", idOf(name))
    line->setAttribute("data-role", `agent-schedule-${name}`)
    if live {
      line->setAttribute("role", "status")
      line->setAttribute("aria-live", "polite")
    }
    parent->appendChild(line)
    WakeHistoryUi.textWriter(line)
  }
  let showState = makeText(element, "state", ~live=true)
  let showWait = makeText(element, "wait", ~live=false)
  let showNext = makeText(element, "next", ~live=false)

  let form = document->createElement("div")
  let addControl = (tag, label, name, ~describedBy) => {
    let row = document->createElement("div")
    row->setAttribute("class", "agent-profile-field")
    let labelElement = WakeHistoryUi.makeChild("label", label)
    labelElement->setAttribute("for", idOf(name))
    let control = document->createElement(tag)
    control->setAttribute("id", idOf(name))
    control->setAttribute("data-role", `agent-schedule-${name}`)
    control->setAttribute("aria-describedby", describedBy)
    row->appendChild(labelElement)
    row->appendChild(control)
    form->appendChild(row)
    control
  }
  let limitId = idOf("limit")
  let enabled = addControl(
    "input",
    "Let this agent wake on a schedule",
    "enabled",
    ~describedBy=limitId,
  )
  enabled->setAttribute("type", "checkbox")
  let waitDescription = `${limitId} ${idOf("problem")}`
  let wait = addControl("input", "Extra wait (optional)", "amount", ~describedBy=waitDescription)
  wait->setAttribute("type", "text")
  wait->setAttribute("inputmode", "decimal")
  wait->setAttribute("autocomplete", "off")
  let unitSelect = addControl(
    "select",
    "Unit of the extra wait",
    "unit",
    ~describedBy=waitDescription,
  )
  [("minutes", "Minutes"), ("hours", "Hours"), ("days", "Days")]->Array.forEach(((
    value,
    label,
  )) => {
    let option = WakeHistoryUi.makeChild("option", label)
    option->setAttribute("value", value)
    unitSelect->appendChild(option)
  })
  let writeProblem = makeText(form, "problem", ~live=false)
  let showLimit = makeText(form, "limit", ~live=false)
  showLimit(
    "You can only slow this agent down. A wait shorter than the community's is not accepted, and an empty wait uses the community's.",
  )
  element->appendChild(form)
  let showOutcome = makeText(element, "outcome", ~live=true)
  let showProblem = (problem: string) => {
    writeProblem(problem)
    if problem == "" {
      wait->removeAttribute("aria-invalid")
    } else {
      wait->setAttribute("aria-invalid", "true")
    }
  }

  let access = ref(Loading)
  // A live frame must not replace a field the owner has changed.
  let enabledEdited = ref(false)
  let waitEdited = ref(false)
  let edits = ref(0)
  let working = ref(false)
  // The save nobody confirmed, with the edit count it was sent at.
  let unconfirmed: ref<option<(SchedulingSource.choice, int)>> = ref(None)
  // A result from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)

  let isEdited = () => enabledEdited.contents || waitEdited.contents
  let savedChoice = (): SchedulingSource.choice =>
    switch access.contents {
    | Ready(schedule) => choiceOf(schedule)
    | _ => {enabled: false}
    }
  let fill = () => {
    let saved = savedChoice()
    if !enabledEdited.contents {
      enabled->setChecked(saved.enabled)
    }
    if !waitEdited.contents {
      let (text, unitName) = switch saved.cooldownMs {
      | Some(ms) =>
        let unitName = AbusePolicyUi.unitFor(ms)
        (Float.toString(ms /. unitMs(unitName)), unitName)
      | None => ("", "hours")
      }
      wait->setValue(text)
      unitSelect->setValue(unitName)
      showProblem("")
    }
  }
  let resetEntry = () => {
    enabledEdited := false
    waitEdited := false
    unconfirmed := None
    fill()
  }
  let render = () => {
    showState(stateText(access.contents))
    showWait(waitText(access.contents))
    showNext(nextText(access.contents))
    let hidden = switch access.contents {
    | Ready({pacingConfigured, enabled}) => !pacingConfigured && !enabled && !isEdited()
    | _ => true
    }
    if hidden && WakeHistoryUi.hasFocus(form) {
      heading->focusElement
    }
    WakeHistoryUi.setHidden(form, hidden)
  }

  enabled->addEventListener("input", _ => {
    enabledEdited := true
    edits := edits.contents + 1
  })
  [wait, unitSelect]->Array.forEach(control =>
    control->addEventListener("input", _ => {
      waitEdited := true
      edits := edits.contents + 1
    })
  )

  let buttons: ref<array<BrowserDom.element>> = ref([])
  let setWorking = (value: bool) => {
    working := value
    // `disabled` would drop keyboard focus while a request is running.
    buttons.contents->Array.forEach(button =>
      button->setAttribute("aria-disabled", value ? "true" : "false")
    )
  }

  let settle = (choice: SchedulingSource.choice, sentAt: int) => {
    unconfirmed := None
    switch access.contents {
    | Ready(schedule) =>
      access :=
        Ready({...schedule, enabled: choice.enabled, ownerCooldownMs: ?choice.cooldownMs})
    | _ => ()
    }
    if sentAt == edits.contents {
      resetEntry()
      showOutcome("Schedule saved.")
    } else {
      showOutcome("Schedule saved. Your later changes are not saved yet.")
    }
    render()
  }

  // One owner action sends one save. A lost answer is only ever read back.
  let send = async (choice: SchedulingSource.choice) => {
    let started = generation.contents
    let sentAt = edits.contents
    let isCurrent = () => started == generation.contents
    unconfirmed := None
    setWorking(true)
    showProblem("")
    showOutcome("Saving the schedule…")
    switch await source.saveSchedule(agentId, choice) {
    | _ if !isCurrent() => ()
    | Saved(saved) =>
      setWorking(false)
      settle(saved, sentAt)
    | Rejected(code) =>
      setWorking(false)
      if code == "slowdown_invalid" {
        showProblem("This wait was not accepted.")
      }
      showOutcome(rejectedText(code))
    | Ambiguous =>
      showOutcome("No answer arrived. Checking the saved schedule once…")
      let current = await source.readSchedule(agentId)
      if isCurrent() {
        setWorking(false)
        switch current {
        | Some(schedule) if sameChoice(choiceOf(schedule), choice) => settle(choice, sentAt)
        | Some(_) =>
          unconfirmed := Some((choice, sentAt))
          showOutcome(
            "We could not confirm this change, and the saved schedule does not show it. Your entry is still here.",
          )
        | None =>
          unconfirmed := Some((choice, sentAt))
          showOutcome(
            "We could not confirm whether this change was saved. Your entry is still here. Check the schedule above before you save again.",
          )
        }
      }
    }
  }
  let save = () => {
    let saved = savedChoice()
    // An unchanged wait goes back exactly as stored, because a save replaces both.
    let entry = waitEdited.contents
      ? parseWait(wait->elementValue->String.trim, unitSelect->elementValue)
      : Ok(saved.cooldownMs)
    switch entry {
    | Ok(cooldownMs) =>
      let _ = send({enabled: enabled->isChecked, ?cooldownMs})
    | Error() =>
      showProblem(waitProblem)
      showOutcome("Nothing was saved. Correct the marked field.")
      wait->focusElement
    }
  }
  let addButton = (label, role, onClick) => {
    let button = WakeHistoryUi.makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    button->setAttribute("aria-describedby", idOf("heading"))
    button->addEventListener("click", _ =>
      if !working.contents {
        onClick()
      }
    )
    form->appendChild(button)
    button
  }
  buttons := [
      addButton("Save schedule", "agent-schedule-save", save),
      addButton("Discard changes", "agent-schedule-discard", () => {
        resetEntry()
        showOutcome("Your unsaved changes were discarded.")
        render()
      }),
    ]

  let update = (agent: AgentSource.agentSummary) =>
    showName(`Scheduled waking for ${agent.displayName}`)
  update(initialAgent)
  fill()
  render()

  let show = (schedule: SchedulingSource.schedule) => {
    let previous = switch access.contents {
    | Ready(schedule) => Some(choiceOf(schedule))
    | _ => None
    }
    let next = choiceOf(schedule)
    access := Ready(schedule)
    fill()
    render()
    switch unconfirmed.contents {
    | Some((sent, sentAt)) if sameChoice(sent, next) => settle(sent, sentAt)
    | _ =>
      let changed = previous->Option.mapOr(false, previous => !sameChoice(previous, next))
      if changed && isEdited() && !working.contents {
        showOutcome(
          "The saved schedule changed while you were editing. Saving will replace it; discard your changes to see it.",
        )
      }
    }
  }
  let clear = (next: access) => {
    generation := generation.contents + 1
    access := next
    setWorking(false)
    resetEntry()
    showOutcome("")
    render()
  }
  let stop = source.subscribeSchedule(
    agentId,
    frame =>
      switch frame {
      | Some(schedule) => show(schedule)
      | None => clear(NoAccess)
      },
    code =>
      if !WakeHistorySource.losesAccess(code) {
        access := Failed
        render()
      },
  )

  {
    element,
    update,
    destroy: () => {
      stop()
      clear(Loading)
    },
  }
}
