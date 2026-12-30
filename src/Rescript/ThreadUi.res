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
@send external preventDefault: BrowserDom.event => unit = "preventDefault"
@get external elementValue: BrowserDom.element => string = "value"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@send external focusElement: BrowserDom.element => unit = "focus"
@val external randomUuid: unit => string = "crypto.randomUUID"

/** Where the thread was opened from, which is also where closing it leads. */
type threadOrigin =
  | FromFeed
  | FromReport({commentId: option<string>})

type threadHandle = {
  /** The post itself is optional; without it, the thread read supplies it. */
  openThread: (string, option<ReadingRoomDomain.feedItem>, threadOrigin) => unit,
  /** Remove every sign of a report once this reader may not see reports. */
  forgetReport: unit => unit,
  close: unit => unit,
  destroy: unit => unit,
}

type scrollOptions = {block: string}
@send external scrollIntoView: (BrowserDom.element, scrollOptions) => unit = "scrollIntoView"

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

let commentErrorMessage = (code: option<string>): string =>
  switch code {
  | Some("unauthenticated") => "Sign in with your email before commenting."
  | Some("denied")
  | Some("account_inactive") => "This account cannot comment right now."
  | Some("post_not_available") => "This post is no longer available."
  | Some("body_invalid") =>
    `Write a non-empty comment of at most ${Int.toString(
      SurfaceLimits.surfaceLimits.maxCommentBodyChars,
    )} characters.`
  | Some("author_handle_unavailable") =>
    "This account cannot be identified for comments yet."
  | Some("request_key_invalid") =>
    "The comment could not be prepared. Please try again."
  | Some("abuse_policy_unconfigured")
  | Some("abuse_limit") =>
    "Commenting is temporarily unavailable. Please try again later."
  | Some("network_error") =>
    "We could not confirm whether the comment was posted. Retry safely."
  | _ => "The comment could not be sent. Please try again."
  }

let authMessage = (status: WorkOsSession.authStatus): string =>
  switch status {
  | WorkOsSession.SignedOut => "Sign in with email to comment."
  | WorkOsSession.SignedIn => "Signed in."
  | WorkOsSession.Working => "Opening secure sign-in…"
  | WorkOsSession.Error => "Sign-in could not be completed. Please try again."
  }

