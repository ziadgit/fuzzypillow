@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@send external getElementById: (
  BrowserDom.document,
  string,
) => Nullable.t<BrowserDom.element> = "getElementById"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@get external elementId: BrowserDom.element => Nullable.t<string> = "id"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
type focusOptions = {preventScroll: bool}
@send external focusElement: (BrowserDom.element, focusOptions) => unit = "focus"

type target =
  | Post
  | Comment(string)

type threadDeletion = {
  /** Persistent polite status; mount it once, outside any redrawn list. */
  status: BrowserDom.element,
  /** Continues unfinished erasure; mount it once, beside the status. */
  resumeButton: BrowserDom.element,
  openThread: string => unit,
  closeThread: unit => unit,
  /** Ask which of the loaded comments, and the post itself, are the reader's. */
  watch: array<string> => unit,
  unwatch: unit => unit,
  mountControls: (BrowserDom.element, target) => unit,
  /** Redraw, then put focus back where the reader left it. */
  keepFocus: (unit => unit) => unit,
  signedOut: unit => unit,
  destroy: unit => unit,
}

/** One ownership answer, covering at most one page of comment ids. */
type watcher = {
  commentIds: array<string>,
  mutable content: ModerationSource.ownContent,
  mutable live: bool,
  mutable stop: ReadingRoomDomain.unsubscribe,
}

let commentRowId = (commentId: string): string => `comment-${commentId}`
let commentTextId = (commentId: string): string => `comment-text-${commentId}`

let targetKey = (target: target): string =>
  switch target {
  | Post => "post"
  | Comment(commentId) => `comment-${commentId}`
  }

let targetNoun = (target: target): string =>
  switch target {
  | Post => "post"
  | Comment(_) => "comment"
  }

let deletedMessage = (target: target, ~finished: bool): string =>
  switch (target, finished) {
  | (Post, true) => "Post deleted."
  | (Comment(_), true) => "Comment deleted."
  | (_, false) =>
    `The ${targetNoun(
        target,
      )} is no longer shown, but erasing its stored copies is not finished. Choose “${ErasureResume.buttonLabel}” to continue.`
  }

let failureMessage = (
  target: target,
  failure: option<ModerationSource.moderationFailure>,
): string => {
  let noun = targetNoun(target)
  switch failure {
  | Some({kind: Unauthenticated}) => `Sign in again to delete this ${noun}.`
  | Some({kind: Denied | AccountInactive}) => `You cannot delete this ${noun}.`
  | Some({kind: NetworkError}) =>
    `We could not confirm that the ${noun} was deleted. It is safe to try again.`
  | _ => `The ${noun} could not be deleted. Please try again.`
  }
}

/**
 * Deletion controls for the signed-in reader's own content in one open thread.
 * `onChange` must redraw every mounted control through `keepFocus`.
 */
