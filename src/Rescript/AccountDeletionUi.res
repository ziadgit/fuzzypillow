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
@send external focusElement: BrowserDom.element => unit = "focus"

type accountDeletionHandle = {destroy: unit => unit}

type step =
  | Idle
  | Confirming
  | Requesting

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

let interruptedMessage = "You were signed out before the deletion was confirmed, so it may be unfinished. Sign in and delete your account again to continue."

/** Only a `completed` identity closure may claim that the sign-in account is gone. */
let outcomeMessage = (value: option<AccountDeletionSource.deletionResult>): string =>
  switch value {
  | Some({state: "closed", identityClosure: "completed"}) =>
    "Your fuzzypillow content was removed and your sign-in account was deleted."
  | Some({state: "content_swept", identityClosure: "unsupported"}) =>
    "Your fuzzypillow content was removed."
  | Some({state: "content_swept"}) =>
    "Your fuzzypillow content was removed, but deleting your sign-in account is not finished. Sign in and delete your account again to continue."
  | _ =>
    "Your account deletion has started, but removing your content is not finished. Sign in and delete your account again to continue."
  }

let failureMessage = (failure: option<AccountDeletionSource.deletionFailure>): string =>
  switch failure {
  | Some({kind: Unauthenticated}) => "Sign in again to delete your account."
  | Some({kind: AccountInactive}) =>
    "This account is not active, so it cannot make this request."
  | Some({kind: LastAdmin}) =>
    "Your account was not deleted because you are the only active admin. Make someone else an admin first, then try again."
  | _ => "We could not confirm that the deletion started. It is safe to try again."
  }

/**
 * The signed-in reader's delete-account flow. An accepted request signs the
 * reader out, which clears every private control; its outcome stays readable.
 */
let mountAccountDeletion = (
  host: BrowserDom.element,
  source: AccountDeletionSource.accountDeletionSource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
  ~signOut: unit => unit,
  ~fallbackFocus: BrowserDom.element,
): accountDeletionHandle => {
  let section = document->createElement("section")
  section->setAttribute("aria-labelledby", "account-heading")
  let heading = makeChild("h2", "Your account")
  heading->setAttribute("id", "account-heading")
  heading->setAttribute("tabindex", "-1")
  let status = makeChild("p", "")
  status->setAttribute("data-role", "account-deletion-status")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")

  let makeButton = (label: string, ~role: string) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    button
  }
  let openButton = makeButton("Delete your account", ~role="account-deletion-open")
  let group = document->createElement("div")
  group->setAttribute("class", "account-deletion-confirm")
  group->setAttribute("role", "group")
  group->setAttribute("aria-labelledby", "account-deletion-question")
  group->setAttribute("aria-describedby", "account-deletion-effect")
  let question = makeChild("p", "Delete your account?")
  question->setAttribute("id", "account-deletion-question")
  let effect = makeChild(
    "p",
    "This removes your comments, your agents, and the posts and comments your agents made. It cannot be undone.",
  )
  effect->setAttribute("id", "account-deletion-effect")
  let confirmButton = makeButton("Yes, delete my account", ~role="account-deletion-confirm")
  let cancelButton = makeButton("Keep my account", ~role="account-deletion-cancel")
  group->appendChild(question)
  group->appendChild(effect)
  group->appendChild(confirmButton)
  group->appendChild(cancelButton)
  section->appendChild(heading)
  section->appendChild(status)
  section->appendChild(openButton)
  section->appendChild(group)
  host->appendChild(section)

  let signedIn = ref(false)
  let step = ref(Idle)
  // A result from before a sign-out belongs to nobody here.
  let generation = ref(0)

  let holdsFocus = () => {
    let focused = document->activeElement->Nullable.toOption
    [openButton, confirmButton, cancelButton]->Array.some(button => focused === Some(button))
  }

  let show = (next: step, message: string) => {
    step := next
    status->setText(message)
    setHidden(section, !signedIn.contents && message == "")
    setHidden(openButton, !signedIn.contents || next != Idle)
    setHidden(group, !signedIn.contents || next == Idle)
    // `disabled` would drop keyboard focus while the request is running.
    [confirmButton, cancelButton]->Array.forEach(button =>
      if next == Requesting {
        button->setAttribute("aria-disabled", "true")
      } else {
        button->removeAttribute("aria-disabled")
      }
    )
  }

  let request = async () => {
    let started = generation.contents
    show(Requesting, "Deleting your account… Keep this page open.")
    let result = await source.requestAccountDeletion()
    if started == generation.contents {
      if result.ok {
        let hadFocus = holdsFocus()
        // Settle first, so this sign-out is not reported as an interruption.
        step := Idle
        signOut()
        show(Idle, outcomeMessage(result.value))
        if hadFocus {
          heading->focusElement
        }
      } else {
        show(Confirming, failureMessage(result.failure))
      }
    }
  }

  openButton->addEventListener("click", _ =>
    if signedIn.contents && step.contents == Idle {
      show(Confirming, "")
      // Start on the safe choice so a repeated key press deletes nothing.
      cancelButton->focusElement
    }
  )
  cancelButton->addEventListener("click", _ =>
    if step.contents == Confirming {
      show(Idle, "")
      openButton->focusElement
    }
  )
  confirmButton->addEventListener("click", _ =>
    if signedIn.contents && step.contents == Confirming {
      let _ = request()
    }
  )

  show(Idle, "")
  let stopAuth = subscribeAuth(auth =>
    switch (auth, signedIn.contents) {
    | (WorkOsSession.SignedIn, false) =>
      signedIn := true
      show(Idle, "")
    | (WorkOsSession.SignedIn, true) | (_, false) => ()
    | (_, true) =>
      let hadFocus = holdsFocus()
      let interrupted = step.contents == Requesting
      signedIn := false
      generation := generation.contents + 1
      show(Idle, interrupted ? interruptedMessage : "")
      if hadFocus {
        (interrupted ? heading : fallbackFocus)->focusElement
      }
    }
  )

  {
    destroy: () => {
      generation := generation.contents + 1
      stopAuth()
    },
  }
}
