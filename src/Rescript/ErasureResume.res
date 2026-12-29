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
  /** Match the server's list, which also covers earlier sessions. */
  offer: array<job> => unit,
  /** Hide one target while its first deletion is still running. */
  hold: string => unit,
  release: string => unit,
  hasUnfinished: unit => bool,
  /** Forget everything, because the session that deleted it is over. */
  clear: unit => unit,
}

let buttonLabel = "Finish erasing stored copies"
let unfinishedMessage = `Erasing the stored copies of deleted content is not finished. Choose “${buttonLabel}” to continue.`

let targetKey = (target: ModerationSource.moderationTarget): string =>
  switch target {
  | Post(postId) => `post/${postId}`
  | Comment({commentId}) => `comment/${commentId}`
  }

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
  let offered: ref<array<string>> = ref([])
  let held: ref<array<string>> = ref([])
  let working = ref(false)
  let generation = ref(0)

  let waitingJobs = () =>
    jobs.contents->Array.filter(job => !(held.contents->Array.includes(job.key)))
  let hasUnfinished = () => waitingJobs()->Array.length > 0
  let showProgress = () =>
    status->setText(
      hasUnfinished() ? unfinishedMessage : "The remaining stored copies were erased.",
    )

  let refresh = () => {
    // `disabled` would drop keyboard focus while a request is running.
    if working.contents {
      button->setAttribute("aria-disabled", "true")
    } else {
      button->removeAttribute("aria-disabled")
    }
    if !hasUnfinished() {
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
    let waiting = waitingJobs()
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
      showProgress()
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
    offer: next => {
      let before = hasUnfinished()
      let keys = next->Array.map(job => job.key)
      // A target the server stops listing is erased, perhaps by another tab.
      let kept =
        jobs.contents->Array.filter(job =>
          keys->Array.includes(job.key) || !(offered.contents->Array.includes(job.key))
        )
      let added =
        next->Array.filter(job => !(kept->Array.some(other => other.key == job.key)))
      jobs := Array.concat(kept, added)
      offered := keys
      if !working.contents && before != hasUnfinished() {
        showProgress()
      }
      refresh()
    },
    hold: key => {
      held := Array.concat(held.contents, [key])
      refresh()
    },
    release: key => {
      held := held.contents->Array.filter(other => other != key)
      refresh()
    },
    hasUnfinished,
    clear: () => {
      generation := generation.contents + 1
      jobs := []
      offered := []
      held := []
      working := false
      status->setText("")
      refresh()
    },
  }
}

/**
 * Keep a control in step with the unfinished erasures the server lists.
 * `onAccess` says whether the server currently answers this session at all.
 */
let follow = (
  unfinished: erasureResume,
  source: ModerationSource.moderationSource,
  scope: ModerationSource.erasureScope,
  ~onAccess: bool => unit=_ => (),
): ReadingRoomDomain.unsubscribe =>
  source.subscribeUnfinishedErasures(
    scope,
    targets => {
      switch targets {
      | None => unfinished.clear()
      | Some(targets) =>
        unfinished.offer(
          targets->Array.map(target => {
            key: targetKey(target),
            erase: () =>
              switch (scope, target) {
              | (Moderated, _) => source.moderateDelete(target)
              | (Own, Post(postId)) => source.deleteOwnPost(postId)
              | (Own, Comment({commentId})) => source.deleteOwnComment(commentId)
              },
          }),
        )
      }
      onAccess(targets != None)
    },
    _ => (),
  )

type ownErasures = {
  element: BrowserDom.element,
  /** Drop an old result when the reader comes back to this view. */
  refresh: unit => unit,
  destroy: unit => unit,
}

/** The reader's own unfinished erasures, outside any thread. */
let makeOwnErasures = (
  source: ModerationSource.moderationSource,
  ~fallbackFocus: BrowserDom.element,
): ownErasures => {
  let element = document->createElement("div")
  let status = document->createElement("p")
  status->setAttribute("class", "thread-deletion-status")
  status->setAttribute("data-role", "deletion-feed-status")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")
  let unfinished = make(~role="deletion-feed-resume", ~status, ~fallbackFocus)
  element->appendChild(status)
  element->appendChild(unfinished.button)
  let refresh = () => status->setText(unfinished.hasUnfinished() ? unfinishedMessage : "")
  let stop = unfinished->follow(source, Own)
  {element, refresh, destroy: stop}
}
