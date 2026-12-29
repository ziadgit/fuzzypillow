@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
type focusOptions = {preventScroll: bool}
@send external focusElement: (BrowserDom.element, focusOptions) => unit = "focus"

type eraseRequest = unit => promise<
  ModerationSource.moderationResult<ModerationSource.deletionResult>,
>

type job = {key: string, erase: eraseRequest}

type erasureResume = {
  /** Hidden while nothing is unfinished. Mount it once, beside the status. */
  button: BrowserDom.element,
  add: (string, eraseRequest) => unit,
  hasUnfinished: unit => bool,
  /** Forget everything, because the session that deleted it is over. */
  clear: unit => unit,
}

let buttonLabel = "Finish erasing stored copies"
let unfinishedMessage = `Erasing the stored copies of deleted content is not finished. Choose “${buttonLabel}” to continue.`

let isCleared = (
  result: ModerationSource.moderationResult<ModerationSource.deletionResult>,
): bool =>
  switch result {
  | {ok: true, value: {promptCopies: "cleared"}} => true
  | _ => false
  }

/** One control that repeats deletions whose stored copies are not all erased. */
let make = (
  ~role: string,
  ~status: BrowserDom.element,
  ~fallbackFocus: BrowserDom.element,
): erasureResume => {
  let button = document->createElement("button")
  button->setText(buttonLabel)
  button->setAttribute("type", "button")
  button->setAttribute("data-role", role)

  let jobs: ref<array<job>> = ref([])
  let working = ref(false)
  let generation = ref(0)

  let refresh = () => {
    // `disabled` would drop keyboard focus while a request is running.
    if working.contents {
      button->setAttribute("aria-disabled", "true")
    } else {
      button->removeAttribute("aria-disabled")
    }
    if jobs.contents->Array.length == 0 {
      let hadFocus = document->activeElement->Nullable.toOption === Some(button)
      button->setAttribute("hidden", "")
      if hadFocus {
        fallbackFocus->focusElement({preventScroll: true})
      }
    } else {
      button->removeAttribute("hidden")
    }
  }

  let resume = async () => {
    let started = generation.contents
    let isCurrent = () => started == generation.contents
    working := true
    status->setText("Erasing the remaining stored copies…")
    refresh()
    let waiting = jobs.contents
    for index in 0 to Array.length(waiting) - 1 {
      switch waiting->Array.get(index) {
      | Some(job) if isCurrent() =>
        let result = await job.erase()
        if isCurrent() && isCleared(result) {
          jobs := jobs.contents->Array.filter(other => other.key != job.key)
        }
      | _ => ()
      }
    }
    if isCurrent() {
      working := false
      status->setText(
        jobs.contents->Array.length == 0
          ? "The remaining stored copies were erased."
          : unfinishedMessage,
      )
      refresh()
    }
  }

  button->addEventListener("click", _ =>
    if !working.contents {
      let _ = resume()
    }
  )
  refresh()

  {
    button,
    add: (key, erase) => {
      jobs := jobs.contents->Array.filter(job => job.key != key)->Array.concat([{key, erase}])
      refresh()
    },
    hasUnfinished: () => jobs.contents->Array.length > 0,
    clear: () => {
      generation := generation.contents + 1
      jobs := []
      working := false
      refresh()
    },
  }
}
