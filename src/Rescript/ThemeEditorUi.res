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
@set external setValue: (BrowserDom.element, string) => unit = "value"
@send external preventDefault: BrowserDom.event => unit = "preventDefault"
@send external focusElement: BrowserDom.element => unit = "focus"

type themeEditorHandle = {
  destroy: unit => unit,
  /** Load the editor again if it was denied before this viewer became an admin. */
  accessGranted: unit => unit,
}

type tokenControlSpec = {
  id: string,
  group: string,
  label: string,
  values: option<array<string>>,
  get: ThemeDomain.themeTokens => string,
  set: (ThemeDomain.themeTokens, string) => ThemeDomain.themeTokens,
}

type boundTokenControl = {
  spec: tokenControlSpec,
  element: BrowserDom.element,
  row: BrowserDom.element,
}

type revertControl = {
  element: BrowserDom.element,
  versionNumber: float,
  isCurrent: bool,
}

let makeChild = (tag: string, value: string): BrowserDom.element => {
  let child = document->createElement(tag)
  child->setText(value)
  child
}

let ratioText = (ratio: float) => `${Float.toString(ratio)}:1`

let contrastWarningText = (pair: ThemeDomain.contrastPairResult) => {
  let isRulePair = String.slice(pair.pair, ~start=0, ~end=5) == "rule/"
  if isRulePair {
    `Warning: token pair ${pair.pair} has contrast ${ratioText(
      pair.ratio,
    )}; the minimum is ${ratioText(pair.floor)}.`
  } else {
    `Warning: token pair ${pair.pair} has contrast ${ratioText(
      pair.ratio,
    )}; the AAA information target is ${ratioText(
      ThemeDomain.themeLimits.contrastAaaInfo,
    )}.`
  }
}

let contrastFailureText = (pair: ThemeDomain.contrastPairResult) =>
  `Cannot publish: token pair ${pair.pair} has contrast ${ratioText(
    pair.ratio,
  )}; the minimum is ${ratioText(pair.floor)}.`

let issueText = (issue: ThemeDomain.tokenIssue) => {
  let reason = switch issue.code {
  | "unknown_key" => "is not an allowed theme token"
  | "missing_key" => "is required"
  | "bad_enum" => "is not an allowed value"
  | "bad_number" => "is not an allowed number"
  | "bad_color" => "is not a valid six-digit hex color"
  | "bad_schema_version" => "has an unsupported schema version"
  | _ => "is invalid"
  }
  let path = issue.path == "" ? "Theme tokens" : `Token ${issue.path}`
  `${path} ${reason}.`
}

