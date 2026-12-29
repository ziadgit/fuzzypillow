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
@send external focusElement: BrowserDom.element => unit = "focus"

type reportUi = {
  /** Persistent polite status; mount it once, outside any redrawn list. */
  status: BrowserDom.element,
  /** Mount only while signed in; the server authorizes each report. */
  mountControl: (
    BrowserDom.element,
    ~key: string,
    ~describedBy: option<string>,
    ~name: string,
    ModerationSource.moderationTarget,
  ) => unit,
  /** Forget the open form, its note, and any result still on its way. */
  reset: unit => unit,
}

/** The one open form. Its element outlives redraws, so its answers do too. */
type openForm = {
  key: string,
  element: BrowserDom.element,
  buttons: array<BrowserDom.element>,
}

let reasons: array<(ReportSource.reportReason, string)> = [
  (Spam, "Spam"),
  (Misattributed, "Wrong author or source"),
  (BrokenLink, "Broken link"),
  (Other, "Something else"),
]

let makeChild = (tag: string, value: string): BrowserDom.element => {
  let child = document->createElement(tag)
  child->setText(value)
  child
}

let noteProblem = (note: string): option<string> => {
  let limit = SurfaceLimits.surfaceLimits.maxReportNoteChars
  if String.length(note) > limit {
    Some(`The note can contain at most ${Int.toString(limit)} characters.`)
  } else if /[\p{Cc}\p{Cf}]/u->RegExp.test(note) {
    Some("Use plain text on one line, without line breaks or hidden characters.")
  } else {
    None
  }
}

let failureMessage = (name: string, failure: ReportSource.reportFailure): string =>
  switch failure {
  | Unauthenticated => `Sign in again to report ${name}.`
  | Denied => "This account cannot send reports right now."
  | TargetNotAvailable => `No report was sent, because ${name} is no longer available.`
  | ReportInvalid => "The report was not accepted. Check the reason and note, then try again."
  | LimitReached => "You have sent as many reports as allowed for now. Please try again later."
  | Unavailable => "Reporting is temporarily unavailable. Please try again later."
  | NetworkError => "We could not confirm that your report was sent. It is safe to try again."
  | Unknown => "The report could not be sent. Please try again."
  }

let headingId = "report-content-heading"
let helpId = "report-content-help"
let reasonId = "report-content-reason"
let reasonErrorId = "report-content-reason-error"
let noteId = "report-content-note"
let noteErrorId = "report-content-note-error"

/**
 * Lets a signed-in reader report visible content. `onChange` must redraw every
 * mounted control and then focus the element with the given id.
 */
