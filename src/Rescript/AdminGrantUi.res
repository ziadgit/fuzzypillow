@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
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
@send external focusElement: BrowserDom.element => unit = "focus"

type adminGrantHandle = {destroy: unit => unit}

/** The question keeps the ID it was asked about. */
type step =
  | Editing
  | Confirming(string)
  | Requesting

/** Matches the server's check, so a mistyped ID is caught before a request. */
let isUserId = (value: string): bool => /^user_[A-Za-z0-9_-]{1,120}$/->RegExp.test(value)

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

/** A denial must not suggest whether the account exists. */
let failureMessage = (failure: AdminGrantSource.failure): string =>
  switch failure {
  | SignedOut => "Sign in again to make someone an admin."
  | Denied =>
    "No one was made an admin. The user ID may be wrong, the account may be closed, or the check may have failed. Check the ID and try again."
  | Unconfirmed =>
    "We could not confirm that this person was made an admin. It is safe to try again."
  }

/**
 * Lets an active admin make one existing user an admin. The whole section stays
 * hidden from everyone else, and the server authorizes each request.
 */
let mountAdminGrant = (
  host: BrowserDom.element,
  source: AdminGrantSource.adminGrantSource,
  ~fallbackFocus: BrowserDom.element,
): adminGrantHandle => {
  let section = document->createElement("section")
  section->setAttribute("class", "admin-grant")
  section->setAttribute("aria-labelledby", "admin-grant-heading")
  let heading = makeChild("h2", "Add an admin")
  heading->setAttribute("id", "admin-grant-heading")
  let status = makeChild("p", "")
  status->setAttribute("data-role", "admin-grant-status")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")

  let makeButton = (label: string, ~role: string) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    button
  }

  let form = document->createElement("div")
  let label = makeChild("label", "WorkOS user ID of the new admin")
  label->setAttribute("for", "admin-grant-user")
  let input = document->createElement("input")
  input->setAttribute("type", "text")
  input->setAttribute("id", "admin-grant-user")
  input->setAttribute("autocomplete", "off")
  input->setAttribute("autocapitalize", "none")
  input->setAttribute("spellcheck", "false")
  input->setAttribute("aria-required", "true")
  input->setAttribute("aria-describedby", "admin-grant-help admin-grant-error")
  let help = makeChild(
    "p",
    "The person must have signed in to fuzzypillow before. Their user ID starts with user_ and is listed in the WorkOS dashboard.",
  )
  help->setAttribute("id", "admin-grant-help")
  let problem = makeChild("p", "")
  problem->setAttribute("id", "admin-grant-error")
  problem->setAttribute("role", "alert")
  let openButton = makeButton("Make this person an admin", ~role="admin-grant-open")
  [label, input, help, problem, openButton]->Array.forEach(child => form->appendChild(child))

  let group = document->createElement("div")
  group->setAttribute("class", "admin-grant-confirm")
  group->setAttribute("role", "group")
  group->setAttribute("aria-labelledby", "admin-grant-question")
  group->setAttribute("aria-describedby", "admin-grant-effect")
  let question = makeChild("p", "")
  question->setAttribute("id", "admin-grant-question")
  let effect = makeChild(
    "p",
    "They will be able to do everything you can do as an admin, including removing content, changing spending limits, and adding other admins. You cannot undo this here.",
  )
  effect->setAttribute("id", "admin-grant-effect")
  let confirmButton = makeButton("Yes, make them an admin", ~role="admin-grant-confirm")
  let cancelButton = makeButton("Cancel", ~role="admin-grant-cancel")
  [question, effect, confirmButton, cancelButton]->Array.forEach(child => group->appendChild(child))

  [heading, status, form, group]->Array.forEach(child => section->appendChild(child))
  host->appendChild(section)

  let hasAccess = ref(false)
  let step = ref(Editing)
  // A result from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)

  let holdsFocus = () => {
    let focused = document->activeElement->Nullable.toOption
    [input, openButton, confirmButton, cancelButton]->Array.some(control =>
      focused === Some(control)
    )
  }

  let show = (next: step, message: string) => {
    step := next
    status->setText(message)
    setHidden(section, !hasAccess.contents)
    setHidden(form, next != Editing)
    setHidden(group, next == Editing)
    // `disabled` would drop keyboard focus while the request is running.
    [confirmButton, cancelButton]->Array.forEach(button =>
      if next == Requesting {
        button->setAttribute("aria-disabled", "true")
      } else {
        button->removeAttribute("aria-disabled")
      }
    )
  }

  let setProblem = (message: string) => {
    problem->setText(message)
    if message == "" {
      input->removeAttribute("aria-invalid")
    } else {
      input->setAttribute("aria-invalid", "true")
    }
  }

  let request = async (userId: string) => {
    let started = generation.contents
    show(Requesting, "Adding the admin…")
    let result = await source.grant(userId)
    if started == generation.contents {
      let finish = message => {
        let hadFocus = holdsFocus()
        show(Editing, message)
        if hadFocus {
          input->focusElement
        }
      }
      switch result {
      | Ok(outcome) =>
        input->setValue("")
        finish(
          switch outcome {
          | Granted => `${userId} is now an admin.`
          | AlreadyAdmin => `${userId} was already an admin. Nothing changed.`
          },
        )
      | Error(Denied) => finish(failureMessage(Denied))
      | Error(failure) => show(Confirming(userId), failureMessage(failure))
      }
    }
  }

  openButton->addEventListener("click", _ =>
    if hasAccess.contents && step.contents == Editing {
      let userId = input->elementValue->String.trim
      if isUserId(userId) {
        setProblem("")
        question->setText(`Make ${userId} an admin?`)
        show(Confirming(userId), "")
        // Start on the safe choice so a repeated key press grants nothing.
        cancelButton->focusElement
      } else {
        status->setText("")
        setProblem("Enter a user ID that starts with user_, with no spaces.")
        input->focusElement
      }
    }
  )
  cancelButton->addEventListener("click", _ =>
    switch step.contents {
    | Confirming(_) =>
      show(Editing, "")
      openButton->focusElement
    | Editing | Requesting => ()
    }
  )
  confirmButton->addEventListener("click", _ =>
    switch step.contents {
    | Confirming(userId) if hasAccess.contents =>
      let _ = request(userId)
    | _ => ()
    }
  )

  show(Editing, "")
  let stopAccess = source.subscribeAccess(allowed =>
    if allowed != hasAccess.contents {
      let hadFocus = holdsFocus()
      hasAccess := allowed
      generation := generation.contents + 1
      input->setValue("")
      question->setText("")
      setProblem("")
      show(Editing, "")
      if hadFocus {
        fallbackFocus->focusElement
      }
    }
  )

  {
    destroy: () => {
      generation := generation.contents + 1
      stopAccess()
    },
  }
}