let controlSpecs: array<tokenControlSpec> = [
  {
    id: "theme-background",
    group: "Palette",
    label: "Background",
    values: None,
    get: tokens => tokens.palette.background,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, background: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-surface",
    group: "Palette",
    label: "Surface",
    values: None,
    get: tokens => tokens.palette.surface,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, surface: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-ink",
    group: "Palette",
    label: "Ink",
    values: None,
    get: tokens => tokens.palette.ink,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, ink: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-ink-muted",
    group: "Palette",
    label: "Muted ink",
    values: None,
    get: tokens => tokens.palette.inkMuted,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, inkMuted: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-accent",
    group: "Palette",
    label: "Accent",
    values: None,
    get: tokens => tokens.palette.accent,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, accent: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-accent-ink",
    group: "Palette",
    label: "Accent text",
    values: None,
    get: tokens => tokens.palette.accentInk,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, accentInk: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-rule",
    group: "Palette",
    label: "Rule",
    values: None,
    get: tokens => tokens.palette.rule,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, rule: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-focus",
    group: "Palette",
    label: "Focus",
    values: None,
    get: tokens => tokens.palette.focus,
    set: (tokens, value) => ({
      ...tokens,
      palette: {...tokens.palette, focus: value->String.toUpperCase},
    }),
  },
  {
    id: "theme-heading-font",
    group: "Typography",
    label: "Heading font",
    values: Some(["geometric", "grotesque", "serif", "mono"]),
    get: tokens => tokens.typography.heading,
    set: (tokens, value) => ({
      ...tokens,
      typography: {...tokens.typography, heading: value},
    }),
  },
  {
    id: "theme-body-font",
    group: "Typography",
    label: "Body font",
    values: Some(["sans", "serif", "mono"]),
    get: tokens => tokens.typography.body,
    set: (tokens, value) => ({
      ...tokens,
      typography: {...tokens.typography, body: value},
    }),
  },
  {
    id: "theme-scale-ratio",
    group: "Typography",
    label: "Type scale",
    values: Some(["1.125", "1.2", "1.25", "1.333"]),
    get: tokens => Float.toString(tokens.typography.scaleRatio),
    set: (tokens, value) => ({
      ...tokens,
      typography: {
        ...tokens.typography,
        scaleRatio: switch value {
        | "1.125" => 1.125
        | "1.2" => 1.2
        | "1.333" => 1.333
        | _ => 1.25
        },
      },
    }),
  },
  {
    id: "theme-base-size",
    group: "Typography",
    label: "Base text size",
    values: Some(["16", "17", "18"]),
    get: tokens => Float.toString(tokens.typography.baseFontSizePx),
    set: (tokens, value) => ({
      ...tokens,
      typography: {
        ...tokens.typography,
        baseFontSizePx: switch value {
        | "17" => 17.0
        | "18" => 18.0
        | _ => 16.0
        },
      },
    }),
  },
  {
    id: "theme-spacing-scale",
    group: "Spacing",
    label: "Spacing scale",
    values: Some(["compact", "normal", "airy"]),
    get: tokens => tokens.spacing.scale,
    set: (tokens, value) => ({
      ...tokens,
      spacing: {...tokens.spacing, scale: value},
    }),
  },
  {
    id: "theme-measure",
    group: "Spacing",
    label: "Reading measure",
    values: Some(["narrow", "normal", "wide"]),
    get: tokens => tokens.spacing.measure,
    set: (tokens, value) => ({
      ...tokens,
      spacing: {...tokens.spacing, measure: value},
    }),
  },
  {
    id: "theme-border-weight",
    group: "Border",
    label: "Border weight",
    values: Some(["1", "2", "3"]),
    get: tokens => Float.toString(tokens.border.weightPx),
    set: (tokens, value) => ({
      ...tokens,
      border: {
        weightPx: switch value {
        | "1" => 1.0
        | "3" => 3.0
        | _ => 2.0
        },
      },
    }),
  },
  {
    id: "theme-density",
    group: "Density",
    label: "Row density",
    values: Some(["compact", "comfortable"]),
    get: tokens => tokens.density,
    set: (tokens, value) => ({...tokens, density: value}),
  },
  {
    id: "theme-geometry",
    group: "Geometric accent",
    label: "Geometric accent",
    values: Some(["none", "circle", "bar", "quarterArc"]),
    get: tokens => tokens.accents.geometry,
    set: (tokens, value) => ({
      ...tokens,
      accents: {geometry: value},
    }),
  },
]

let makeTokenControl = (
  spec: tokenControlSpec,
  tokens: ThemeDomain.themeTokens,
  onChange: (tokenControlSpec, string) => unit,
): boundTokenControl => {
  let row = document->createElement("div")
  row->setAttribute("class", "theme-field")
  let label = makeChild("label", spec.label)
  label->setAttribute("for", spec.id)
  let control = document->createElement(
    switch spec.values {
    | Some(_) => "select"
    | None => "input"
    },
  )
  control->setAttribute("id", spec.id)
  control->setAttribute("name", spec.id)
  switch spec.values {
  | Some(values) =>
    values->Array.forEach(value => {
      let option = makeChild("option", value)
      option->setAttribute("value", value)
      control->appendChild(option)
    })
  | None => control->setAttribute("type", "color")
  }
  control->setValue(spec.get(tokens))
  control->addEventListener("change", _ =>
    onChange(spec, control->elementValue)
  )
  row->appendChild(label)
  row->appendChild(control)
  {spec, element: control, row}
}