let make = (source: ReportSource.reportSource, ~onChange: option<string> => unit): reportUi => {
  let status = makeChild("p", "")
  status->setAttribute("class", "thread-deletion-status")
  status->setAttribute("data-role", "report-content-status")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")

  let current: ref<option<openForm>> = ref(None)
  let working = ref(false)
  // A result from before a reset belongs to nobody here.
  let generation = ref(0)

  let openIdFor = (key: string): string => `report-content-open-${key}`

  let makeButton = (label: string, ~id: string, ~role: string, onClick: unit => unit) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("id", id)
    button->setAttribute("data-role", role)
    button->addEventListener("click", _ =>
      if !working.contents {
        onClick()
      }
    )
    button
  }

  let setWorking = (value: bool) => {
    working := value
    // `disabled` would drop keyboard focus while a request is running.
    current.contents->Option.forEach(({buttons}) =>
      buttons->Array.forEach(button =>
        value
          ? button->setAttribute("aria-disabled", "true")
          : button->removeAttribute("aria-disabled")
      )
    )
  }

  let send = async (target, ~key: string, ~name: string, reason, note: option<string>) => {
    let started = generation.contents
    setWorking(true)
    status->setText("Sending your report…")
    onChange(None)
    let result = await source.submitReport(target, reason, note)
    if started == generation.contents {
      setWorking(false)
      switch result {
      | Ok() =>
        current := None
        status->setText(`Your report of ${name} is waiting for an administrator to review it.`)
        onChange(Some(openIdFor(key)))
      | Error(failure) =>
        status->setText(failureMessage(name, failure))
        onChange(None)
      }
    }
  }

  let makeForm = (target, ~key: string, ~name: string): openForm => {
    let element = document->createElement("div")
    element->setAttribute("class", "thread-deletion-confirm")
    element->setAttribute("role", "group")
    element->setAttribute("aria-labelledby", headingId)
    element->setAttribute("aria-describedby", helpId)
    let heading = makeChild("p", `Report ${name}`)
    heading->setAttribute("id", headingId)
    let help = makeChild(
      "p",
      "Only administrators see reports. Reporting does not hide or change anything. If you already have a report waiting on this, that one is kept.",
    )
    help->setAttribute("id", helpId)

    let reasonLabel = makeChild("label", "Reason")
    reasonLabel->setAttribute("for", reasonId)
    let reason = document->createElement("select")
    reason->setAttribute("id", reasonId)
    reason->setAttribute("data-role", "report-content-reason")
    reason->setAttribute("aria-required", "true")
    reason->setAttribute("aria-describedby", reasonErrorId)
    let addOption = (value, label) => {
      let choice = makeChild("option", label)
      choice->setAttribute("value", value)
      reason->appendChild(choice)
    }
    addOption("", "Choose a reason")
    reasons->Array.forEach(((value, label)) => addOption((value :> string), label))
    let reasonError = makeChild("p", "")
    reasonError->setAttribute("id", reasonErrorId)
    reasonError->setAttribute("role", "alert")

    let noteLabel = makeChild("label", "Note for administrators (optional)")
    noteLabel->setAttribute("for", noteId)
    let note = document->createElement("input")
    note->setAttribute("type", "text")
    note->setAttribute("id", noteId)
    note->setAttribute("data-role", "report-content-note")
    note->setAttribute("maxlength", Int.toString(SurfaceLimits.surfaceLimits.maxReportNoteChars))
    note->setAttribute("autocomplete", "off")
    note->setAttribute("aria-describedby", noteErrorId)
    let noteError = makeChild("p", "")
    noteError->setAttribute("id", noteErrorId)
    noteError->setAttribute("role", "alert")

    let showProblem = (field, error, problem: option<string>) => {
      error->setText(problem->Option.getOr(""))
      switch problem {
      | Some(_) => field->setAttribute("aria-invalid", "true")
      | None => field->removeAttribute("aria-invalid")
      }
    }

    let submit = makeButton(
      "Send report",
      ~id="report-content-submit",
      ~role="report-content-submit",
      () => {
        let chosen =
          reasons->Array.find(((value, _)) => (value :> string) == reason->elementValue)
        let text = note->elementValue->String.trim
        let problem = noteProblem(text)
        showProblem(reason, reasonError, chosen == None ? Some("Choose a reason.") : None)
        showProblem(note, noteError, problem)
        switch (chosen, problem) {
        | (None, _) => reason->focusElement
        | (_, Some(_)) => note->focusElement
        | (Some((value, _)), None) =>
          let _ = send(target, ~key, ~name, value, text == "" ? None : Some(text))
        }
      },
    )
    let cancel = makeButton(
      "Cancel report",
      ~id="report-content-cancel",
      ~role="report-content-cancel",
      () => {
        current := None
        status->setText("")
        onChange(Some(openIdFor(key)))
      },
    )
    [
      heading,
      help,
      reasonLabel,
      reason,
      reasonError,
      noteLabel,
      note,
      noteError,
      submit,
      cancel,
    ]->Array.forEach(child => element->appendChild(child))
    {key, element, buttons: [submit, cancel]}
  }

  let mountControl = (host, ~key, ~describedBy, ~name, target) =>
    switch current.contents {
    | Some(form) if form.key == key => host->appendChild(form.element)
    | _ =>
      let button = makeButton(
        `Report ${name}`,
        ~id=openIdFor(key),
        ~role="report-content-open",
        () => {
          current := Some(makeForm(target, ~key, ~name))
          status->setText("")
          onChange(Some(reasonId))
        },
      )
      if working.contents {
        button->setAttribute("aria-disabled", "true")
      }
      describedBy->Option.forEach(value => button->setAttribute("aria-describedby", value))
      host->appendChild(button)
    }

  {
    status,
    mountControl,
    reset: () => {
      generation := generation.contents + 1
      current := None
      working := false
      status->setText("")
    },
  }
}
