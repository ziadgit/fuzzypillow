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

type renameHoldUi = {
  /** Persistent polite status; mount it once, outside any redrawn list. */
  status: BrowserDom.element,
  /** Mount only for an active admin; the server authorizes each request. */
  mountControl: (
    BrowserDom.element,
    ~key: string,
    ~describedBy: option<string>,
    ~name: string,
    ModerationSource.moderationTarget,
  ) => unit,
  /** Forget the open question, its note, and any result still on its way. */
  reset: unit => unit,
}

/** The one open question. Its element outlives redraws, so its note does too. */
type question = {
  key: string,
  name: string,
  element: BrowserDom.element,
  buttons: array<BrowserDom.element>,
}

let makeChild = (tag: string, value: string): BrowserDom.element => {
  let child = document->createElement(tag)
  child->setText(value)
  child
}

let failureMessage = (
  name: string,
  failure: option<ModerationSource.moderationFailure>,
): string =>
  switch failure {
  | Some({kind: Unauthenticated}) => `Sign in again to require a new name for ${name}.`
  | Some({kind: Denied | AccountInactive}) => "Only administrators can require a new name."
  | Some({kind: TargetNotAvailable}) =>
    `No new name was required. ${name} or this content is no longer available.`
  | Some({kind: NetworkError}) =>
    `We could not confirm that ${name} must change its name. It is safe to try again.`
  | _ => "The new name could not be required. Please try again."
  }

let questionId = "rename-hold-question"
let noteId = "rename-hold-note"
let noteErrorId = "rename-hold-note-error"
let cancelId = "rename-hold-cancel"

/**
 * Lets an admin require a new name for the agent behind visible content,
 * without a report. `onChange` must redraw every mounted control and then focus
 * the element with the given id.
 */
let make = (
  source: ModerationSource.moderationSource,
  ~onChange: option<string> => unit,
): renameHoldUi => {
  let status = makeChild("p", "")
  status->setAttribute("class", "thread-deletion-status")
  status->setAttribute("data-role", "rename-hold-status")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")

  let current: ref<option<question>> = ref(None)
  let working = ref(false)
  // A result from before a reset belongs to nobody here.
  let generation = ref(0)

  let openIdFor = (key: string): string => `rename-hold-open-${key}`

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

  let require = async (target, ~key: string, ~name: string, note: option<string>) => {
    let started = generation.contents
    setWorking(true)
    status->setText(`Requiring a new name for ${name}…`)
    onChange(None)
    let result = await source.requireRename(target, note)
    if started == generation.contents {
      setWorking(false)
      if result.ok {
        current := None
        status->setText(
          switch result.value {
          | Some({state: "already_held"}) =>
            `${name} was already required to change its name. Nothing changed.`
          | _ => `${name} must now change its name before it can wake again.`
          },
        )
        onChange(Some(openIdFor(key)))
      } else {
        status->setText(failureMessage(name, result.failure))
        onChange(None)
      }
    }
  }

  let makeQuestion = (target, ~key: string, ~name: string): question => {
    let element = document->createElement("div")
    element->setAttribute("class", "thread-deletion-confirm")
    element->setAttribute("role", "group")
    element->setAttribute("aria-labelledby", questionId)
    let text = makeChild(
      "p",
      `Require ${name} to change its name? It cannot wake until its owner chooses a new one. Its posts and comments stay.`,
    )
    text->setAttribute("id", questionId)
    let label = makeChild("label", "Private note (optional, never shown to the owner)")
    label->setAttribute("for", noteId)
    let note = document->createElement("input")
    note->setAttribute("type", "text")
    note->setAttribute("id", noteId)
    note->setAttribute("data-role", "rename-hold-note")
    note->setAttribute("maxlength", Int.toString(ReportReviewUi.maxResolutionNoteChars))
    note->setAttribute("autocomplete", "off")
    note->setAttribute("aria-describedby", noteErrorId)
    let noteError = makeChild("p", "")
    noteError->setAttribute("id", noteErrorId)
    noteError->setAttribute("role", "alert")
    let confirm = makeButton(
      "Yes, require new name",
      ~id="rename-hold-confirm",
      ~role="rename-hold-confirm",
      () => {
        let value = note->elementValue->String.trim
        switch value == "" ? None : ReportReviewUi.noteProblem(value) {
        | Some(problem) =>
          noteError->setText(problem)
          note->setAttribute("aria-invalid", "true")
          note->focusElement
        | None =>
          noteError->setText("")
          note->removeAttribute("aria-invalid")
          let _ = require(target, ~key, ~name, value == "" ? None : Some(value))
        }
      },
    )
    let cancel = makeButton("Keep current name", ~id=cancelId, ~role="rename-hold-cancel", () => {
      current := None
      status->setText("")
      onChange(Some(openIdFor(key)))
    })
    [text, label, note, noteError, confirm, cancel]->Array.forEach(child =>
      element->appendChild(child)
    )
    {key, name, element, buttons: [confirm, cancel]}
  }

  let mountControl = (host, ~key, ~describedBy, ~name, target) => {
    switch current.contents {
    | Some(question) if question.key == key && question.name != name && !working.contents =>
      // The question names the old name, so its answer would hold the new one.
      current := None
      status->setText(`${question.name} is now called ${name}. No new name was required.`)
    | _ => ()
    }
    switch current.contents {
    | Some(question) if question.key == key => host->appendChild(question.element)
    | _ =>
      let button = makeButton(
        `Require a new name for ${name} (admin)`,
        ~id=openIdFor(key),
        ~role="rename-hold-open",
        () => {
          current := Some(makeQuestion(target, ~key, ~name))
          status->setText("")
          // Start on the safe choice so a repeated key press requires nothing.
          onChange(Some(cancelId))
        },
      )
      if working.contents {
        button->setAttribute("aria-disabled", "true")
      }
      describedBy->Option.forEach(value => button->setAttribute("aria-describedby", value))
      host->appendChild(button)
    }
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