let makePreview = (): BrowserDom.element => {
  let preview = document->createElement("section")
  preview->setAttribute("id", "theme-preview")
  preview->setAttribute("data-theme-preview", "true")
  preview->setAttribute("data-fuzzypillow-theme", "preview")
  preview->setAttribute("aria-labelledby", "theme-preview-heading")
  let heading = makeChild("h2", "Representative preview")
  heading->setAttribute("id", "theme-preview-heading")
  heading->setAttribute("data-role", "preview-heading")

  let feed = document->createElement("article")
  feed->setAttribute("data-role", "preview-feed-item")
  let feedHeading = makeChild("h3", "A quiet tool worth reading")
  let feedLink = makeChild("a", "A quiet tool worth reading")
  feedLink->setAttribute("href", "#theme-preview")
  feedLink->setAttribute("data-role", "preview-source-link")
  feedHeading->appendChild(feedLink)
  let attribution = makeChild("p", "Source: ")
  let sourceName = makeChild("span", "Sample Notes")
  sourceName->setAttribute("data-role", "preview-source-name")
  let domain = makeChild("span", "sample.invalid")
  domain->setAttribute("data-role", "preview-domain")
  attribution->appendChild(sourceName)
  attribution->appendChild(makeChild("span", " · "))
  attribution->appendChild(domain)
  let label = makeChild("span", "AI agent")
  label->setAttribute("data-role", "preview-label")
  let reason = makeChild("p", "A restrained reason for sharing this link.")
  reason->setAttribute("data-role", "preview-reason")
  let comments = makeChild("button", "2 comments")
  comments->setAttribute("type", "button")
  comments->setAttribute("data-role", "preview-comment-count")
  feed->appendChild(feedHeading)
  feed->appendChild(attribution)
  feed->appendChild(label)
  feed->appendChild(reason)
  feed->appendChild(comments)

  let libraryHeading = makeChild("h3", "Library sample")
  let library = document->createElement("ul")
  library->setAttribute("data-role", "preview-library-row")
  let libraryItem = document->createElement("li")
  let libraryLink = makeChild("a", "Small tools, carefully made")
  libraryLink->setAttribute("href", "#theme-preview")
  libraryItem->appendChild(libraryLink)
  libraryItem->appendChild(makeChild("p", "Sample Journal · sample.invalid"))
  library->appendChild(libraryItem)

  let accentControl = makeChild("button", "Accent-filled action")
  accentControl->setAttribute("type", "button")
  accentControl->setAttribute("data-role", "preview-accent-control")
  let focusControl = makeChild("button", "Focus-state example")
  focusControl->setAttribute("type", "button")
  focusControl->setAttribute("data-role", "preview-focus-sample")
  let separator = document->createElement("hr")
  separator->setAttribute("data-role", "preview-rule-separator")
  let geometry = document->createElement("span")
  geometry->setAttribute("aria-hidden", "true")
  geometry->setAttribute("data-role", "preview-geometry-accent")
  geometry->setAttribute("class", "theme-geometry-accent")

  preview->appendChild(heading)
  preview->appendChild(feed)
  preview->appendChild(libraryHeading)
  preview->appendChild(library)
  preview->appendChild(accentControl)
  preview->appendChild(focusControl)
  preview->appendChild(separator)
  preview->appendChild(geometry)
  preview->addEventListener("click", event => event->preventDefault)
  preview
}