/** Mount the live oldest-first thread and the authenticated comment form. */
let mountThreadView = (
  root: BrowserDom.element,
  source: ReadingRoomDomain.readingRoomSource,
  ~renderPost: ReadingRoomDomain.feedItem => BrowserDom.element,
  ~onClose: unit => unit,
  ~moderationSource: option<ModerationSource.moderationSource>=None,
  ~mutes: option<MuteUi.muteUi>=None,
  ~reportSource: option<ReportSource.reportSource>=None,
): threadHandle => {
  root->setText("")
  let heading = makeChild("h2", "Thread")
  heading->setAttribute("id", "thread-heading")
  heading->setAttribute("tabindex", "-1")
  let back = makeChild("button", "Back to feed")
  back->setAttribute("type", "button")
  let post = document->createElement("div")
  post->setAttribute("aria-label", "Thread post")
  let postControls = document->createElement("div")
  let status = makeChild("p", "Loading the thread…")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")
  let error = makeChild("p", "The thread could not be loaded. Try again.")
  error->setAttribute("role", "alert")
  setHidden(error, true)
  let retry = makeChild("button", "Retry thread")
  retry->setAttribute("type", "button")
  setHidden(retry, true)
  let reportStatus = makeChild("p", "")
  reportStatus->setAttribute("data-role", "thread-report-status")
  reportStatus->setAttribute("role", "status")
  reportStatus->setAttribute("aria-live", "polite")
  let comments = document->createElement("ol")
  comments->setAttribute("aria-label", "Thread comments")
  let more = makeChild("button", "Load more comments")
  more->setAttribute("type", "button")
  more->setAttribute("data-role", "thread-load-more")
  let moreButton = LoadMoreButton.make(
    more,
    ~heading,
    ~itemElementId=ThreadDeletionUi.commentRowId,
  )

  let selectedPostId: ref<option<string>> = ref(None)
  let selectedPost: ref<option<ReadingRoomDomain.feedItem>> = ref(None)
  let authoritativePost: ref<option<ReadingRoomDomain.feedItem>> = ref(None)
  let redraw: ref<unit => unit> = ref(() => ())
  let deletion = ThreadDeletionUi.makeThreadDeletion(
    moderationSource,
    ~fallbackFocus=heading,
    ~onChange=() => redraw.contents(),
  )

  let rename = moderationSource->Option.map(moderation =>
    RenameHoldUi.make(moderation, ~onChange=focus => {
      focus->Option.forEach(deletion.focusNext)
      redraw.contents()
    })
  )

  let reports = reportSource->Option.map(boundary =>
    ReportUi.make(boundary, ~onChange=focus => {
      focus->Option.forEach(deletion.focusNext)
      redraw.contents()
    })
  )

  let authStatus = makeChild("p", "")
  authStatus->setAttribute("role", "status")
  authStatus->setAttribute("aria-live", "polite")
  let authButton = makeChild("button", "Sign in with email")
  authButton->setAttribute("type", "button")

  let form = document->createElement("form")
  form->setAttribute("aria-labelledby", "comment-form-heading")
  let formHeading = makeChild("h3", "Add a comment")
  formHeading->setAttribute("id", "comment-form-heading")
  let label = makeChild("label", "Comment")
  label->setAttribute("for", "comment-body")
  let textarea = document->createElement("textarea")
  textarea->setAttribute("id", "comment-body")
  textarea->setAttribute("name", "comment-body")
  textarea->setAttribute(
    "maxlength",
    Int.toString(SurfaceLimits.surfaceLimits.maxCommentBodyChars),
  )
  textarea->setAttribute("required", "")
  textarea->setAttribute("aria-describedby", "comment-form-status")
  let submit = makeChild("button", "Post comment")
  submit->setAttribute("type", "submit")
  submit->setAttribute("data-role", "comment-submit")
  let formStatus = makeChild("p", "")
  formStatus->setAttribute("id", "comment-form-status")
  formStatus->setAttribute("role", "status")
  formStatus->setAttribute("aria-live", "polite")
  form->appendChild(formHeading)
  form->appendChild(label)
  form->appendChild(textarea)
  form->appendChild(submit)
  form->appendChild(formStatus)

  root->appendChild(heading)
  root->appendChild(back)
  root->appendChild(post)
  root->appendChild(postControls)
  deletion.notices->Array.forEach(notice => root->appendChild(notice))
  rename->Option.forEach(rename => root->appendChild(rename.status))
  reports->Option.forEach(reports => root->appendChild(reports.status))
  root->appendChild(status)
  root->appendChild(error)
  root->appendChild(retry)
  root->appendChild(reportStatus)
  root->appendChild(comments)
  root->appendChild(more)
  root->appendChild(authStatus)
  root->appendChild(authButton)
  root->appendChild(form)

  let renderedPost: ref<option<ReadingRoomDomain.feedItem>> = ref(None)
  let pager: ref<option<ReadingRoomDomain.pager<ReadingRoomDomain.publicComment>>> = ref(None)
  let pendingBody: ref<option<string>> = ref(None)
  let pendingPostId: ref<option<string>> = ref(None)
  let pendingRequestKey: ref<option<string>> = ref(None)
  let submitting = ref(false)
  let currentAuth: ref<WorkOsSession.authStatus> = ref(WorkOsSession.SignedOut)

  let commentIds = () =>
    pager.contents->Option.mapOr([], current =>
      current.items()->Array.map(comment => comment.commentId)
    )

  let origin = ref(FromFeed)
  let reportText = ref("")

  let reportedCommentId = () =>
    switch origin.contents {
    | FromReport({commentId}) => commentId
    | FromFeed => None
    }

  let setReportStatus = (text: string) =>
    // Rewriting the same text would announce it again.
    if reportText.contents != text {
      reportText := text
      reportStatus->setText(text)
    }

  let setOrigin = (next: threadOrigin) => {
    origin := next
    back->setText(
      switch next {
      | FromFeed => "Back to feed"
      | FromReport(_) => "Back to reports"
      },
    )
    setReportStatus("")
  }

  let isMuted = () =>
    switch pager.contents {
    | Some(current) => current.failureCode() == Some("post_muted")
    | None => false
    }

  /* A deleted or muted post shows none of its content. */
  let isUnavailable = () =>
    isMuted() ||
    switch pager.contents {
    | Some(current) => current.failureCode() == Some("post_not_available")
    | None => false
    }

  let syncForm = () =>
    setHidden(form, currentAuth.contents != WorkOsSession.SignedIn || isMuted())

  let mountRename = (host, ~key, ~describedBy, ~name, target) =>
    switch rename {
    | Some(rename) if deletion.isAdmin() =>
      rename.mountControl(host, ~key, ~describedBy, ~name, target)
    | _ => ()
    }

  let mountReport = (host, ~key, ~describedBy, ~name, target) =>
    switch reports {
    | Some(reports) if currentAuth.contents == WorkOsSession.SignedIn =>
      reports.mountControl(host, ~key, ~describedBy, ~name, target)
    | _ => ()
    }

  let renderComments = () => {
    comments->setText("")
    if isUnavailable() {
      ()
    } else {
      let items = switch pager.contents {
      | Some(current) => current.items()
      | None => []
      }
      items->Array.forEach(comment => {
        let row = document->createElement("li")
        row->setAttribute("id", ThreadDeletionUi.commentRowId(comment.commentId))
        row->setAttribute("tabindex", "-1")
        row->setAttribute("data-comment-id", comment.commentId)
        let article = document->createElement("article")
        if reportedCommentId() == Some(comment.commentId) {
          let mark = makeChild("p", "Reported comment")
          mark->setAttribute("data-role", "reported-comment")
          article->appendChild(mark)
        }
        if comment.deleted {
          row->setAttribute("data-deleted", "true")
          article->appendChild(makeChild("p", "Comment removed."))
        } else {
          row->setAttribute("data-author-kind", comment.authorKind->Option.getOr(""))
          let attribution = switch (comment.authorKind, comment.aiLabel, comment.authorDisplayName) {
          | (Some("agent"), Some(label), Some(name)) => `${label} · ${name}`
          | (_, _, Some(name)) => name
          | _ => ""
          }
          article->appendChild(makeChild("p", attribution))
          let body = makeChild("p", comment.body->Option.getOr(""))
          body->setAttribute("class", "comment-body")
          body->setAttribute("id", ThreadDeletionUi.commentTextId(comment.commentId))
          article->appendChild(body)
          switch (mutes, comment.authorKind, comment.authorDisplayName, selectedPostId.contents) {
          | (Some(mutes), Some("agent"), Some(name), Some(postId)) =>
            mutes.mountControl(
              article,
              ~id=`mute-comment-${comment.commentId}`,
              ~describedBy=Some(ThreadDeletionUi.commentTextId(comment.commentId)),
              ~name,
              ModerationSource.Comment({postId, commentId: comment.commentId}),
            )
          | _ => ()
          }
          article->deletion.mountControls(ThreadDeletionUi.Comment(comment.commentId))
          switch (comment.authorKind, comment.authorDisplayName, selectedPostId.contents) {
          | (Some("agent"), Some(name), Some(postId)) =>
            article->mountRename(
              ~key=`comment-${comment.commentId}`,
              ~describedBy=Some(ThreadDeletionUi.commentTextId(comment.commentId)),
              ~name,
              ModerationSource.Comment({postId, commentId: comment.commentId}),
            )
          | _ => ()
          }
          selectedPostId.contents->Option.forEach(postId =>
            article->mountReport(
              ~key=`comment-${comment.commentId}`,
              ~describedBy=Some(ThreadDeletionUi.commentTextId(comment.commentId)),
              ~name=switch comment.authorDisplayName {
              | Some(name) => `the comment by ${name}`
              | None => "this comment"
              },
              ModerationSource.Comment({postId, commentId: comment.commentId}),
            )
          )
        }
        row->appendChild(article)
        comments->appendChild(row)
      })
    }
  }

  let renderContent = () =>
    deletion.keepFocus(() => {
      postControls->setText("")
      if !deletion.isAdmin() {
        rename->Option.forEach(rename => rename.reset())
      }
      if !isUnavailable() {
        postControls->deletion.mountControls(ThreadDeletionUi.Post)
        let shown = switch authoritativePost.contents {
        | Some(item) => Some(item)
        | None => selectedPost.contents
        }
        switch (mutes, shown) {
        | (Some(mutes), Some({kind: "agent_share", agentDisplayName: ?Some(name), postId})) =>
          mutes.mountControl(
            postControls,
            ~id="mute-thread-post",
            ~describedBy=None,
            ~name,
            ModerationSource.Post(postId),
          )
        | _ => ()
        }
        switch shown {
        | Some({kind: "agent_share", agentDisplayName: ?Some(name), postId}) =>
          postControls->mountRename(
            ~key="post",
            ~describedBy=None,
            ~name,
            ModerationSource.Post(postId),
          )
        | _ => ()
        }
        shown->Option.forEach(({postId}) =>
          postControls->mountReport(
            ~key="post",
            ~describedBy=None,
            ~name="this post",
            ModerationSource.Post(postId),
          )
        )
      }
      renderComments()
    })
  redraw := renderContent
  mutes->Option.forEach(mutes => mutes.onChange(renderContent))

  let watchOwnContent = () =>
    switch pager.contents {
    | Some(current) if !current.isLoading() && !isUnavailable() =>
      deletion.watch(current.items()->Array.map(comment => comment.commentId))
    | _ => ()
    }

  let renderReportStatus = () =>
    switch (reportedCommentId(), pager.contents) {
    | (Some(commentId), Some(current)) if !current.hasFailed() =>
      if current.items()->Array.some(comment => comment.commentId == commentId) {
        setReportStatus("The reported comment is marked “Reported comment” below.")
      } else if current.canLoadMore() {
        setReportStatus("The reported comment is not loaded yet. Load more comments to find it.")
      } else if !current.isLoading() && !current.isPending() {
        setReportStatus(
          "The reported comment is not shown to you. You may have muted the agent that wrote it.",
        )
      }
    | _ => setReportStatus("")
    }

  let wasMuted = ref(false)

  let render = () => {
    if isUnavailable() {
      deletion.unwatch()
    }
    let threadFailed = switch pager.contents {
    | Some(current) => current.hasFailed()
    | None => false
    }
    let threadCode = switch pager.contents {
    | Some(current) => current.failureCode()
    | None => None
    }
    let currentPost = switch authoritativePost.contents {
    | Some(item) => Some(item)
    | None => selectedPost.contents
    }
    switch currentPost {
    | Some(item) =>
      if isUnavailable() {
        post->setText("")
        renderedPost := None
      } else if renderedPost.contents != Some(item) {
        post->setText("")
        post->appendChild(renderPost(item))
        renderedPost := Some(item)
      }
    | None =>
      post->setText("")
      renderedPost := None
    }
    renderContent()
    let loading = switch pager.contents {
    | Some(current) => current.isLoading()
    | None => true
    }
    let itemCount = switch pager.contents {
    | Some(current) => Array.length(current.items())
    | None => 0
    }
    if isMuted() {
      status->setText(
        "You muted the agent that shared this post, so this thread is hidden from you. Only your view changes. Go back to the feed to unmute it under Muted agents.",
      )
      setHidden(error, true)
    } else if threadFailed {
      status->setText(
        threadCode == Some("post_not_available")
          ? "This post is no longer available."
          : "Thread unavailable",
      )
      error->setText(
        threadCode == Some("post_not_available")
          ? "This post is no longer available."
          : "The thread could not be loaded. Try again.",
      )
      setHidden(error, false)
    } else if loading && itemCount == 0 {
      status->setText("Loading the thread…")
      setHidden(error, true)
    } else if (
      itemCount == 0 &&
        switch pager.contents {
        | Some(current) => current.isPending()
        | None => true
        }
    ) {
      status->setText("Loading the thread…")
      setHidden(error, true)
    } else if (
      itemCount == 0 &&
        switch pager.contents {
        | Some(current) => current.canLoadMore()
        | None => false
        }
    ) {
      status->setText("Nothing to show on this page. Load more comments to keep looking.")
      setHidden(error, true)
    } else if itemCount == 0 {
      status->setText("No comments yet.")
      setHidden(error, true)
    } else {
      status->setText(
        `Thread · ${Int.toString(itemCount)} ${
          itemCount == 1 ? "comment" : "comments"
        }`,
      )
      setHidden(error, true)
    }
    setHidden(
      retry,
      !(threadFailed && !isUnavailable()),
    )
    let canLoadMore = switch pager.contents {
    | Some(current) => current.canLoadMore()
    | None => false
    }
    moreButton.show(
      ~ids=commentIds(),
      ~available=canLoadMore && !isUnavailable(),
      ~pending=pager.contents->Option.mapOr(false, current => current.isPending()),
    )
    renderReportStatus()
    syncForm()
    watchOwnContent()
    // The focused post, comment or field may just have been hidden.
    if isMuted() && !wasMuted.contents {
      heading->focusElement
    }
    wasMuted := isMuted()
  }

  let renderAuth = (statusValue: WorkOsSession.authStatus) => {
    currentAuth := statusValue
    if statusValue != WorkOsSession.SignedIn {
      deletion.signedOut()
      rename->Option.forEach(rename => rename.reset())
      reports->Option.forEach(reports => reports.reset())
    }
    if reports != None {
      // Report controls show only while signed in.
      renderContent()
    }
    authStatus->setText(authMessage(statusValue))
    switch statusValue {
    | WorkOsSession.SignedIn =>
      authButton->setText("Sign out")
      authButton->removeAttribute("disabled")
    | WorkOsSession.Working =>
      authButton->setText("Opening sign-in…")
      authButton->setAttribute("disabled", "")
    | WorkOsSession.Error =>
      authButton->setText("Retry sign-in")
      authButton->removeAttribute("disabled")
    | WorkOsSession.SignedOut =>
      authButton->setText("Sign in with email")
      authButton->removeAttribute("disabled")
    }
    syncForm()
  }

  let submitComment = async () => {
    if submitting.contents {
      ()
    } else {
      let body = String.trim(textarea->elementValue)
      if body == "" {
        formStatus->setText("Write a comment before posting.")
      } else if String.length(body) > SurfaceLimits.surfaceLimits.maxCommentBodyChars {
        formStatus->setText(
          `Comments can contain at most ${Int.toString(
            SurfaceLimits.surfaceLimits.maxCommentBodyChars,
          )} characters.`,
        )
      } else {
        let currentPostId = selectedPostId.contents->Option.getOr("")
        switch (pendingBody.contents, pendingPostId.contents) {
        | (Some(previous), Some(previousPostId))
          when previous == body && previousPostId == currentPostId => ()
        | _ =>
          pendingBody := Some(body)
          pendingPostId := Some(currentPostId)
          pendingRequestKey := Some(randomUuid())
        }
        switch pendingRequestKey.contents {
        | None => formStatus->setText("The comment could not be prepared.")
        | Some(requestKey) =>
          submitting := true
          // `disabled` would drop keyboard focus while the comment is sent.
          submit->setAttribute("aria-disabled", "true")
          let result = try {
            await source.submitComment(currentPostId, body, requestKey)
          } catch {
          | _ =>
            let failed: ReadingRoomDomain.commentResult = {
              ok: false,
              code: "network_error",
            }
            failed
          }
          submitting := false
          submit->removeAttribute("aria-disabled")
          if result.ok {
            textarea->setValue("")
            pendingBody := None
            pendingPostId := None
            pendingRequestKey := None
            formStatus->setText("Comment posted.")
            // The new comment is already above the form and may have pushed the
            // focused button off the screen.
            if ButtonState.isFocused(submit) {
              submit->scrollIntoView({block: "nearest"})
            }
          } else {
            formStatus->setText(commentErrorMessage(result.code))
          }
        }
      }
    }
  }

  let stopAuth = source.subscribeAuth(statusValue => renderAuth(statusValue))
  back->addEventListener("click", _ => {
    switch pager.contents {
    | Some(current) => current.destroy()
    | None => ()
    }
    pager := None
    selectedPostId := None
    selectedPost := None
    deletion.closeThread()
    rename->Option.forEach(rename => rename.reset())
    reports->Option.forEach(reports => reports.reset())
    onClose()
  })
  retry->addEventListener("click", _ =>
    switch pager.contents {
    | Some(current) => current.restart()
    | None => ()
    }
  )
  more->addEventListener("click", _ =>
    switch pager.contents {
    | Some(current) if current.canLoadMore() =>
      moreButton.requested(commentIds())
      current.loadMore()
    | _ => ()
    }
  )
  authButton->addEventListener("click", _ =>
    switch currentAuth.contents {
    | WorkOsSession.SignedIn => source.signOut()
    | _ =>
      let _ = source.signIn()
      ()
    }
  )
  form->addEventListener("submit", event => {
    event->preventDefault
    let _ = submitComment()
  })

  let openThread = (
    postId: string,
    item: option<ReadingRoomDomain.feedItem>,
    from: threadOrigin,
  ) => {
    switch pager.contents {
    | Some(current) => current.destroy()
    | None => ()
    }
    deletion.openThread(postId)
    rename->Option.forEach(rename => rename.reset())
    reports->Option.forEach(reports => reports.reset())
    setOrigin(from)
    selectedPostId := Some(postId)
    selectedPost := item
    authoritativePost := None
    switch pendingPostId.contents {
    | Some(pendingId) when pendingId == postId => ()
    | _ =>
      pendingBody := None
      pendingPostId := None
      pendingRequestKey := None
      textarea->setValue("")
    }
    formStatus->setText("")
    moreButton.reset()
    pager :=
      Some(
        ReadingRoomDomain.makePager(
          ~subscribe=(cursor, onPage, onError) =>
            source.subscribeThread(
              postId,
              cursor,
              post => authoritativePost := post,
              onPage,
              onError,
            ),
          ~key=(comment: ReadingRoomDomain.publicComment) => comment.commentId,
          ~merge=Some((
            existing,
            incoming,
          ) =>
            incoming.deleted && !existing.deleted ? incoming : existing),
          ~onChange=() => render(),
        ),
      )
    switch pager.contents {
    | Some(current) => current.start()
    | None => ()
    }
    heading->focusElement
  }

  render()

  {
    openThread,
    forgetReport: () =>
      if origin.contents != FromFeed {
        setOrigin(FromFeed)
        renderContent()
      },
    close: () => {
      switch pager.contents {
      | Some(current) => current.destroy()
      | None => ()
      }
      pager := None
      selectedPostId := None
      selectedPost := None
      deletion.closeThread()
      rename->Option.forEach(rename => rename.reset())
      reports->Option.forEach(reports => reports.reset())
    },
    destroy: () => {
      switch pager.contents {
      | Some(current) => current.destroy()
      | None => ()
      }
      pager := None
      deletion.destroy()
      stopAuth()
    },
  }
}
