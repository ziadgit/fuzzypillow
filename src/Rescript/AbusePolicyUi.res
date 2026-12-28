@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external contains: (BrowserDom.element, BrowserDom.element) => bool = "contains"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
@get external elementValue: BrowserDom.element => string = "value"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@send external focus: BrowserDom.element => unit = "focus"

type abusePolicyHandle = {destroy: unit => unit}

type access =
  | Loading
  | Ready
  | Failed
  | NoAccess

/** These bounds match the server's validation; none of them is a limit in use. */
let maxAgentCount = 100.
let maxActionCount = 10_000.
let minWindowMs = 60_000.
let maxWindowMs = 2_592_000_000.

let unitMs = (unitName: string): float =>
  switch unitName {
  | "days" => 86_400_000.
  | "hours" => 3_600_000.
  | _ => 60_000.
  }

let unitFor = (windowMs: float): string =>
  switch ["days", "hours"]->Array.find(name => windowMs % unitMs(name) == 0.) {
  | Some(name) => name
  | None => "minutes"
  }

let parseCount = (text: string, max: float): option<float> =>
  if /^\d+$/->RegExp.test(text) {
    Float.fromString(text)->Option.filter(count => count >= 1. && count <= max)
  } else {
    None
  }

let parseWindow = (text: string, unitName: string): option<float> =>
  if /^\d+(\.\d+)?$/->RegExp.test(text) {
    Float.fromString(text)
    ->Option.map(amount => Math.round(amount *. unitMs(unitName)))
    ->Option.filter(windowMs => windowMs >= minWindowMs && windowMs <= maxWindowMs)
  } else {
    None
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

let hasFocus = (element: BrowserDom.element): bool =>
  switch document->activeElement->Nullable.toOption {
  | Some(active) => element->contains(active)
  | None => false
  }

let savedText = (saved: option<AbusePolicySource.savedLimits>): string =>
  switch saved {
  | Some({updatedAt}) =>
    let iso = Date.fromTime(updatedAt)->Date.toISOString
    `Limits last saved ${iso->String.slice(~start=0, ~end=10)} ${iso->String.slice(~start=11, ~end=16)} UTC.`
  | None => "No limits are set. Comments, reports, source suggestions, and new agents stay closed until you save them."
  }

let failureMessage = (failure: AbusePolicySource.failure): string =>
  switch failure {
  | SignedOut => "Sign in again to change the limits."
  | Denied => "Only administrators can change the limits."
  | Invalid => "The limits were not accepted. Nothing was changed."
  | NetworkError => "We could not confirm that the limits were saved. It is safe to try again."
  | Unknown => "The limits could not be saved. Please try again."
  }

/** Mount the admin form for the community limits. The server authorizes every read. */
let mountAbusePolicy = (
  root: BrowserDom.element,
  source: AbusePolicySource.abusePolicySource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
): abusePolicyHandle => {
  root->setText("")
  let section = document->createElement("section")
  section->setAttribute("class", "abuse-policy")
  section->setAttribute("aria-labelledby", "abuse-policy-heading")
  let heading = makeChild("h2", "Community limits")
  heading->setAttribute("id", "abuse-policy-heading")
  heading->setAttribute("tabindex", "-1")
  let makeStatus = (role: string) => {
    let status = makeChild("p", "")
    status->setAttribute("data-role", role)
    status->setAttribute("role", "status")
    status->setAttribute("aria-live", "polite")
    status
  }
  let status = makeStatus("abuse-policy-status")
  let outcome = makeStatus("abuse-policy-outcome")
  let form = document->createElement("div")

  let auth = ref(WorkOsSession.SignedOut)
  let access = ref(Loading)
  let saved: ref<option<AbusePolicySource.savedLimits>> = ref(None)
  // Entries differ from the saved limits, so a live frame must not replace them.
  let dirty = ref(false)
  let edits = ref(0)
  let working = ref(false)
  // A result from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)
  let statusText = ref("")

  let markEdited = _ => {
    dirty := true
    edits := edits.contents + 1
  }
  let addControl = (parent, tag, label, name, ~describedBy) => {
    let id = `abuse-policy-${name}`
    let labelElement = makeChild("label", label)
    labelElement->setAttribute("for", id)
    let control = document->createElement(tag)
    control->setAttribute("id", id)
    control->setAttribute("aria-describedby", describedBy)
    control->addEventListener("input", markEdited)
    parent->appendChild(labelElement)
    parent->appendChild(control)
    control
  }
  let addNumber = (parent, label, name, ~inputMode, ~describedBy) => {
    let input = addControl(parent, "input", label, name, ~describedBy)
    input->setAttribute("type", "text")
    input->setAttribute("inputmode", inputMode)
    input->setAttribute("autocomplete", "off")
    input->setAttribute("aria-required", "true")
    input
  }
  let addError = (parent, id) => {
    let error = makeChild("p", "")
    error->setAttribute("id", id)
    parent->appendChild(error)
    error
  }
  let check = (input, error, value, problem) => {
    error->setText(value == None ? problem : "")
    if value == None {
      input->setAttribute("aria-invalid", "true")
    } else {
      input->removeAttribute("aria-invalid")
    }
    value
  }

  let agentsError = "abuse-policy-agents-error"
  let agents = addNumber(
    form,
    "Active agents allowed per person",
    "agents",
    ~inputMode="numeric",
    ~describedBy=agentsError,
  )
  let agentsProblem = addError(form, agentsError)
  let readAgents = () =>
    check(
      agents,
      agentsProblem,
      parseCount(agents->elementValue->String.trim, maxAgentCount),
      `Enter a whole number from 1 to ${Float.toString(maxAgentCount)}.`,
    )

  let makeWindowed = (name, noun) => {
    let countErrorId = `abuse-policy-${name}-error`
    let periodErrorId = `abuse-policy-${name}-period-error`
    let count = addNumber(
      form,
      `${noun} allowed per person in each period`,
      name,
      ~inputMode="numeric",
      ~describedBy=countErrorId,
    )
    let countProblem = addError(form, countErrorId)
    let period = addNumber(
      form,
      `${noun}: length of the period`,
      `${name}-period`,
      ~inputMode="decimal",
      ~describedBy=periodErrorId,
    )
    let unitSelect = addControl(
      form,
      "select",
      `${noun}: unit of the period`,
      `${name}-unit`,
      ~describedBy=periodErrorId,
    )
    [("minutes", "Minutes"), ("hours", "Hours"), ("days", "Days")]->Array.forEach(((
      value,
      label,
    )) => {
      let option = makeChild("option", label)
      option->setAttribute("value", value)
      unitSelect->appendChild(option)
    })
    let periodProblem = addError(form, periodErrorId)
    let fill = (value: option<(float, float)>) => {
      [countProblem, periodProblem]->Array.forEach(problem => problem->setText(""))
      let (countText, periodText, unitName) = switch value {
      | Some((count, windowMs)) =>
        let unitName = unitFor(windowMs)
        (Float.toString(count), Float.toString(windowMs /. unitMs(unitName)), unitName)
      | None => ("", "", "minutes")
      }
      count->setValue(countText)
      period->setValue(periodText)
      unitSelect->setValue(unitName)
    }
    let read = () => (
      check(
        count,
        countProblem,
        parseCount(count->elementValue->String.trim, maxActionCount),
        `Enter a whole number from 1 to ${Float.toString(maxActionCount)}.`,
      ),
      check(
        period,
        periodProblem,
        parseWindow(period->elementValue->String.trim, unitSelect->elementValue),
        "Enter a period from 1 minute to 30 days.",
      ),
    )
    (count, period, fill, read)
  }
  let (comments, commentPeriod, fillComments, readComments) = makeWindowed("comments", "Comments")
  let (reports, reportPeriod, fillReports, readReports) = makeWindowed("reports", "Reports")
  let (suggestions, suggestionPeriod, fillSuggestions, readSuggestions) = makeWindowed(
    "suggestions",
    "Source suggestions",
  )

  let fillForm = () => {
    let limits = saved.contents
    agents->setValue(limits->Option.mapOr("", limits => Float.toString(limits.maxAgentsPerOwner)))
    fillComments(limits->Option.map(it => (it.maxCommentsPerWindow, it.commentWindowMs)))
    fillReports(limits->Option.map(it => (it.maxReportsPerWindow, it.reportWindowMs)))
    fillSuggestions(limits->Option.map(it => (it.maxSuggestionsPerWindow, it.suggestionWindowMs)))
    [agents, comments, commentPeriod, reports, reportPeriod, suggestions, suggestionPeriod]
    ->Array.forEach(input => input->removeAttribute("aria-invalid"))
    agentsProblem->setText("")
    dirty := false
  }

  let render = () => {
    let text = switch auth.contents {
    | SignedOut => "Sign in as an administrator to change the community limits."
    | Working => "Opening secure sign-in…"
    | Error => "Sign-in could not be completed. Sign in again to change the community limits."
    | SignedIn =>
      switch access.contents {
      | Loading => "Loading the limits…"
      | NoAccess => "Only administrators can see or change the community limits."
      | Failed => "The limits could not be loaded. Reload the page to try again."
      | Ready => savedText(saved.contents)
      }
    }
    // Rewriting the same text would announce it again.
    if statusText.contents != text {
      statusText := text
      status->setText(text)
    }
    let hidden = auth.contents != SignedIn || access.contents != Ready
    if hidden && hasFocus(form) {
      focus(heading)
    }
    setHidden(form, hidden)
  }

  let addButton = (parent, label, role, onClick) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    button->addEventListener("click", _ =>
      if !working.contents {
        onClick()
      }
    )
    parent->appendChild(button)
    button
  }
  let buttons: ref<array<BrowserDom.element>> = ref([])
  let setWorking = (value: bool) => {
    working := value
    // `disabled` would drop keyboard focus while a request is running.
    buttons.contents->Array.forEach(button =>
      value
        ? button->setAttribute("aria-disabled", "true")
        : button->removeAttribute("aria-disabled")
    )
  }

  let send = async (limits: AbusePolicySource.limits) => {
    let started = generation.contents
    let startedEdits = edits.contents
    setWorking(true)
    outcome->setText("Saving the limits…")
    let result = await source.configure(limits)
    if started == generation.contents {
      setWorking(false)
      switch result {
      | Ok(_) =>
        if startedEdits == edits.contents {
          fillForm()
          outcome->setText("Limits saved. They apply from now on.")
        } else {
          outcome->setText("Limits saved. Your later changes are not saved yet.")
        }
      | Error(failure) => outcome->setText(failureMessage(failure))
      }
    }
  }
  let save = () => {
    let agentLimit = readAgents()
    let (commentLimit, commentWindow) = readComments()
    let (reportLimit, reportWindow) = readReports()
    let (suggestionLimit, suggestionWindow) = readSuggestions()
    switch (
      agentLimit,
      commentLimit,
      commentWindow,
      reportLimit,
      reportWindow,
      suggestionLimit,
      suggestionWindow,
    ) {
    | (
        Some(maxAgentsPerOwner),
        Some(maxCommentsPerWindow),
        Some(commentWindowMs),
        Some(maxReportsPerWindow),
        Some(reportWindowMs),
        Some(maxSuggestionsPerWindow),
        Some(suggestionWindowMs),
      ) =>
      let _ = send({
        maxAgentsPerOwner,
        maxCommentsPerWindow,
        commentWindowMs,
        maxReportsPerWindow,
        reportWindowMs,
        maxSuggestionsPerWindow,
        suggestionWindowMs,
      })
    | _ =>
      outcome->setText("Nothing was saved. Correct the marked fields.")
      [
        (agents, agentLimit),
        (comments, commentLimit),
        (commentPeriod, commentWindow),
        (reports, reportLimit),
        (reportPeriod, reportWindow),
        (suggestions, suggestionLimit),
        (suggestionPeriod, suggestionWindow),
      ]
      ->Array.find(((_, value)) => value == None)
      ->Option.forEach(((input, _)) => focus(input))
    }
  }
  buttons := [
      addButton(form, "Save limits", "abuse-policy-save", save),
      addButton(form, "Discard changes", "abuse-policy-discard", () => {
        fillForm()
        outcome->setText("Your unsaved changes were discarded.")
      }),
    ]

  [heading, status, outcome, form]->Array.forEach(child => section->appendChild(child))
  root->appendChild(section)

  let stopPolicy = source.subscribePolicy(
    frame => {
      let next = frame.policy->Null.toOption
      let changed = next != saved.contents
      saved := next
      access := Ready
      if !dirty.contents {
        fillForm()
      } else if changed && !working.contents {
        outcome->setText(
          "The saved limits changed while you were editing. Saving will replace them; discard your changes to see them.",
        )
      }
      render()
    },
    failure => {
      if failure == SignedOut || failure == Denied {
        generation := generation.contents + 1
        saved := None
        access := (failure == Denied ? NoAccess : Loading)
        setWorking(false)
        outcome->setText("")
        fillForm()
      } else {
        access := Failed
      }
      render()
    },
  )
  let stopAuth = subscribeAuth(next => {
    auth := next
    render()
  })

  {
    destroy: () => {
      generation := generation.contents + 1
      stopAuth()
      stopPolicy()
    },
  }
}