let makeThreadDeletion = (
  source: option<ModerationSource.moderationSource>,
  ~fallbackFocus: BrowserDom.element,
  ~onChange: unit => unit,
): threadDeletion => {
  let status = document->createElement("p")
  status->setAttribute("class", "thread-deletion-status")
  status->setAttribute("data-role", "deletion-status")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")
  // Deleted content has no control of its own, so this outlives its thread.
  let unfinished = ErasureResume.make(~role="deletion-resume", ~status, ~fallbackFocus)
  let stopUnfinished = switch source {
  | Some(source) => unfinished->ErasureResume.follow(source, Own)
  | None => () => ()
  }

  let threadId: ref<option<string>> = ref(None)
  let watchers: ref<array<watcher>> = ref([])
  let confirming: ref<option<target>> = ref(None)
  let working = ref(false)
  // Hides a deleted target's control until the ownership answer catches up.
  let deleted: ref<array<target>> = ref([])
  let nextFocus: ref<option<string>> = ref(None)
  // The comment row that takes focus when one of its controls goes away.
  let controlRows: ref<dict<string>> = ref(Dict.make())
  // A result from before a sign-out or thread change belongs to nobody here.
  let generation = ref(0)
  let session = ref(0)

  let isDeletable = (target: target): bool =>
    !(deleted.contents->Array.includes(target)) &&
    watchers.contents->Array.some(watcher =>
      switch target {
      | Post => watcher.content.canDeletePost
      | Comment(commentId) => watcher.content.deletableCommentIds->Array.includes(commentId)
      }
    )

  let stopWatcher = (watcher: watcher) => {
    watcher.live = false
    watcher.stop()
  }

  let unwatch = () => {
    let stopped = watchers.contents
    watchers := []
    stopped->Array.forEach(stopWatcher)
  }

  let reset = () => {
    generation := generation.contents + 1
    confirming := None
    working := false
    nextFocus := None
    status->setText("")
  }

  let closeThread = () => {
    unwatch()
    reset()
    deleted := []
    controlRows := Dict.make()
    threadId := None
  }

  let watch = (commentIds: array<string>) =>
    switch (source, threadId.contents) {
    | (Some(source), Some(postId)) =>
      let size = SurfaceLimits.surfaceLimits.maxThreadPageItems
      let total = Array.length(commentIds)
      let previous = watchers.contents
      // The first group always exists, because it also answers for the post.
      let groups = total == 0 ? 1 : (total + size - 1) / size
      watchers :=
        Array.fromInitializer(~length=groups, index => {
          let ids = commentIds->Array.slice(~start=index * size, ~end=(index + 1) * size)
          switch previous->Array.get(index) {
          | Some(current) if current.commentIds == ids => current
          | current => {
              commentIds: ids,
              // The last answer stands until the replacement arrives, so a new
              // comment does not make existing controls flicker away.
              content: switch current {
              | Some({content}) => content
              | None => {canDeletePost: false, deletableCommentIds: []}
              },
              live: false,
              stop: () => (),
            }
          }
        })
      let current = watchers.contents
      current->Array.forEach(watcher =>
        if !watcher.live {
          watcher.live = true
          watcher.stop = source.subscribeOwnContent(
            postId,
            watcher.commentIds,
            content =>
              if watcher.live {
                watcher.content = content
                onChange()
              },
            _ => (),
          )
        }
      )
      previous->Array.forEach(watcher =>
        if !(current->Array.some(kept => kept === watcher)) {
          stopWatcher(watcher)
        }
      )
    | _ => ()
    }

  let deleteTarget = async (target: target) =>
    switch (source, threadId.contents) {
    | (Some(source), Some(postId)) if !working.contents =>
      let started = generation.contents
      let startedSession = session.contents
      let erasureKey = ErasureResume.targetKey(
        switch target {
        | Post => ModerationSource.Post(postId)
        | Comment(commentId) => ModerationSource.Comment({postId, commentId})
        },
      )
      working := true
      unfinished.hold(erasureKey)
      status->setText(`Deleting the ${targetNoun(target)}…`)
      onChange()
      let erase = () =>
        switch target {
        | Post => source.deleteOwnPost(postId)
        | Comment(commentId) => source.deleteOwnComment(commentId)
        }
      let result = await erase()
      let finished = ErasureResume.isCleared(result)
      if result.ok && !finished && startedSession == session.contents {
        unfinished.add(erasureKey, erase)
      }
      unfinished.release(erasureKey)
      if started == generation.contents {
        working := false
        if result.ok {
          deleted := Array.concat(deleted.contents, [target])
          status->setText(deletedMessage(target, ~finished))
        } else {
          status->setText(failureMessage(target, result.failure))
        }
        onChange()
      } else if result.ok && !finished && startedSession == session.contents && !working.contents {
        status->setText(ErasureResume.unfinishedMessage)
      }
    | _ => ()
    }

  let makeButton = (label: string, ~id: string, ~role: string, onClick: unit => unit) => {
    let button = document->createElement("button")
    button->setText(label)
    button->setAttribute("type", "button")
    button->setAttribute("id", id)
    button->setAttribute("data-role", role)
    // `disabled` would drop keyboard focus while a request is running.
    if working.contents {
      button->setAttribute("aria-disabled", "true")
    }
    button->addEventListener("click", _ =>
      if !working.contents {
        onClick()
      }
    )
    button
  }

  let mountControls = (host: BrowserDom.element, target: target) =>
    if isDeletable(target) {
      let key = targetKey(target)
      let noun = targetNoun(target)
      let openId = `delete-open-${key}`
      let confirmId = `delete-confirm-${key}`
      let cancelId = `delete-cancel-${key}`
      let mountButton = (parent, button, id) => {
        switch target {
        | Comment(commentId) =>
          button->setAttribute("aria-describedby", commentTextId(commentId))
          controlRows.contents->Dict.set(id, commentRowId(commentId))
        | Post => ()
        }
        parent->appendChild(button)
      }
      if confirming.contents == Some(target) {
        let questionId = `delete-question-${key}`
        let group = document->createElement("div")
        group->setAttribute("class", "thread-deletion-confirm")
        group->setAttribute("role", "group")
        group->setAttribute("aria-labelledby", questionId)
        let question = document->createElement("p")
        question->setAttribute("id", questionId)
        question->setText(`Delete your ${noun}? This cannot be undone.`)
        group->appendChild(question)
        group->mountButton(
          makeButton(`Yes, delete ${noun}`, ~id=confirmId, ~role="deletion-confirm", () => {
            let _ = deleteTarget(target)
          }),
          confirmId,
        )
        group->mountButton(
          makeButton(`Keep ${noun}`, ~id=cancelId, ~role="deletion-cancel", () => {
            confirming := None
            nextFocus := Some(openId)
            status->setText("")
            onChange()
          }),
          cancelId,
        )
        host->appendChild(group)
      } else {
        host->mountButton(
          makeButton(`Delete your ${noun}`, ~id=openId, ~role="deletion-open", () => {
            confirming := Some(target)
            // Start on the safe choice so a repeated key press deletes nothing.
            nextFocus := Some(cancelId)
            status->setText("")
            onChange()
          }),
          openId,
        )
      }
    }

  let findById = (id: string): option<BrowserDom.element> =>
    document->getElementById(id)->Nullable.toOption

  let keepFocus = (draw: unit => unit) => {
    switch confirming.contents {
    | Some(target) if !isDeletable(target) => confirming := None
    | _ => ()
    }
    let before = document->activeElement->Nullable.toOption
    draw()
    let lostId = switch before {
    | Some(element) if document->activeElement->Nullable.toOption !== before =>
      element->elementId->Nullable.toOption->Option.filter(id => id != "")
    | _ => None
    }
    let destination = switch (nextFocus.contents, lostId) {
    | (Some(id), _) => findById(id)
    | (None, Some(id)) =>
      let same = findById(id)
      let row = switch same {
      | Some(_) => same
      | None => controlRows.contents->Dict.get(id)->Option.flatMap(findById)
      }
      Some(row->Option.getOr(fallbackFocus))
    | (None, None) => None
    }
    nextFocus := None
    switch destination {
    | Some(element) => element->focusElement({preventScroll: true})
    | None => ()
    }
  }

  {
    status,
    resumeButton: unfinished.button,
    openThread: postId => {
      closeThread()
      if unfinished.hasUnfinished() {
        status->setText(ErasureResume.unfinishedMessage)
      }
      threadId := Some(postId)
    },
    closeThread,
    watch,
    unwatch,
    mountControls,
    keepFocus,
    signedOut: () => {
      session := session.contents + 1
      reset()
      unfinished.clear()
    },
    destroy: () => {
      closeThread()
      stopUnfinished()
    },
  }
}
