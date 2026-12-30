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

type wording = {
  /** Prefix for this form's element IDs and roles. */
  name: string,
  heading: string,
  label: string,
  help: string,
  open_: string,
  question: string => string,
  effect: string,
  confirm: string,
  working: string,
  failureMessage: AdminGrantSource.failure => string,
}

/** A denial must not suggest whether the account exists. */
let grantWording = {
  name: "admin-grant",
  heading: "Add an admin",
  label: "WorkOS user ID of the new admin",
  help: "The person must have signed in to fuzzypillow before. Their user ID starts with user_ and is listed in the WorkOS dashboard.",
  open_: "Make this person an admin",
  question: userId => `Make ${userId} an admin?`,
  effect: "They will be able to do everything you can do as an admin, including removing content, changing spending limits, and adding or removing admins.",
  confirm: "Yes, make them an admin",
  working: "Adding the admin…",
  failureMessage: failure =>
    switch failure {
    | SignedOut => "Sign in again to make someone an admin."
    | Denied => "No one was made an admin. The user ID may be wrong, the account may be closed, or the check may have failed. Check the ID and try again."
    | LastAdmin | Unconfirmed => "We could not confirm that this person was made an admin. It is safe to try again."
    },
}

let removalWording = {
  name: "admin-removal",
  heading: "Remove an admin",
  label: "WorkOS user ID of the admin to remove",
  help: "Their user ID starts with user_ and is listed in the WorkOS dashboard. You can enter your own.",
  open_: "Remove this admin",
  question: userId => `Remove ${userId} as an admin?`,
  effect: "They will lose admin access right away but keep their account. If this is your own ID, you will lose access to the admin controls, and only another admin can add you back.",
  confirm: "Yes, remove them as an admin",
  working: "Removing the admin…",
  failureMessage: failure =>
    switch failure {
    | SignedOut => "Sign in again to remove an admin."
    | Denied => "No admin was removed. The user ID may be wrong, or this person may no longer be an admin. Check the ID and try again."
    | LastAdmin => "Another active admin is needed before this admin role can be removed. Add one first, then try again."
    | Unconfirmed => "We could not confirm that this admin was removed. It is safe to try again."
    },
}

type roleForm = {
  setAccess: bool => unit,
  cancelPending: unit => unit,
}

/** One hidden section that asks for a user ID, confirms it, and sends one request. */
let makeRoleForm = (
  host: BrowserDom.element,
  wording: wording,
  ~send: string => promise<result<string, AdminGrantSource.failure>>,
  ~fallbackFocus: BrowserDom.element,
): roleForm => {
  let named = part => `${wording.name}-${part}`
  let section = document->createElement("section")
  section->setAttribute("class", "admin-grant")
  section->setAttribute("aria-labelledby", named("heading"))
  let heading = makeChild("h2", wording.heading)
  heading->setAttribute("id", named("heading"))
  let status = makeChild("p", "")
  status->setAttribute("data-role", named("status"))
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")

  let makeButton = (label: string, ~role: string) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    button
  }

  let form = document->createElement("div")
  let label = makeChild("label", wording.label)
  label->setAttribute("for", named("user"))
  let input = document->createElement("input")
  input->setAttribute("type", "text")
  input->setAttribute("id", named("user"))
  input->setAttribute("autocomplete", "off")
  input->setAttribute("autocapitalize", "none")
  input->setAttribute("spellcheck", "false")
  input->setAttribute("aria-required", "true")
  input->setAttribute("aria-describedby", `${named("help")} ${named("error")}`)
  let help = makeChild("p", wording.help)
  help->setAttribute("id", named("help"))
  let problem = makeChild("p", "")
  problem->setAttribute("id", named("error"))
  problem->setAttribute("role", "alert")
  let openButton = makeButton(wording.open_, ~role=named("open"))
  [label, input, help, problem, openButton]->Array.forEach(child => form->appendChild(child))

  let group = document->createElement("div")
  group->setAttribute("class", "admin-grant-confirm")
  group->setAttribute("role", "group")
  group->setAttribute("aria-labelledby", named("question"))
  group->setAttribute("aria-describedby", named("effect"))
  let question = makeChild("p", "")
  question->setAttribute("id", named("question"))
  let effect = makeChild("p", wording.effect)
  effect->setAttribute("id", named("effect"))
  let confirmButton = makeButton(wording.confirm, ~role=named("confirm"))
  let cancelButton = makeButton("Cancel", ~role=named("cancel"))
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
    show(Requesting, wording.working)
    let result = await send(userId)
    if started == generation.contents {
      let finish = message => {
        let hadFocus = holdsFocus()
        show(Editing, message)
        if hadFocus {
          input->focusElement
        }
      }
      switch result {
      | Ok(message) =>
        input->setValue("")
        finish(message)
      | Error((Denied | LastAdmin) as failure) => finish(wording.failureMessage(failure))
      | Error(failure) => show(Confirming(userId), wording.failureMessage(failure))
      }
    }
  }

  openButton->addEventListener("click", _ =>
    if hasAccess.contents && step.contents == Editing {
      let userId = input->elementValue->String.trim
      if isUserId(userId) {
        setProblem("")
        question->setText(wording.question(userId))
        show(Confirming(userId), "")
        // Start on the safe choice so a repeated key press changes nothing.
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
  {
    setAccess: allowed =>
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
      },
    cancelPending: () => generation := generation.contents + 1,
  }
}

/**
 * Lets an active admin add or remove one admin. Both sections stay hidden from
 * everyone else, and the server authorizes each request.
 */
let mountAdminGrant = (
  host: BrowserDom.element,
  source: AdminGrantSource.adminGrantSource,
  ~fallbackFocus: BrowserDom.element,
): adminGrantHandle => {
  let grantForm = makeRoleForm(host, grantWording, ~fallbackFocus, ~send=async userId =>
    (await source.grant(userId))->Result.map(outcome =>
      switch outcome {
      | Granted => `${userId} is now an admin.`
      | AlreadyAdmin => `${userId} was already an admin. Nothing changed.`
      }
    )
  )
  let removalForm = makeRoleForm(host, removalWording, ~fallbackFocus, ~send=async userId =>
    (await source.remove(userId))->Result.map(_ => `${userId} is no longer an admin.`)
  )
  let forms = [grantForm, removalForm]
  let stopAccess = source.subscribeAccess(allowed =>
    forms->Array.forEach(form => form.setAccess(allowed))
  )

  {
    destroy: () => {
      forms->Array.forEach(form => form.cancelPending())
      stopAccess()
    },
  }
}