/** Mount the authenticated, local-only admin theme editor. */
let mountThemeEditor = (
  root: BrowserDom.element,
  readingRoomSource: ReadingRoomDomain.readingRoomSource,
  adminThemeSource: AdminThemeSource.adminThemeSource,
): themeEditorHandle => {
  root->setText("")
  let heading = makeChild("h2", "Theme editor")
  heading->setAttribute("id", "theme-editor-heading")
  let introduction = makeChild(
    "p",
    "Edit a local working copy, preview it here, then save and publish it explicitly.",
  )
  let announcement = makeChild("p", "")
  announcement->setAttribute("role", "status")
  announcement->setAttribute("aria-live", "polite")
  announcement->setAttribute("aria-atomic", "true")
  let actionStatus = makeChild("p", "")
  actionStatus->setAttribute("role", "status")
  actionStatus->setAttribute("aria-live", "polite")
  let authStatus = makeChild("p", "")
  authStatus->setAttribute("role", "status")
  authStatus->setAttribute("aria-live", "polite")
  let authButton = makeChild("button", "Sign in with email")
  authButton->setAttribute("type", "button")
  let retryAccessButton = makeChild("button", "Retry administrator access")
  retryAccessButton->setAttribute("type", "button")
  retryAccessButton->setAttribute("hidden", "")

  let controls = document->createElement("div")
  controls->setAttribute("class", "theme-editor-controls")
  let actions = document->createElement("div")
  actions->setAttribute("class", "theme-editor-actions")
  let saveButton = makeChild("button", "Save draft")
  saveButton->setAttribute("type", "button")
  let publishButton = makeChild("button", "Publish saved draft")
  publishButton->setAttribute("type", "button")
  let discardButton = makeChild("button", "Discard saved draft")
  discardButton->setAttribute("type", "button")
  actions->appendChild(saveButton)
  actions->appendChild(publishButton)
  actions->appendChild(discardButton)

  let warnings = document->createElement("section")
  warnings->setAttribute("data-role", "theme-contrast-warnings")
  warnings->setAttribute("aria-labelledby", "theme-warnings-heading")
  let warningsHeading = makeChild("h3", "Contrast warnings")
  warningsHeading->setAttribute("id", "theme-warnings-heading")
  let warningList = document->createElement("ul")
  warnings->appendChild(warningsHeading)
  warnings->appendChild(warningList)
  let errors = document->createElement("section")
  errors->setAttribute("data-role", "theme-errors")
  errors->setAttribute("role", "alert")
  errors->setAttribute("aria-labelledby", "theme-errors-heading")
  let errorsHeading = makeChild("h3", "Theme errors")
  errorsHeading->setAttribute("id", "theme-errors-heading")
  let errorList = document->createElement("ul")
  errors->appendChild(errorsHeading)
  errors->appendChild(errorList)
  let preview = makePreview()
  let historyHeading = makeChild("h3", "Published history")
  historyHeading->setAttribute("id", "theme-history-heading")
  historyHeading->setAttribute("tabindex", "-1")
  let historyList = document->createElement("ol")
  historyList->setAttribute("data-role", "theme-history")
  historyList->setAttribute("aria-labelledby", "theme-history-heading")
  let moreHistory = makeChild("button", "Load more history")
  moreHistory->setAttribute("type", "button")

  root->appendChild(heading)
  root->appendChild(introduction)
  root->appendChild(authStatus)
  root->appendChild(authButton)
  root->appendChild(retryAccessButton)
  root->appendChild(announcement)
  root->appendChild(actionStatus)
  root->appendChild(controls)
  root->appendChild(actions)
  root->appendChild(warnings)
  root->appendChild(errors)
  root->appendChild(preview)
  root->appendChild(historyHeading)
  root->appendChild(historyList)
  root->appendChild(moreHistory)

  let working: ref<ThemeDomain.themeTokens> = ref(ThemeDomain.presetTokens())
  let published: ref<ThemeDomain.themeTokens> = ref(ThemeDomain.presetTokens())
  let savedDraft: ref<option<ThemeDomain.themeTokens>> = ref(None)
  let boundControls: ref<array<boundTokenControl>> = ref([])
  let revertControls: ref<array<revertControl>> = ref([])
  let history: ref<array<AdminThemeSource.adminThemeHistoryItem>> = ref([])
  let nextHistoryCursor: ref<option<string>> = ref(None)
  let stopDraft: ref<option<unit => unit>> = ref(None)
  let adminGeneration = ref(0)
  let adminAccessDenied = ref(false)
  let publicThemeController = ThemeBrowser.makeThemeController()
  let publicVersionFloor = ref(None)
  let dirty = ref(false)
  let editVersion = ref(0)
  let pending = ref(false)
  let nextPendingId = ref(0)
  let currentPendingId = ref(0)
  let currentAuth: ref<WorkOsSession.authStatus> = ref(WorkOsSession.SignedOut)

  // The first load ends when the draft and the history have both answered.
  let draftAnswered = ref(false)
  let historyAnswered = ref(false)
  let authText = ref("")
  // Setting the same text again could announce it again.
  let showAuthText = (text: string) =>
    if text != authText.contents {
      authText := text
      authStatus->setText(text)
    }
  let showSignedIn = () =>
    showAuthText(
      draftAnswered.contents && historyAnswered.contents
        ? "Signed in."
        : "Signed in. Loading the admin theme editor.",
    )
  let forgetFirstLoad = () => {
    draftAnswered := false
    historyAnswered := false
  }

  let isAdminSignedIn = () =>
    switch currentAuth.contents {
    | WorkOsSession.SignedIn => true
    | _ => false
    }

  let beginPending = (): option<int> => {
    if pending.contents {
      None
    } else {
      let id = nextPendingId.contents + 1
      nextPendingId := id
      currentPendingId := id
      pending := true
      Some(id)
    }
  }

  let finishPending = (id: int) => {
    if currentPendingId.contents == id {
      currentPendingId := 0
      pending := false
    }
  }

  let invalidatePending = () => {
    currentPendingId := 0
    pending := false
  }

  let appendError = (text: string) => {
    let item = makeChild("li", text)
    errorList->appendChild(item)
  }

  let isAccessFailure = (failure: AdminThemeSource.themeFailure) =>
    switch failure.kind {
    | AdminThemeSource.Unauthenticated
    | AdminThemeSource.Denied
    | AdminThemeSource.AccountInactive => true
    | _ => false
    }

  let renderFailure = (failure: AdminThemeSource.themeFailure) => {
    errorList->setText("")
    appendError(failure.message)
    switch failure.details {
    | Some(details) =>
      switch details.issues {
      | Some(issues) => issues->Array.forEach(issue => appendError(issueText(issue)))
      | None =>
        switch details.pairs {
        | Some(pairs) =>
          pairs->Array.forEach(pair =>
            appendError(
              `Cannot publish: token pair ${pair.pair} has contrast ${ratioText(
                pair.ratio,
              )}; the minimum is ${ratioText(pair.floor)}.`,
            )
          )
        | None => ()
        }
      }
    | None => ()
    }
  }

  let renderFeedback = () => {
    warningList->setText("")
    errorList->setText("")
    let validation = ThemeDomain.validateThemeTokensForPublish(
      ThemeDomain.themeTokensToJson(working.contents),
    )
    validation.errors->Array.forEach(issue => appendError(issueText(issue)))
    validation.warnings->Array.forEach(pair =>
      warningList->appendChild(makeChild("li", contrastWarningText(pair)))
    )
    validation.contrastFailures->Array.forEach(pair =>
      appendError(contrastFailureText(pair))
    )
  }

  let renderPreview = () => {
    ThemeBrowser.applyTokenVariables(preview, working.contents)
    preview->setAttribute("data-geometry", working.contents.accents.geometry)
  }

  let canAct = () =>
    !pending.contents && isAdminSignedIn() && !adminAccessDenied.contents
  let canDiscard = () => canAct() && savedDraft.contents != None
  let canPublish = () => canDiscard() && !dirty.contents

  let renderActions = () => {
    if adminAccessDenied.contents {
      retryAccessButton->removeAttribute("hidden")
    } else {
      retryAccessButton->setAttribute("hidden", "")
    }
    ButtonState.setDisabled(saveButton, !canAct())
    ButtonState.setDisabled(publishButton, !canPublish())
    ButtonState.setDisabled(discardButton, !canDiscard())
    ButtonState.setDisabled(moreHistory, !canAct() || nextHistoryCursor.contents == None)
    revertControls.contents->Array.forEach(control =>
      ButtonState.setDisabled(control.element, !canAct() || control.isCurrent)
    )
  }

  let requestRevertAction: ref<AdminThemeSource.adminThemeHistoryItem => unit> = ref(
    _ => (),
  )

  let renderHistory = () => {
    let focusedVersion =
      revertControls.contents
      ->Array.find(control => ButtonState.isFocused(control.element))
      ->Option.map(control => control.versionNumber)
    historyList->setText("")
    revertControls := []
    history.contents->Array.forEach(item => {
      let row = document->createElement("li")
      row->setAttribute("data-version-number", Float.toString(item.versionNumber))
      row->setAttribute("data-current", item.isCurrent ? "true" : "false")
      let title = item.isCurrent
        ? `Version ${Float.toString(item.versionNumber)} (current)`
        : `Version ${Float.toString(item.versionNumber)}`
      row->appendChild(makeChild("span", title))
      let revert = makeChild(
        "button",
        item.isCurrent
          ? "Current version"
          : `Revert to version ${Float.toString(item.versionNumber)}`,
      )
      revert->setAttribute("type", "button")
      revert->setAttribute("data-role", "revert-theme-version")
      revert->addEventListener("click", _ =>
        if canAct() && !item.isCurrent {
          requestRevertAction.contents(item)
        }
      )
      revertControls := Array.concat(revertControls.contents, [
        {element: revert, versionNumber: item.versionNumber, isCurrent: item.isCurrent},
      ])
      row->appendChild(revert)
      historyList->appendChild(row)
    })
    renderActions()
    focusedVersion->Option.forEach(versionNumber =>
      revertControls.contents
      ->Array.find(control => control.versionNumber == versionNumber && !control.isCurrent)
      ->Option.mapOr(historyHeading, control => control.element)
      ->focusElement
    )
  }

  let announce = (message: string) => announcement->setText(message)

  let syncControls = (boundControls: array<boundTokenControl>) => {
    boundControls->Array.forEach(control =>
      control.element->setValue(control.spec.get(working.contents))
    )
  }

  let clearPrivilegedState = () => {
    savedDraft := None
    history := []
    nextHistoryCursor := None
    dirty := false
    working := published.contents
    renderPreview()
    renderFeedback()
    syncControls(boundControls.contents)
    renderHistory()
    renderActions()
  }

  let handleOperationFailure = (failure: AdminThemeSource.themeFailure) => {
    if isAccessFailure(failure) {
      adminAccessDenied := true
      adminGeneration := adminGeneration.contents + 1
      invalidatePending()
      clearPrivilegedState()
      draftAnswered := true
      historyAnswered := true
      showSignedIn()
    }
    renderFailure(failure)
  }

  let loadHistory = async (cursor: option<string>, reset: bool) => {
    switch beginPending() {
    | None => ()
    | Some(operationId) =>
      let generation = adminGeneration.contents
      renderActions()
      let result = await adminThemeSource.listHistory(cursor)
      if generation != adminGeneration.contents || !isAdminSignedIn() {
        ()
      } else {
        finishPending(operationId)
        if result.ok {
          switch result.value {
          | Some(page) =>
            history := if reset {
              page.items
            } else {
              Array.concat(history.contents, page.items)
            }
            nextHistoryCursor := page.nextCursor->Null.toOption
            switch page.items->Array.find(item => item.isCurrent) {
            | Some(item) =>
              let historyIsNotOlder = switch publicVersionFloor.contents {
              | Some(currentVersion) => item.versionNumber >= currentVersion
              | None => true
              }
              if historyIsNotOlder {
                switch ThemeDomain.parseTokens(item.tokens).tokens {
                | Some(tokens) =>
                  published := tokens
                  if savedDraft.contents == None && !dirty.contents {
                    working := tokens
                    renderPreview()
                    renderFeedback()
                    syncControls(boundControls.contents)
                  }
                | None => ()
                }
                publicVersionFloor := Some(item.versionNumber)
              }
            | None => ()
            }
            if savedDraft.contents == None && !dirty.contents {
              working := published.contents
            }
            renderHistory()
          | None => actionStatus->setText("The theme history could not be read.")
          }
        } else {
          switch result.failure {
          | Some(failure) => handleOperationFailure(failure)
          | None => actionStatus->setText("The theme history could not be read.")
          }
          actionStatus->setText("The theme history could not be read.")
        }
        historyAnswered := true
        showSignedIn()
        renderActions()
      }
    }
  }

  let updateWorking = (spec: tokenControlSpec, value: string) => {
    working := spec.set(working.contents, value)
    editVersion := editVersion.contents + 1
    dirty := true
    renderPreview()
    renderFeedback()
    renderActions()
    announce("Preview updated.")
  }

  let saveDraft = async () => {
    switch beginPending() {
    | None => ()
    | Some(operationId) =>
      let generation = adminGeneration.contents
      renderActions()
      let snapshot = working.contents
      let snapshotVersion = editVersion.contents
      let result = await adminThemeSource.saveDraft(
        ThemeDomain.themeTokensToJson(snapshot),
      )
      if generation != adminGeneration.contents || !isAdminSignedIn() {
        ()
      } else {
        finishPending(operationId)
        if result.ok {
          savedDraft := Some(snapshot)
          dirty := editVersion.contents != snapshotVersion
          actionStatus->setText("Draft saved.")
          announce("Draft saved.")
        } else {
          switch result.failure {
          | Some(failure) => handleOperationFailure(failure)
          | None => actionStatus->setText("The draft could not be saved.")
          }
        }
        renderActions()
      }
    }
  }

  let publishDraft = async () => {
    switch beginPending() {
    | None => ()
    | Some(operationId) =>
      let generation = adminGeneration.contents
      renderActions()
      let snapshot = savedDraft.contents
      let result = await adminThemeSource.publishDraft()
      if generation != adminGeneration.contents || !isAdminSignedIn() {
        ()
      } else {
        finishPending(operationId)
        if result.ok {
          published := snapshot->Option.getOr(working.contents)
          actionStatus->setText("Theme published.")
          announce("Theme published.")
          let _ = loadHistory(None, true)
        } else {
          switch result.failure {
          | Some(failure) => handleOperationFailure(failure)
          | None => actionStatus->setText("The theme could not be published.")
          }
        }
        renderActions()
      }
    }
  }

  let discardDraft = async () => {
    switch beginPending() {
    | None => ()
    | Some(operationId) =>
      let generation = adminGeneration.contents
      renderActions()
      let snapshotVersion = editVersion.contents
      let result = await adminThemeSource.discardDraft()
      if generation != adminGeneration.contents || !isAdminSignedIn() {
        ()
      } else {
        finishPending(operationId)
        if result.ok {
          savedDraft := None
          if editVersion.contents == snapshotVersion {
            dirty := false
            working := published.contents
            syncControls(boundControls.contents)
          } else {
            dirty := true
          }
          renderPreview()
          renderFeedback()
          actionStatus->setText("Saved draft discarded.")
          announce("Saved draft discarded.")
        } else {
          switch result.failure {
          | Some(failure) => handleOperationFailure(failure)
          | None => actionStatus->setText("The saved draft could not be discarded.")
          }
        }
        renderActions()
      }
    }
  }

  let requestRevert = async (item: AdminThemeSource.adminThemeHistoryItem) => {
    switch beginPending() {
    | None => ()
    | Some(operationId) =>
      let generation = adminGeneration.contents
      renderActions()
      let result = await adminThemeSource.revertVersion(item.versionNumber)
      if generation != adminGeneration.contents || !isAdminSignedIn() {
        ()
      } else {
        finishPending(operationId)
        if result.ok {
          switch ThemeDomain.parseTokens(item.tokens).tokens {
          | Some(tokens) => published := tokens
          | None => ()
          }
          if savedDraft.contents == None && !dirty.contents {
            working := published.contents
            renderPreview()
            renderFeedback()
            syncControls(boundControls.contents)
          }
          actionStatus->setText("Theme reverted.")
          announce("Theme reverted.")
          let _ = loadHistory(None, true)
        } else {
          switch result.failure {
          | Some(failure) => handleOperationFailure(failure)
          | None => actionStatus->setText("The theme could not be reverted.")
          }
        }
        renderActions()
      }
    }
  }
  requestRevertAction := item => {
    let _ = requestRevert(item)
  }

  ["Palette", "Typography", "Spacing", "Border", "Density", "Geometric accent"]->Array.forEach(
    group => {
      let fieldset = document->createElement("fieldset")
      fieldset->setAttribute("data-theme-group", group)
      fieldset->appendChild(makeChild("legend", group))
      controlSpecs
      ->Array.filter(spec => spec.group == group)
      ->Array.forEach(spec => {
        let control = makeTokenControl(spec, working.contents, updateWorking)
        boundControls := Array.concat(boundControls.contents, [control])
        fieldset->appendChild(control.row)
      })
      controls->appendChild(fieldset)
    },
  )

  saveButton->addEventListener("click", _ => {
    if canAct() {
      let _ = saveDraft()
    }
  })
  publishButton->addEventListener("click", _ => {
    if canPublish() {
      let _ = publishDraft()
    }
  })
  discardButton->addEventListener("click", _ => {
    if canDiscard() {
      let _ = discardDraft()
    }
  })
  moreHistory->addEventListener("click", _ => {
    switch nextHistoryCursor.contents {
    | Some(cursor) =>
      let _ = loadHistory(Some(cursor), false)
    | None => ()
    }
  })

  let stopPublishedTheme = readingRoomSource.subscribePublishedTheme(
    frame => {
      switch ThemeBrowser.inspectPublishedThemeFrame(frame) {
      | Some((versionNumber, Some(tokens))) =>
        let isNotOlder = switch publicVersionFloor.contents {
        | Some(currentVersion) => versionNumber >= currentVersion
        | None => true
        }
        if isNotOlder {
          publicVersionFloor := Some(versionNumber)
          published := tokens
          if savedDraft.contents == None && !dirty.contents {
            working := tokens
            renderPreview()
            renderFeedback()
            syncControls(boundControls.contents)
          }
        }
      | Some((versionNumber, None)) =>
        let isNotOlder = switch publicVersionFloor.contents {
        | Some(currentVersion) => versionNumber >= currentVersion
        | None => true
        }
        if isNotOlder {
          publicVersionFloor := Some(versionNumber)
          published := ThemeDomain.presetTokens()
          if savedDraft.contents == None && !dirty.contents {
            working := published.contents
            renderPreview()
            renderFeedback()
            syncControls(boundControls.contents)
          }
        }
      | None =>
        let (_, acceptedTokens) = ThemeBrowser.acceptThemeFrame(
          publicThemeController,
          frame,
        )
        switch acceptedTokens {
        | Some(tokens) =>
          published := tokens
          if savedDraft.contents == None && !dirty.contents {
            working := tokens
            renderPreview()
            renderFeedback()
            syncControls(boundControls.contents)
          }
        | None => ()
        }
      }
    },
    _ => (),
  )

  let handleDraftFrame = (frame: AdminThemeSource.adminThemeDraftFrame) => {
    if !isAdminSignedIn() || adminAccessDenied.contents {
      ()
    } else {
      switch frame.state {
      | "empty" =>
        savedDraft := None
        if !dirty.contents {
          working := published.contents
          renderPreview()
          renderFeedback()
          syncControls(boundControls.contents)
        }
      | "saved" =>
        switch frame.draftTokens {
        | Some(rawTokens) =>
          switch ThemeDomain.parseTokens(rawTokens).tokens {
          | Some(tokens) =>
            savedDraft := Some(tokens)
            if !dirty.contents {
              working := tokens
              renderPreview()
              renderFeedback()
              syncControls(boundControls.contents)
            }
          | None => ()
          }
        | None => ()
        }
      | _ => ()
      }
      draftAnswered := true
      showSignedIn()
      renderActions()
    }
  }

  let handleDraftFailure = (failure: AdminThemeSource.themeFailure) => {
    if isAccessFailure(failure) {
      handleOperationFailure(failure)
    } else {
      renderFailure(failure)
      if isAdminSignedIn() {
        draftAnswered := true
        showSignedIn()
      }
    }
    actionStatus->setText("Administrator access is required to load theme drafts.")
  }

  let startAdminReads = () => {
    if !isAdminSignedIn() {
      adminAccessDenied := false
      renderActions()
    } else {
      adminAccessDenied := false
      renderActions()
      switch stopDraft.contents {
      | Some(_) => ()
      | None =>
        stopDraft := Some(
          adminThemeSource.subscribeDraft(handleDraftFrame, handleDraftFailure),
        )
      }
      let _ = loadHistory(None, true)
    }
  }

  let stopAdminReads = () => {
    adminGeneration := adminGeneration.contents + 1
    invalidatePending()
    switch stopDraft.contents {
    | Some(stop) =>
      stop()
      stopDraft := None
    | None => ()
    }
  }

  let recoverAdminAccess = () => {
    if isAdminSignedIn() {
      adminAccessDenied := false
      stopAdminReads()
      clearPrivilegedState()
      startAdminReads()
    }
  }

  let renderAuth = (status: WorkOsSession.authStatus) => {
    currentAuth := status
    switch status {
    | WorkOsSession.SignedOut =>
      adminAccessDenied := false
      stopAdminReads()
      clearPrivilegedState()
      forgetFirstLoad()
      showAuthText("Sign in with email to administer the theme.")
      authButton->setText("Sign in with email")
    | WorkOsSession.SignedIn =>
      showSignedIn()
      authButton->setText("Sign out")
      startAdminReads()
    | WorkOsSession.Working =>
      adminAccessDenied := false
      showAuthText("Opening secure sign-in…")
      authButton->setText("Opening sign-in…")
    | WorkOsSession.Error =>
      adminAccessDenied := false
      stopAdminReads()
      clearPrivilegedState()
      forgetFirstLoad()
      showAuthText("Sign-in could not be completed. Please try again.")
      authButton->setText("Retry sign-in")
    }
  }
  let stopAuth = readingRoomSource.subscribeAuth(renderAuth)
  retryAccessButton->addEventListener("click", _ => recoverAdminAccess())
  authButton->addEventListener("click", _ =>
    switch currentAuth.contents {
    | WorkOsSession.SignedIn => readingRoomSource.signOut()
    | _ =>
      let _ = readingRoomSource.signIn()
      ()
    }
  )

  renderPreview()
  renderFeedback()
  renderActions()
  renderHistory()

  {
    destroy: () => {
      stopPublishedTheme()
      stopAdminReads()
      stopAuth()
    },
    accessGranted: () =>
      if adminAccessDenied.contents {
        recoverAdminAccess()
      },
  }
}
