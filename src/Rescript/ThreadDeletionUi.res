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
  /**
   * Persistent polite statuses, each followed by the button that continues its
   * unfinished erasure. Mount them once, in order, outside any redrawn list.
   */
  notices: array<BrowserDom.element>,
  openThread: string => unit,
  closeThread: unit => unit,
  /** Ask which of the loaded comments, and the post itself, are the reader's. */
  watch: array<string> => unit,
  unwatch: unit => unit,
  mountControls: (BrowserDom.element, target) => unit,
  /** Redraw, then put focus back where the reader left it. */
  keepFocus: (unit => unit) => unit,
  /** Ask the next `keepFocus` to move focus to the element with this id. */
  focusNext: string => unit,
  /** Whether the server currently answers this session as an active admin. */
  isAdmin: unit => bool,
  signedOut: unit => unit,
  destroy: unit => unit,
}

/** One ownership answer, covering at most one page of comment ids. */
type watcher = {
  commentIds: array<string>,
  mutable content: ModerationSource.ownContent,
  /** What `content` answers for; anything else may still be the reader's own. */
  mutable answeredPost: bool,
  mutable answeredIds: array<string>,
  mutable live: bool,
  mutable stop: ReadingRoomDomain.unsubscribe,
}

/** Everything one kind of deletion keeps apart from the other. */
type lane = {
  scope: ModerationSource.erasureScope,
  status: BrowserDom.element,
  unfinished: ErasureResume.erasureResume,
  /** Moves on whenever the access behind this kind of deletion ends. */
  mutable session: int,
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

let deletedMessage = (
  target: target,
  scope: ModerationSource.erasureScope,
  ~finished: bool,
): string =>
  switch (target, scope, finished) {
  | (Post, Own, true) => "Post deleted."
  | (Comment(_), Own, true) => "Comment deleted."
  | (Post, Moderated, true) => "Post deleted for everyone."
  | (Comment(_), Moderated, true) => "Comment deleted for everyone."
  | (_, _, false) =>
    `The ${targetNoun(
        target,
      )} is no longer shown, but erasing its stored copies is not finished. Choose “${ErasureResume.buttonLabel}” to continue.`
  }

let failureMessage = (
  target: target,
  scope: ModerationSource.erasureScope,
  failure: option<ModerationSource.moderationFailure>,
): string => {
  let noun = targetNoun(target)
  switch (failure, scope) {
  | (Some({kind: Unauthenticated}), _) => `Sign in again to delete this ${noun}.`
  | (Some({kind: Denied | AccountInactive}), Own) => `You cannot delete this ${noun}.`
  | (Some({kind: Denied | AccountInactive}), Moderated) =>
    `Only administrators can delete this ${noun}.`
  | (Some({kind: NetworkError}), _) =>
    `We could not confirm that the ${noun} was deleted. It is safe to try again.`
  | _ => `The ${noun} could not be deleted. Please try again.`
  }
}

type wording = {
  openLabel: string,
  question: string,
  confirmLabel: string,
  /** Keeps ids and roles of the two kinds of control apart. */
  idPrefix: string,
  rolePrefix: string,
}

let wordingFor = (target: target, scope: ModerationSource.erasureScope): wording => {
  let noun = targetNoun(target)
  switch scope {
  | Own => {
      openLabel: `Delete your ${noun}`,
      question: `Delete your ${noun}? This cannot be undone.`,
      confirmLabel: `Yes, delete ${noun}`,
      idPrefix: "delete",
      rolePrefix: "deletion",
    }
  | Moderated => {
      openLabel: `Delete this ${noun} for everyone (admin)`,
      question: `Delete this ${noun} for everyone, as an administrator? This cannot be undone.`,
      confirmLabel: `Yes, delete ${noun} for everyone`,
      idPrefix: "moderate",
      rolePrefix: "deletion-admin",
    }
  }
}

/**
 * Deletion controls for one open thread: the signed-in reader's own content,
 * and everything else for an active admin. The server authorizes each request.
 * `onChange` must redraw every mounted control through `keepFocus`.
 */
let makeThreadDeletion = (
  source: option<ModerationSource.moderationSource>,
  ~fallbackFocus: BrowserDom.element,
  ~onChange: unit => unit,
): threadDeletion => {
  let makeLane = (scope: ModerationSource.erasureScope, ~rolePrefix: string): lane => {
    let status = document->createElement("p")
    status->setAttribute("class", "thread-deletion-status")
    status->setAttribute("data-role", `${rolePrefix}-status`)
    status->setAttribute("role", "status")
    status->setAttribute("aria-live", "polite")
    // Deleted content has no control of its own, so this outlives its thread.
    let unfinished = ErasureResume.make(~role=`${rolePrefix}-resume`, ~status, ~fallbackFocus)
    {scope, status, unfinished, session: 0}
  }
  let own = makeLane(Own, ~rolePrefix="deletion")
  let moderated = makeLane(Moderated, ~rolePrefix="deletion-admin")
  let lanes = [own, moderated]
  let laneFor = (scope: ModerationSource.erasureScope): lane =>
    switch scope {
    | Own => own
    | Moderated => moderated
    }
  let clearStatuses = () => lanes->Array.forEach(lane => lane.status->setText(""))

  let threadId: ref<option<string>> = ref(None)
  let watchers: ref<array<watcher>> = ref([])
  let confirming: ref<option<(target, ModerationSource.erasureScope)>> = ref(None)
  let working: ref<option<ModerationSource.erasureScope>> = ref(None)
  // The server answers the moderated list only for an active admin.
  let isAdmin = ref(false)
  // Hides a deleted target's control until the ownership answer catches up.
  let deleted: ref<array<target>> = ref([])
  let nextFocus: ref<option<string>> = ref(None)
  // The comment row that takes focus when one of its controls goes away.
  let controlRows: ref<dict<string>> = ref(Dict.make())
  // A result from before a sign-out or thread change belongs to nobody here.
  let generation = ref(0)

  let isOwn = (target: target): bool =>
    watchers.contents->Array.some(watcher =>
      switch target {
      | Post => watcher.content.canDeletePost
      | Comment(commentId) => watcher.content.deletableCommentIds->Array.includes(commentId)
      }
    )

  let hasOwnershipAnswer = (target: target): bool =>
    watchers.contents->Array.some(watcher =>
      switch target {
      | Post => watcher.answeredPost
      | Comment(commentId) => watcher.answeredIds->Array.includes(commentId)
      }
    )

  // An admin deletes their own content as its author, not as a moderator.
  let scopeFor = (target: target): option<ModerationSource.erasureScope> =>
    if deleted.contents->Array.includes(target) {
      None
    } else if isOwn(target) {
      Some(Own)
    } else if isAdmin.contents && hasOwnershipAnswer(target) {
      Some(Moderated)
    } else {
      None
    }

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
    working := None
    nextFocus := None
    clearStatuses()
  }

  let setAdmin = (allowed: bool) =>
    if isAdmin.contents != allowed {
      isAdmin := allowed
      if !allowed {
        moderated.session = moderated.session + 1
        if working.contents == Some(Moderated) {
          generation := generation.contents + 1
          working := None
        }
      }
      onChange()
    }

  let stopUnfinished = switch source {
  | Some(source) =>
    let stopOwn = own.unfinished->ErasureResume.follow(source, Own)
    let stopModerated =
      moderated.unfinished->ErasureResume.follow(source, Moderated, ~onAccess=setAdmin)
    () => {
      stopOwn()
      stopModerated()
    }
  | None => () => ()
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
              answeredPost: current->Option.mapOr(false, ({answeredPost}) => answeredPost),
              answeredIds: current->Option.mapOr([], ({answeredIds}) => answeredIds),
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
                watcher.answeredPost = true
                watcher.answeredIds = watcher.commentIds
                onChange()
              },
            _ =>
              // Lost access also sends an empty frame, which answers nothing.
              if watcher.live {
                watcher.answeredPost = false
                watcher.answeredIds = []
                onChange()
              },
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

  let deleteTarget = async (target: target, scope: ModerationSource.erasureScope) =>
    switch (source, threadId.contents) {
    | (Some(source), Some(postId)) if working.contents == None =>
      let lane = laneFor(scope)
      let {status, unfinished} = lane
      let started = generation.contents
      let startedSession = lane.session
      let moderationTarget = switch target {
      | Post => ModerationSource.Post(postId)
      | Comment(commentId) => ModerationSource.Comment({postId, commentId})
      }
      let erasureKey = ErasureResume.targetKey(moderationTarget)
      working := Some(scope)
      unfinished.hold(erasureKey)
      status->setText(`Deleting the ${targetNoun(target)}…`)
      onChange()
      let erase = () =>
        switch (scope, target) {
        | (Moderated, _) => source.moderateDelete(moderationTarget)
        | (Own, Post) => source.deleteOwnPost(postId)
        | (Own, Comment(commentId)) => source.deleteOwnComment(commentId)
        }
      let result = await erase()
      let finished = ErasureResume.isCleared(result)
      if result.ok && !finished && startedSession == lane.session {
        unfinished.add(erasureKey, erase)
      }
      unfinished.release(erasureKey)
      if started == generation.contents {
        working := None
        if result.ok {
          deleted := Array.concat(deleted.contents, [target])
          status->setText(deletedMessage(target, scope, ~finished))
        } else {
          status->setText(failureMessage(target, scope, result.failure))
        }
        onChange()
      } else if (
        result.ok &&
        !finished &&
        startedSession == lane.session &&
        working.contents != Some(scope)
      ) {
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
    if working.contents != None {
      button->setAttribute("aria-disabled", "true")
    }
    button->addEventListener("click", _ =>
      if working.contents == None {
        onClick()
      }
    )
    button
  }

  let mountControls = (host: BrowserDom.element, target: target) =>
    switch scopeFor(target) {
    | None => ()
    | Some(scope) =>
      let {openLabel, question: questionText, confirmLabel, idPrefix, rolePrefix} =
        wordingFor(target, scope)
      let key = targetKey(target)
      let openId = `${idPrefix}-open-${key}`
      let confirmId = `${idPrefix}-confirm-${key}`
      let cancelId = `${idPrefix}-cancel-${key}`
      let mountButton = (parent, button, id) => {
        switch target {
        | Comment(commentId) =>
          button->setAttribute("aria-describedby", commentTextId(commentId))
          controlRows.contents->Dict.set(id, commentRowId(commentId))
        | Post => ()
        }
        parent->appendChild(button)
      }
      if confirming.contents == Some((target, scope)) {
        let questionId = `${idPrefix}-question-${key}`
        let group = document->createElement("div")
        group->setAttribute("class", "thread-deletion-confirm")
        group->setAttribute("role", "group")
        group->setAttribute("aria-labelledby", questionId)
        let question = document->createElement("p")
        question->setAttribute("id", questionId)
        question->setText(questionText)
        group->appendChild(question)
        group->mountButton(
          makeButton(confirmLabel, ~id=confirmId, ~role=`${rolePrefix}-confirm`, () => {
            let _ = deleteTarget(target, scope)
          }),
          confirmId,
        )
        group->mountButton(
          makeButton(
            `Keep ${targetNoun(target)}`,
            ~id=cancelId,
            ~role=`${rolePrefix}-cancel`,
            () => {
              confirming := None
              nextFocus := Some(openId)
              clearStatuses()
              onChange()
            },
          ),
          cancelId,
        )
        host->appendChild(group)
      } else {
        host->mountButton(
          makeButton(openLabel, ~id=openId, ~role=`${rolePrefix}-open`, () => {
            confirming := Some((target, scope))
            // Start on the safe choice so a repeated key press deletes nothing.
            nextFocus := Some(cancelId)
            clearStatuses()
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
    | Some((target, scope)) if scopeFor(target) != Some(scope) => confirming := None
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
    notices: lanes->Array.flatMap(lane => [lane.status, lane.unfinished.button]),
    openThread: postId => {
      closeThread()
      lanes->Array.forEach(lane =>
        if lane.unfinished.hasUnfinished() {
          lane.status->setText(ErasureResume.unfinishedMessage)
        }
      )
      threadId := Some(postId)
    },
    closeThread,
    watch,
    unwatch,
    mountControls,
    keepFocus,
    focusNext: id => nextFocus := Some(id),
    isAdmin: () => isAdmin.contents,
    signedOut: () => {
      reset()
      lanes->Array.forEach(lane => {
        lane.session = lane.session + 1
        lane.unfinished.clear()
      })
    },
    destroy: () => {
      closeThread()
      stopUnfinished()
    },
  }
}
