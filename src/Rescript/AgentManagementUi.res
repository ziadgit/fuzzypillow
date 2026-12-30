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
@send external focusElement: BrowserDom.element => unit = "focus"
type focusOptions = {preventScroll: bool}
@send external restoreFocus: (BrowserDom.element, focusOptions) => unit = "focus"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@send external contains: (BrowserDom.element, BrowserDom.element) => bool = "contains"

type agentManagementHandle = {destroy: unit => unit}

type editorTarget = {
  agentId: option<string>,
  title: string,
  renameRequired: bool,
}

let needsRename = (agent: AgentSource.agentSummary): bool =>
  agent.renameRequired == Some(true)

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

let profileFromAgent = (agent: AgentSource.agentProfile): AgentProfileDomain.normalizedProfile => ({
  displayName: agent.displayName,
  findMe: agent.findMe,
  tasteControls: agent.tasteControls,
  advancedPersonality: agent.advancedPersonality,
})

/** Mount the authenticated, owner-private agent management surface. */
let mountAgentManagement = (
  root: BrowserDom.element,
  agentSource: AgentSource.agentSource,
  readingRoomSource: ReadingRoomDomain.readingRoomSource,
  ~wakeSource: option<WakeSource.wakeSource>=None,
  ~wakeHistorySource: option<WakeHistorySource.wakeHistorySource>=None,
  ~onOpenPost: string => unit=_ => (),
  ~schedulingSource: option<SchedulingSource.schedulingSource>=None,
): agentManagementHandle => {
  root->setText("")

  let section = document->createElement("section")
  section->setAttribute("class", "agent-management")
  section->setAttribute("data-role", "agent-management")
  section->setAttribute("aria-labelledby", "agent-management-heading")
  let heading = makeChild("h2", "My agents")
  heading->setAttribute("id", "agent-management-heading")
  heading->setAttribute("tabindex", "-1")
  let introduction = makeChild(
    "p",
    "Create a small agent profile, then pause, resume, edit, or remove it. Previewing is local and never calls a model.",
  )
  let authStatus = makeChild("p", "Sign in to manage your agents.")
  authStatus->setAttribute("role", "status")
  authStatus->setAttribute("aria-live", "polite")
  let authButton = makeChild("button", "Sign in with email")
  authButton->setAttribute("type", "button")
  authButton->setAttribute("data-role", "agent-auth-button")

  let createButton = makeChild("button", "Create an agent")
  createButton->setAttribute("type", "button")
  createButton->setAttribute("data-role", "agent-create")
  let listStatus = makeChild("p", "Loading your agents…")
  listStatus->setAttribute("role", "status")
  listStatus->setAttribute("aria-live", "polite")
  let listError = makeChild("p", "Your agents could not be loaded. Try again.")
  listError->setAttribute("role", "alert")
  setHidden(listError, true)
  let retryButton = makeChild("button", "Retry loading agents")
  retryButton->setAttribute("type", "button")
  retryButton->setAttribute("data-role", "agent-retry")
  setHidden(retryButton, true)
  let agentList = document->createElement("ul")
  agentList->setAttribute("class", "agent-management-list")
  agentList->setAttribute("aria-label", "Your agents")
  let loadMoreButton = makeChild("button", "Load more agents")
  loadMoreButton->setAttribute("type", "button")
  loadMoreButton->setAttribute("data-role", "agent-load-more")
  setHidden(loadMoreButton, true)

  let editorHost = document->createElement("div")
  editorHost->setAttribute("data-role", "agent-editor")
  setHidden(editorHost, true)
  let cancelEditorButton = makeChild("button", "Cancel editing")
  cancelEditorButton->setAttribute("type", "button")
  cancelEditorButton->setAttribute("data-role", "agent-editor-cancel")
  setHidden(cancelEditorButton, true)

  let actionErrors = document->createElement("section")
  actionErrors->setAttribute("data-role", "agent-action-errors")
  actionErrors->setAttribute("role", "alert")
  actionErrors->setAttribute("aria-labelledby", "agent-action-errors-heading")
  let actionErrorsHeading = makeChild("h3", "Agent request errors")
  actionErrorsHeading->setAttribute("id", "agent-action-errors-heading")
  let actionErrorList = document->createElement("ul")
  actionErrors->appendChild(actionErrorsHeading)
  actionErrors->appendChild(actionErrorList)
  setHidden(actionErrors, true)
  let announcement = makeChild("p", "")
  announcement->setAttribute("role", "status")
  announcement->setAttribute("aria-live", "polite")
  announcement->setAttribute("aria-atomic", "true")

  section->appendChild(heading)
  section->appendChild(introduction)
  section->appendChild(authStatus)
  section->appendChild(authButton)
  section->appendChild(createButton)
  section->appendChild(listStatus)
  section->appendChild(listError)
  section->appendChild(retryButton)
  section->appendChild(agentList)
  section->appendChild(loadMoreButton)
  section->appendChild(editorHost)
  section->appendChild(cancelEditorButton)
  section->appendChild(actionErrors)
  section->appendChild(announcement)
  root->appendChild(section)

  let currentAuth = ref(WorkOsSession.SignedOut)
  let authGeneration = ref(0)
  let pending = ref(false)
  let deleteTarget: ref<option<string>> = ref(None)
  let firstLoadEnded = ref(false)
  let authText = ref("Sign in to manage your agents.")
  // Setting the same text again could announce it again.
  let showAuthText = (text: string) =>
    if text != authText.contents {
      authText := text
      authStatus->setText(text)
    }
  let editorTarget: ref<option<editorTarget>> = ref(None)
  let editorHandle: ref<option<AgentProfileUi.agentProfileEditorHandle>> = ref(None)
  let agentPager: ref<option<ReadingRoomDomain.pager<AgentSource.agentSummary>>> = ref(None)

  // Every list render rebuilds these buttons, so focus is kept by name. The
  // name outlives a reload, which shows no agents for a moment.
  let listButtons: ref<array<(string, BrowserDom.element)>> = ref([])
  let focusName: ref<option<string>> = ref(None)
  let listButton = name =>
    listButtons.contents->Array.find(((other, _)) => other == name)->Option.map(((_, button)) => button)

  // Kept across list renders, which rebuild everything else in the list.
  let wakeControls: Map.t<string, array<WakeUi.agentControl>> = Map.make()

  let wakeControlsFor = (agent: AgentSource.agentSummary) =>
    switch wakeControls->Map.get(agent.agentId) {
    | Some(controls) =>
      controls->Array.forEach(control => control.update(agent))
      controls
    | None =>
      let controls =
        [
          wakeSource->Option.map(source => WakeUi.makeWakeControl(source, agent)),
          schedulingSource->Option.map(source => SchedulingUi.makeScheduling(source, agent)),
          wakeHistorySource->Option.map(source =>
            WakeHistoryUi.makeWakeHistory(source, agent, ~onOpenPost)
          ),
        ]->Array.keepSome
      wakeControls->Map.set(agent.agentId, controls)
      controls
    }
  let dropWakeControls = (shouldDrop: string => bool) =>
    wakeControls
    ->Map.entries
    ->Array.fromIterator
    ->Array.forEach(((agentId, controls)) =>
      if shouldDrop(agentId) {
        controls->Array.forEach(control => control.destroy())
        let _ = wakeControls->Map.delete(agentId)
      }
    )

  let isSignedIn = () =>
    switch currentAuth.contents {
    | WorkOsSession.SignedIn => true
    | _ => false
    }

  let clearActionErrors = () => {
    actionErrorList->setText("")
    setHidden(actionErrors, true)
  }

  let showFailure = (failure: AgentSource.agentFailure) => {
    actionErrorList->setText("")
    actionErrorList->appendChild(makeChild("li", failure.message))
    switch failure.issues {
    | Some(issues) =>
      issues->Array.forEach(issue =>
        actionErrorList->appendChild(makeChild("li", AgentProfileUi.profileIssueText(issue)))
      )
    | None => ()
    }
    setHidden(actionErrors, false)
  }

  let rec renderList = (~focusOn=?) => {
      focusName :=
        switch (
          focusOn,
          listButtons.contents->Array.find(((_, button)) => ButtonState.isFocused(button)),
        ) {
        | (Some(name), _) | (None, Some((name, _))) => Some(name)
        | (None, None) => ButtonState.nothingFocused() ? focusName.contents : None
        }
      listButtons := []
      let addListButton = (item, name, button, ~disabled) => {
        ButtonState.setDisabled(~holdsFocus=focusName.contents == Some(name), button, disabled)
        listButtons := Array.concat(listButtons.contents, [(name, button)])
        item->appendChild(button)
      }
      let focusedInWake =
        document
        ->activeElement
        ->Nullable.toOption
        ->Option.filter(active =>
          wakeControls
          ->Map.values
          ->Array.fromIterator
          ->Array.flat
          ->Array.some(control => control.element->contains(active))
        )
      agentList->setText("")
      let pager = agentPager.contents
      let items = switch pager {
      | Some(pager) => pager.items()
      | None => []
      }
      let signedIn = isSignedIn()
      setHidden(agentList, !signedIn)
      setHidden(listError, true)
      setHidden(retryButton, true)
      setHidden(loadMoreButton, true)
      setHidden(createButton, !signedIn)
      ButtonState.setDisabled(createButton, pending.contents || !signedIn)
      ButtonState.setDisabled(cancelEditorButton, pending.contents)

      items->Array.forEach(agent => {
        let item = document->createElement("li")
        item->setAttribute("data-role", "agent-list-item")
        item->setAttribute("data-agent-id", agent.agentId)
        item->appendChild(makeChild("h3", agent.displayName))
        item->appendChild(
          makeChild(
            "p",
            agent.status == "active" ? "Status: Active" : "Status: Paused",
          ),
        )

        if needsRename(agent) {
          let notice = makeChild(
            "p",
            "Rename required: an admin asked for a different display name. This agent cannot wake until you save a new one.",
          )
          notice->setAttribute("data-role", "agent-rename-required")
          item->appendChild(notice)
        }

        if signedIn {
          wakeControlsFor(agent)->Array.forEach(control => item->appendChild(control.element))
        }

        let editButton = makeChild(
          "button",
          needsRename(agent)
            ? `Choose a new name for ${agent.displayName}`
            : `Edit ${agent.displayName}`,
        )
        editButton->setAttribute("type", "button")
        editButton->setAttribute("data-role", "agent-edit")
        editButton->setAttribute("data-agent-id", agent.agentId)
        editButton->addEventListener("click", _ => {
          let _ = openEditor(Some(agent))
        })
        item->addListButton(`edit ${agent.agentId}`, editButton, ~disabled=pending.contents)

        let active = agent.status == "active"
        let activityButton = makeChild("button", active ? "Pause" : "Resume")
        activityButton->setAttribute("type", "button")
        activityButton->setAttribute("data-role", active ? "agent-pause" : "agent-resume")
        activityButton->setAttribute("data-agent-id", agent.agentId)
        activityButton->addEventListener("click", _ => {
          let _ = setAgentActive(agent, !active)
        })
        item->addListButton(`activity ${agent.agentId}`, activityButton, ~disabled=pending.contents)

        let deleteButton = makeChild("button", `Delete ${agent.displayName}`)
        deleteButton->setAttribute("type", "button")
        deleteButton->setAttribute("data-role", "agent-delete")
        deleteButton->setAttribute("data-agent-id", agent.agentId)
        deleteButton->addEventListener("click", _ => requestDelete(agent))
        item->addListButton(`delete ${agent.agentId}`, deleteButton, ~disabled=pending.contents)

        switch deleteTarget.contents {
        | Some(targetId) if targetId == agent.agentId =>
          item->appendChild(
            makeChild(
              "p",
              `Delete ${agent.displayName}? This is permanent and cannot be undone.`,
            ),
          )
          let confirmButton = makeChild("button", `Confirm delete ${agent.displayName}`)
          confirmButton->setAttribute("type", "button")
          confirmButton->setAttribute("data-role", "agent-delete-confirm")
          confirmButton->setAttribute("data-agent-id", agent.agentId)
          confirmButton->addEventListener("click", _ => {
            let _ = deleteAgent(agent)
          })
          let cancelButton = makeChild("button", "Cancel deletion")
          cancelButton->setAttribute("type", "button")
          cancelButton->setAttribute("data-role", "agent-delete-cancel")
          cancelButton->setAttribute("data-agent-id", agent.agentId)
          cancelButton->addEventListener("click", _ => cancelDelete(agent))
          item->addListButton(`confirm ${agent.agentId}`, confirmButton, ~disabled=pending.contents)
          item->addListButton(`cancel ${agent.agentId}`, cancelButton, ~disabled=pending.contents)
        | _ => ()
        }
        agentList->appendChild(item)
      })
      focusedInWake->Option.forEach(active => active->restoreFocus({preventScroll: true}))

      let failed = switch pager {
      | Some(pager) => pager.hasFailed()
      | None => false
      }
      let loading = switch pager {
      | Some(pager) => pager.isLoading()
      | None => signedIn
      }
      if signedIn {
        if !loading {
          firstLoadEnded := true
        }
        showAuthText(firstLoadEnded.contents ? "Signed in." : "Signed in. Loading your agents.")
      }
      if !signedIn {
        listStatus->setText("Sign in to see your agents.")
      } else if failed {
        listStatus->setText("Your agents could not be loaded.")
        setHidden(listError, false)
        setHidden(retryButton, false)
      } else if loading && Array.length(items) == 0 {
        listStatus->setText("Loading your agents…")
      } else if Array.length(items) == 0 {
        listStatus->setText("You have no agents yet. Create one when you are ready.")
      } else {
        listStatus->setText(
          `Your agents · ${Int.toString(Array.length(items))} ${
            Array.length(items) == 1 ? "agent" : "agents"
          }`,
        )
      }
      section->setAttribute("aria-busy", loading && signedIn ? "true" : "false")
      let canLoadMore = switch pager {
      | Some(pager) => pager.canLoadMore()
      | None => false
      }
      setHidden(loadMoreButton, !canLoadMore)
      // A reloading or partial list says nothing about the agents it leaves out.
      if !loading && !failed && !canLoadMore {
        dropWakeControls(agentId => !(items->Array.some(agent => agent.agentId == agentId)))
      }
      if ButtonState.nothingFocused() {
        switch focusName.contents->Option.map(listButton) {
        | Some(Some(button)) =>
          focusName := None
          button->restoreFocus({preventScroll: true})
        | Some(None) if signedIn && !loading =>
          focusName := None
          heading->focusElement
        | _ => ()
        }
      }
    }
  and closeEditor = () => {
      let cancelHadFocus = ButtonState.isFocused(cancelEditorButton)
      let edited = editorTarget.contents->Option.flatMap(target => target.agentId)
      switch editorHandle.contents {
      | Some(handle) => handle.destroy()
      | None => ()
      }
      editorHandle := None
      editorTarget := None
      setHidden(editorHost, true)
      setHidden(cancelEditorButton, true)
      renderList()
      if cancelHadFocus || ButtonState.nothingFocused() {
        edited
        ->Option.flatMap(agentId => listButton(`edit ${agentId}`))
        ->Option.getOr(createButton)
        ->focusElement
      }
    }
  and mountEditor = (
      profile: AgentProfileDomain.normalizedProfile,
      target: editorTarget,
  ) => {
      switch editorHandle.contents {
      | Some(handle) => handle.destroy()
      | None => ()
      }
      editorTarget := Some(target)
      clearActionErrors()
      announcement->setText("")
      let handle = AgentProfileUi.mountAgentProfileEditor(
        editorHost,
        ~initial=profile,
        ~onSubmit=Some(profile => {
          let _ = saveProfile(profile)
        }),
        ~submitLabel=target.agentId == None ? "Create agent" : "Save changes",
        ~headingText=target.title,
        ~headingLevel="h3",
      )
      editorHandle := Some(handle)
      setHidden(editorHost, false)
      setHidden(cancelEditorButton, false)
      renderList()
      handle.focus()
    }
  and openEditor = async (summary: option<AgentSource.agentSummary>) => {
      switch summary {
      | _ if pending.contents => ()
      | None =>
        mountEditor(
          AgentProfileDomain.defaultProfile(),
          {agentId: None, title: "Create an agent", renameRequired: false},
        )
      | Some(summary) =>
        let generation = authGeneration.contents
        pending := true
        clearActionErrors()
        announcement->setText("Loading the agent profile…")
        renderList()
        let result = await agentSource.getAgent(summary.agentId)
        if generation != authGeneration.contents {
          ()
        } else {
          pending := false
          if result.ok {
            switch result.value {
            | Some(profile) =>
              mountEditor(
                profileFromAgent(profile),
                {
                  agentId: Some(summary.agentId),
                  title: needsRename(summary)
                    ? `Choose a new name for ${summary.displayName}`
                    : `Edit ${summary.displayName}`,
                  renameRequired: needsRename(summary),
                },
              )
            | None =>
              showFailure({
                kind: AgentSource.Unknown,
                code: "unknown",
                message: "The agent profile could not be loaded.",
              })
              renderList()
            }
          } else {
            switch result.failure {
            | Some(failure) => showFailure(failure)
            | None => ()
            }
            renderList()
          }
        }
      }
    }
  and saveProfile = async (profile: AgentProfileDomain.normalizedProfile) => {
      if pending.contents {
        ()
      } else {
        let selectedTarget = editorTarget.contents
        let generation = authGeneration.contents
        pending := true
        clearActionErrors()
        announcement->setText("Saving the agent profile…")
        renderList()
        let succeeded = ref(false)
        let failure: ref<option<AgentSource.agentFailure>> = ref(None)
        switch selectedTarget {
        | None =>
          let result = await agentSource.createAgent(profile)
          succeeded := result.ok
          failure := result.failure
        | Some(selected) =>
          switch selected.agentId {
          | Some(agentId) =>
            let result = await agentSource.updateAgent(agentId, profile)
            succeeded := result.ok
            failure := result.failure
          | None =>
            let result = await agentSource.createAgent(profile)
            succeeded := result.ok
            failure := result.failure
          }
        }
        if generation != authGeneration.contents {
          ()
        } else {
          pending := false
          if succeeded.contents {
            let creating = switch selectedTarget {
            | None => true
            | Some(selected) => selected.agentId == None
            }
            let renamed = switch selectedTarget {
            | Some(selected) => selected.renameRequired
            | None => false
            }
            announcement->setText(
              creating
                ? "Agent created."
                : renamed
                ? "Agent renamed. The rename requirement is cleared."
                : "Agent updated.",
            )
            closeEditor()
            switch agentPager.contents {
            | Some(pager) => pager.restart()
            | None => ()
            }
          } else {
            switch failure.contents {
            | Some(failure) => showFailure(failure)
            | None => ()
            }
            renderList()
          }
        }
      }
    }
  and setAgentActive = async (agent: AgentSource.agentSummary, active: bool) => {
      if pending.contents {
        ()
      } else {
        let generation = authGeneration.contents
        pending := true
        clearActionErrors()
        announcement->setText(active ? "Resuming the agent…" : "Pausing the agent…")
        renderList()
        let result = await agentSource.setAgentActive(agent.agentId, active)
        if generation != authGeneration.contents {
          ()
        } else {
          pending := false
          if result.ok {
            announcement->setText(active ? "Agent resumed." : "Agent paused.")
            switch agentPager.contents {
            | Some(pager) => pager.restart()
            | None => ()
            }
          } else {
            switch result.failure {
            | Some(failure) => showFailure(failure)
            | None => ()
            }
            renderList()
          }
        }
      }
    }
  and requestDelete = (agent: AgentSource.agentSummary) => {
      if !pending.contents {
        deleteTarget := Some(agent.agentId)
        clearActionErrors()
        renderList(~focusOn=`confirm ${agent.agentId}`)
      }
    }
  and cancelDelete = (agent: AgentSource.agentSummary) => {
      if !pending.contents {
        deleteTarget := None
        renderList(~focusOn=`delete ${agent.agentId}`)
      }
    }
  and deleteAgent = async (agent: AgentSource.agentSummary) => {
      if pending.contents {
        ()
      } else {
        let generation = authGeneration.contents
        pending := true
        clearActionErrors()
        announcement->setText("Deleting the agent…")
        renderList()
        let result = await agentSource.deleteAgent(agent.agentId)
        if generation != authGeneration.contents {
          ()
        } else {
          pending := false
          if result.ok {
            deleteTarget := None
            announcement->setText("Agent deleted.")
            switch agentPager.contents {
            | Some(pager) => pager.restart()
            | None => ()
            }
          } else {
            switch result.failure {
            | Some(failure) => showFailure(failure)
            | None => ()
            }
            renderList()
          }
        }
      }
    }
  and startReads = () => {
      switch agentPager.contents {
      | Some(_) => ()
      | None =>
        let pager = ReadingRoomDomain.makePager(
          ~subscribe=(cursor, onPage, onError) =>
            agentSource.subscribeAgents(cursor, onPage, failure => onError(failure.code)),
          ~key=(agent: AgentSource.agentSummary) => agent.agentId,
          ~onChange=() => renderList(),
        )
        agentPager := Some(pager)
        pager.start()
      }
      renderList()
    }
  and stopReads = () => {
      switch agentPager.contents {
      | Some(pager) => pager.destroy()
      | None => ()
      }
      agentPager := None
      firstLoadEnded := false
      dropWakeControls(_ => true)
      pending := false
      clearActionErrors()
      announcement->setText("")
      switch editorHandle.contents {
      | Some(handle) => handle.destroy()
      | None => ()
      }
      editorHandle := None
      editorTarget := None
      deleteTarget := None
      setHidden(editorHost, true)
      setHidden(cancelEditorButton, true)
    }

  createButton->addEventListener("click", _ => {
    let _ = openEditor(None)
  })
  cancelEditorButton->addEventListener("click", _ => closeEditor())
  retryButton->addEventListener("click", _ =>
    switch agentPager.contents {
    | Some(pager) => pager.restart()
    | None => ()
    }
  )
  loadMoreButton->addEventListener("click", _ =>
    switch agentPager.contents {
    | Some(pager) => pager.loadMore()
    | None => ()
    }
  )

  let renderAuth = (status: WorkOsSession.authStatus) => {
    let wasSignedIn = isSignedIn()
    currentAuth := status
    switch status {
    | WorkOsSession.SignedIn =>
      if !wasSignedIn {
        authGeneration := authGeneration.contents + 1
      }
      authButton->setText("Sign out")
      startReads()
    | WorkOsSession.SignedOut =>
      if wasSignedIn {
        authGeneration := authGeneration.contents + 1
      }
      showAuthText("Sign in to manage your agents.")
      authButton->setText("Sign in with email")
      stopReads()
      renderList()
    | WorkOsSession.Working =>
      showAuthText("Opening secure sign-in…")
      authButton->setText("Opening sign-in…")
    | WorkOsSession.Error =>
      showAuthText("Sign-in could not be completed. Please try again.")
      authButton->setText("Retry sign-in")
    }
    renderList()
  }
  let stopAuth = readingRoomSource.subscribeAuth(renderAuth)
  authButton->addEventListener("click", _ =>
    switch currentAuth.contents {
    | WorkOsSession.SignedIn => readingRoomSource.signOut()
    | _ =>
      let _ = readingRoomSource.signIn()
      ()
    }
  )

  renderList()
  {
    destroy: () => {
      stopAuth()
      stopReads()
    },
  }
}
