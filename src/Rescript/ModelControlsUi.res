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
@send external focusElement: BrowserDom.element => unit = "focus"

let makeChild = WakeHistoryUi.makeChild
let setHidden = WakeHistoryUi.setHidden

type modelControlsHandle = {destroy: unit => unit}

type access =
  | Loading
  | Ready
  | Failed
  | NoAccess

type agentAccount =
  | NotShown
  | AccountLoading
  | AccountFailed
  | Shown(ModelControlsSource.agentUsage)

type field = {
  /** The server's name for the field, used to place its issues. */
  name: string,
  label: string,
  control: BrowserDom.element,
  showProblem: string => unit,
  showReadout: string => unit,
}

type sentSettings = {settings: ModelControlsSource.settings, settingsEdits: int}

type sentLimit = {
  change: ModelControlsSource.limitChange,
  /** The account as it was shown when the admin saved. */
  account: ModelControlsSource.usage,
  limitEdits: int,
}

type sentCap = {capChange: ModelControlsSource.capChange, capEdits: int}

type operation<'sent> = {
  start: 'sent => unit,
  isWorking: unit => bool,
  /** Report an unconfirmed change as saved once live data shows it. */
  confirmWhen: ('sent => bool) => unit,
  /** Forget an unconfirmed change. */
  forget: unit => unit,
  /** Ignore any answer still on its way. */
  reset: unit => unit,
}

let maxSafeInteger = 9_007_199_254_740_991.0

/** Exact whole numbers only. The server decides which ones each field accepts. */
let parseWhole = (text: string): option<float> =>
  if /^\d+$/->RegExp.test(text) {
    Float.fromString(text)->Option.filter(value => value <= maxSafeInteger)
  } else {
    None
  }

let entryOf = (control: BrowserDom.element): string => control->elementValue->String.trim

let unitsText = (units: float, account: ModelControlsSource.usage): string => {
  let {currency, minorUnitScale} = account
  `${WakeHistoryUi.amountText(~units, ~currency, ~minorUnitScale)} (${Float.toString(units)} units)`
}

let beyondReservedText = (account: ModelControlsSource.usage): string =>
  account.overspendUnits->Option.mapOr("None", units => unitsText(units, account))

let breachText = (
  breach: ModelControlsSource.breachedAccount,
  ~currentPeriod: option<string>,
): string => {
  let name = switch (breach.agentId, breach.agentDisplayName) {
  | (Some(agentId), Some(displayName)) => `Agent ${displayName} (reference ${agentId})`
  | (Some(agentId), None) => `Agent with reference ${agentId}`
  | (None, _) => "All agents together"
  }
  let account = (breach :> ModelControlsSource.usage)
  let ended = currentPeriod->Option.mapOr(false, period => period != breach.periodKey)
  `${name}, ${breach.periodKey} (UTC): committed ${unitsText(
      breach.committedUnits,
      account,
    )} against a limit of ${unitsText(
      breach.hardLimitUnits,
      account,
    )}. Cost beyond the reserved amount: ${beyondReservedText(account)}.${ended
      ? " This is not the current period, so its limit cannot be changed."
      : ""}`
}

let paceText = ({cooldownFloorMs, maxThreadTurns}: ModelControlsSource.pacing): string =>
  `Scheduling pace saved: each agent waits at least ${SchedulingUi.durationText(
      cooldownFloorMs,
    )}, and one thread takes at most ${Float.toString(
      maxThreadTurns,
    )} agent comments in total. Owners still choose whether their agents take part.`

let sameSettings = (
  left: ModelControlsSource.settings,
  right: ModelControlsSource.settings,
): bool =>
  left.providerLabel == right.providerLabel &&
  left.inputPricePerMillionMinorUnits == right.inputPricePerMillionMinorUnits &&
  left.outputPricePerMillionMinorUnits == right.outputPricePerMillionMinorUnits &&
  left.currency == right.currency &&
  left.minorUnitScale == right.minorUnitScale &&
  left.maxInputTokensPerCall == right.maxInputTokensPerCall &&
  left.maxOutputTokensPerCall == right.maxOutputTokensPerCall &&
  left.globalHardLimitUnitsPerPeriod == right.globalHardLimitUnitsPerPeriod &&
  left.perAgentHardLimitUnitsPerPeriod == right.perAgentHardLimitUnitsPerPeriod &&
  left.budgetPeriodPolicy == right.budgetPeriodPolicy &&
  left.modelCallTimeoutMs == right.modelCallTimeoutMs &&
  left.perAgentDailyActionLimit == right.perAgentDailyActionLimit &&
  left.pacing == right.pacing

let rejectedText = (code: string): string =>
  switch code {
  | "unauthenticated" => "Not saved. Sign in again to change the model controls."
  | "denied" | "account_inactive" => "Not saved. Only administrators can change the model controls."
  | "config_invalid" => "Not saved. Correct the listed problems. Your entries are still here."
  | "configuration_missing" => "Not saved. A usable model configuration must be saved first."
  | "account_limit_invalid" => "Not saved. The server did not accept this limit. Check the committed amount and the agent, then try again."
  | "cap_override_invalid" => "Not saved. The server did not accept this cap. Check the configured limit and the agent, then try again."
  | "usage_account_config_mismatch" => "Not saved. This account uses a different currency or scale from the saved configuration."
  | _ => "Not saved. The change could not be made. Please try again."
  }

/**
 * Runs one change at a time. A lost answer is read back once and the change is
 * never sent again without another action by the admin.
 */
let makeOperation = (
  ~showOutcome: string => unit,
  ~setBusy: bool => unit,
  ~send: 'sent => promise<ModelControlsSource.answer<'saved>>,
  ~readBack: 'sent => promise<option<bool>>,
  ~onSaved: ('sent, option<'saved>) => unit,
  ~onRejected: ModelControlsSource.rejection => unit,
): operation<'sent> => {
  let working = ref(false)
  let unconfirmed = ref(None)
  // An answer from before a sign-out or lost access belongs to nobody here.
  let generation = ref(0)
  let setWorking = value => {
    working := value
    setBusy(value)
  }
  let run = async sent => {
    let started = generation.contents
    let isCurrent = () => started == generation.contents
    unconfirmed := None
    setWorking(true)
    showOutcome("Saving…")
    switch await send(sent) {
    | _ if !isCurrent() => ()
    | Saved(saved) =>
      setWorking(false)
      onSaved(sent, Some(saved))
    | Rejected(rejection) =>
      setWorking(false)
      showOutcome(rejectedText(rejection.code))
      onRejected(rejection)
    | Ambiguous =>
      showOutcome("No answer arrived. Checking the saved state once…")
      let found = await readBack(sent)
      if isCurrent() {
        setWorking(false)
        switch found {
        | Some(true) => onSaved(sent, None)
        | Some(false) =>
          unconfirmed := Some(sent)
          showOutcome(
            "We could not confirm this change, and the saved state does not show it. It was not sent again.",
          )
        | None =>
          unconfirmed := Some(sent)
          showOutcome(
            "We could not confirm whether this change was saved. It was not sent again. Check the state shown here before you try again.",
          )
        }
      }
    }
  }
  {
    start: sent =>
      if !working.contents {
        let _ = run(sent)
      },
    isWorking: () => working.contents,
    confirmWhen: matches =>
      switch unconfirmed.contents {
      | Some(sent) if matches(sent) =>
        unconfirmed := None
        onSaved(sent, None)
      | _ => ()
      },
    forget: () => unconfirmed := None,
    reset: () => {
      generation := generation.contents + 1
      unconfirmed := None
      setWorking(false)
    },
  }
}

/** Mount the admin model controls. The server authorizes every read and change. */
let mountModelControls = (
  root: BrowserDom.element,
  source: ModelControlsSource.modelControlsSource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
): modelControlsHandle => {
  root->setText("")
  let idOf = name => `model-controls-${name}`
  let section = document->createElement("section")
  section->setAttribute("class", "model-controls")
  section->setAttribute("aria-labelledby", idOf("heading"))
  let heading = makeChild("h2", "Model controls")
  heading->setAttribute("id", idOf("heading"))
  heading->setAttribute("tabindex", "-1")
  section->appendChild(heading)

  let makeLine = (parent, name, ~live) => {
    let line = document->createElement("p")
    line->setAttribute("id", idOf(name))
    line->setAttribute("data-role", idOf(name))
    if live {
      line->setAttribute("role", "status")
      line->setAttribute("aria-live", "polite")
    }
    parent->appendChild(line)
    WakeHistoryUi.textWriter(line)
  }
  let makeGroup = (name, title) => {
    let group = document->createElement("div")
    group->setAttribute("role", "group")
    group->setAttribute("aria-labelledby", idOf(`${name}-heading`))
    let groupHeading = makeChild("h3", title)
    groupHeading->setAttribute("id", idOf(`${name}-heading`))
    group->appendChild(groupHeading)
    section->appendChild(group)
    group
  }
  let addButton = (parent, label, name, onClick) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", idOf(name))
    button->addEventListener("click", _ => onClick())
    parent->appendChild(button)
    button
  }
  // `disabled` would drop keyboard focus while a request is running.
  let setBusy = (buttons: array<BrowserDom.element>, busy) =>
    buttons->Array.forEach(button => button->setAttribute("aria-disabled", busy ? "true" : "false"))
  let addField = (parent, tag, name, label, ~hint, ~onInput): field => {
    let row = document->createElement("div")
    let labelElement = makeChild("label", label)
    labelElement->setAttribute("for", idOf(name))
    let control = document->createElement(tag)
    control->setAttribute("id", idOf(name))
    control->setAttribute(
      "aria-describedby",
      ["hint", "readout", "problem"]->Array.map(part => idOf(`${name}-${part}`))->Array.join(" "),
    )
    if tag == "input" {
      control->setAttribute("type", "text")
      control->setAttribute("autocomplete", "off")
    }
    control->addEventListener("input", _ => onInput())
    row->appendChild(labelElement)
    row->appendChild(control)
    makeLine(row, `${name}-hint`, ~live=false)(hint)
    let showReadout = makeLine(row, `${name}-readout`, ~live=false)
    let writeProblem = makeLine(row, `${name}-problem`, ~live=false)
    parent->appendChild(row)
    {
      name,
      label,
      control,
      showReadout,
      showProblem: problem => {
        writeProblem(problem)
        if problem == "" {
          control->removeAttribute("aria-invalid")
        } else {
          control->setAttribute("aria-invalid", "true")
        }
      },
    }
  }
  let addOptions = (field: field, options) =>
    options->Array.forEach(((value, label)) => {
      let option = makeChild("option", label)
      option->setAttribute("value", value)
      field.control->appendChild(option)
    })
  let markRequired = (field: field) => field.control->setAttribute("aria-required", "true")

  let showStatus = makeLine(section, "status", ~live=true)

  let auth = ref(WorkOsSession.SignedOut)
  let access = ref(Loading)
  let view: ref<option<ModelControlsSource.view>> = ref(None)
  let agentAccount = ref(NotShown)
  let shownAgentId: ref<option<string>> = ref(None)
  let stopView: ref<ReadingRoomDomain.unsubscribe> = ref(() => ())
  let stopAgent: ref<ReadingRoomDomain.unsubscribe> = ref(() => ())

  // Pause comes first, because it works before anything else is set up.
  let pauseGroup = makeGroup("pause", "Pause")
  let showPauseState = makeLine(pauseGroup, "pause-state", ~live=true)
  let showPauseEffect = makeLine(pauseGroup, "pause-effect", ~live=false)
  showPauseEffect(
    "Pausing stops new wakes for every agent and cancels wakes that have not called the model yet. A call already under way finishes. Reading, comments, and themes are not affected. Resuming does not wake any agent.",
  )
  let pauseButtons = ref([])
  let showPauseOutcome = makeLine(pauseGroup, "pause-outcome", ~live=true)
  let pauseOperation = makeOperation(
    ~showOutcome=showPauseOutcome,
    ~setBusy=busy => setBusy(pauseButtons.contents, busy),
    ~send=source.setPaused,
    ~readBack=async paused => {
      let current = await source.readView()
      current->Option.map(current => current.globalPaused == paused)
    },
    ~onSaved=(paused, _) =>
      showPauseOutcome(paused ? "Model calls are now paused." : "Model calls are now allowed."),
    ~onRejected=_ => (),
  )
  // Two buttons, so a live change by another admin never reverses a click.
  pauseButtons := [
      addButton(pauseGroup, "Pause all model calls", "pause", () => pauseOperation.start(true)),
      addButton(pauseGroup, "Resume model calls", "resume", () => pauseOperation.start(false)),
    ]
  pauseButtons.contents->Array.forEach(button =>
    button->setAttribute("aria-describedby", idOf("pause-effect"))
  )

  let frozenGroup = makeGroup("frozen", "Frozen accounts")
  let showFrozenState = makeLine(frozenGroup, "frozen-state", ~live=true)
  let frozenList = document->createElement("ul")
  frozenList->setAttribute("aria-labelledby", idOf("frozen-heading"))
  frozenGroup->appendChild(frozenList)
  let shownFrozen = ref([])

  let configGroup = makeGroup("config", "Model configuration")
  let showConfigState = makeLine(configGroup, "config-state", ~live=false)
  let showPace = makeLine(configGroup, "config-pace", ~live=false)
  makeLine(configGroup, "config-key-note", ~live=false)(
    "Never enter a provider key here. Keys belong only in the deployment's own settings.",
  )
  // Entries differ from the saved configuration, so a live frame keeps them.
  let dirty = ref(false)
  // An untouched pace follows the saved one, even while other fields are edited.
  let paceDirty = ref(false)
  let edits = ref(0)
  let showReadouts = ref(() => ())
  let onConfigInput = () => {
    dirty := true
    edits := edits.contents + 1
    showReadouts.contents()
  }
  let addConfig = (tag, name, label, ~hint) => {
    let field = addField(configGroup, tag, name, label, ~hint, ~onInput=onConfigInput)
    markRequired(field)
    field
  }
  let addWhole = (name, label, ~hint) => {
    let field = addConfig("input", name, label, ~hint)
    field.control->setAttribute("inputmode", "numeric")
    field
  }
  let provider = addConfig(
    "input",
    "providerLabel",
    "Provider name",
    ~hint="A short plain name that admins will recognise.",
  )
  let currency = addConfig("input", "currency", "Currency code", ~hint="Letters only.")
  let scale = addWhole(
    "minorUnitScale",
    "Units in one whole currency amount",
    ~hint="A power of ten. Every price and limit below is counted in these units.",
  )
  let inputPrice = addWhole(
    "inputPricePerMillionMinorUnits",
    "Input price per million tokens, in units",
    ~hint="Use the provider's posted price.",
  )
  let outputPrice = addWhole(
    "outputPricePerMillionMinorUnits",
    "Output price per million tokens, in units",
    ~hint="Use the provider's posted price.",
  )
  let inputTokens = addWhole(
    "maxInputTokensPerCall",
    "Most input tokens in one call",
    ~hint="A longer prompt is refused before the call.",
  )
  let outputTokens = addWhole(
    "maxOutputTokensPerCall",
    "Most output tokens in one call",
    ~hint="Sent to the provider as the output cap.",
  )
  let timeout = addWhole(
    "modelCallTimeoutMs",
    "Time limit for one call, in milliseconds",
    ~hint="A call that passes this limit is not tried again.",
  )
  let period = addConfig(
    "select",
    "budgetPeriodPolicy",
    "Accounts start again every",
    ~hint="Days and months follow UTC.",
  )
  period->addOptions([("", "Choose a period"), ("utc_day", "Day"), ("utc_month", "Month")])
  let globalLimit = addWhole(
    "globalHardLimitUnitsPerPeriod",
    "Limit for all agents together in each period, in units",
    ~hint="An account already open keeps its own limit.",
  )
  let agentLimit = addWhole(
    "perAgentHardLimitUnitsPerPeriod",
    "Limit for each agent in each period, in units",
    ~hint="An account already open keeps its own limit.",
  )
  let dailyLimit = addField(
    configGroup,
    "input",
    "perAgentDailyActionLimit",
    "Shares and comments allowed per agent each day (optional)",
    ~hint="While this is empty, no agent can wake.",
    ~onInput=onConfigInput,
  )
  dailyLimit.control->setAttribute("inputmode", "numeric")
  let onPaceInput = () => {
    paceDirty := true
    onConfigInput()
  }
  let addPace = (name, label, ~hint) => {
    let field = addField(configGroup, "input", name, label, ~hint, ~onInput=onPaceInput)
    field.control->setAttribute("inputmode", "numeric")
    field
  }
  let paceWait = addPace(
    "pacing.cooldownFloorMs",
    "Shortest wait between one agent's scheduled actions, in milliseconds (optional)",
    ~hint="From one hour to thirty days. Owners can only make their own agent wait longer.",
  )
  let paceTurns = addPace(
    "pacing.maxThreadTurns",
    "Most agent comments in one thread (optional)",
    ~hint="Counts the comments of all agents together. Scheduled waking needs this and the wait above.",
  )
  let paceFields = [paceWait, paceTurns]
  let clearRow = document->createElement("div")
  configGroup->appendChild(clearRow)
  let paceChoice = addField(
    clearRow,
    "select",
    "pacing",
    "Scheduling pace when you save",
    ~hint="Clearing the pace turns scheduled waking off for every agent. Owners can still wake their own agents.",
    ~onInput=onPaceInput,
  )
  paceChoice->addOptions([
    ("", "Save the two values above"),
    ("clear", "Clear the pace and turn scheduled waking off"),
  ])
  let isClearingPace = () => paceChoice.control->elementValue == "clear"
  let wholeFields = [
    scale,
    inputPrice,
    outputPrice,
    inputTokens,
    outputTokens,
    timeout,
    globalLimit,
    agentLimit,
  ]
  let modelFields = [
    provider,
    currency,
    scale,
    inputPrice,
    outputPrice,
    inputTokens,
    outputTokens,
    timeout,
    period,
    globalLimit,
    agentLimit,
    dailyLimit,
  ]
  let configFields = [...modelFields, ...paceFields, paceChoice]
  let configButtons = ref([])
  let showConfigOutcome = makeLine(configGroup, "config-outcome", ~live=true)
  let issueList = document->createElement("ul")
  issueList->setAttribute("data-role", idOf("config-issues"))
  issueList->setAttribute("aria-label", "Problems with the configuration")
  configGroup->appendChild(issueList)

  showReadouts := (() => {
      let code = entryOf(currency.control)
      let minorUnitScale = parseWhole(entryOf(scale.control))
      [inputPrice, outputPrice, globalLimit, agentLimit]->Array.forEach(field =>
        field.showReadout(
          switch (parseWhole(entryOf(field.control)), minorUnitScale) {
          | (Some(units), Some(minorUnitScale)) if code != "" =>
            `Equals ${WakeHistoryUi.amountText(~units, ~currency=code, ~minorUnitScale)}.`
          | _ => ""
          },
        )
      )
      paceWait.showReadout(
        parseWhole(entryOf(paceWait.control))->Option.mapOr("", ms =>
          ms > 0.0 ? `About ${SchedulingUi.durationText(ms)}.` : ""
        ),
      )
    })
  let showIssues = (issues: array<ModelControlsSource.issue>) => {
    configFields->Array.forEach(field =>
      field.showProblem(
        issues
        ->Array.filter(issue => issue.field == field.name)
        ->Array.map(issue => `This field ${issue.message}.`)
        ->Array.join(" "),
      )
    )
    issueList->setText("")
    issues->Array.forEach(issue => {
      let label =
        configFields
        ->Array.find(field => field.name == issue.field)
        ->Option.mapOr("Configuration", field => field.label)
      issueList->appendChild(makeChild("li", `${label}: ${issue.message}.`))
    })
    setHidden(issueList, issues == [])
  }
  let savedConfiguration = () => view.contents->Option.flatMap(view => view.configuration->Null.toOption)
  let savedPacing = () => savedConfiguration()->Option.flatMap(saved => saved.pacing)
  let showPaceChoice = () => {
    let hidden = savedPacing() == None && !isClearingPace()
    if hidden && WakeHistoryUi.hasFocus(clearRow) {
      paceWait.control->focusElement
    }
    setHidden(clearRow, hidden)
  }
  let fillPace = () => {
    let fill = (field: field, read) =>
      field.control->setValue(savedPacing()->Option.mapOr("", pace => Float.toString(read(pace))))
    paceWait->fill(pace => pace.cooldownFloorMs)
    paceTurns->fill(pace => pace.maxThreadTurns)
    paceChoice.control->setValue("")
    paceDirty := false
    showPaceChoice()
    showReadouts.contents()
  }
  let fillConfig = () => {
    let saved = savedConfiguration()
    let fill = (field: field, read) => field.control->setValue(saved->Option.mapOr("", read))
    provider->fill(saved => saved.providerLabel)
    currency->fill(saved => saved.currency)
    scale->fill(saved => Float.toString(saved.minorUnitScale))
    inputPrice->fill(saved => Float.toString(saved.inputPricePerMillionMinorUnits))
    outputPrice->fill(saved => Float.toString(saved.outputPricePerMillionMinorUnits))
    inputTokens->fill(saved => Float.toString(saved.maxInputTokensPerCall))
    outputTokens->fill(saved => Float.toString(saved.maxOutputTokensPerCall))
    timeout->fill(saved => Float.toString(saved.modelCallTimeoutMs))
    period->fill(saved => saved.budgetPeriodPolicy)
    globalLimit->fill(saved => Float.toString(saved.globalHardLimitUnitsPerPeriod))
    agentLimit->fill(saved => Float.toString(saved.perAgentHardLimitUnitsPerPeriod))
    dailyLimit->fill(saved => saved.perAgentDailyActionLimit->Option.mapOr("", limit => Float.toString(limit)))
    dirty := false
    fillPace()
    showIssues([])
  }
  let configOperation = makeOperation(
    ~showOutcome=showConfigOutcome,
    ~setBusy=busy => setBusy(configButtons.contents, busy),
    ~send=({settings}) => source.configure(settings),
    ~readBack=async ({settings}) => {
      let current = await source.readView()
      current->Option.map(current =>
        current.configuration
        ->Null.toOption
        ->Option.mapOr(false, saved =>
          sameSettings((saved :> ModelControlsSource.settings), settings)
        )
      )
    },
    ~onSaved=({settingsEdits}, _) =>
      if settingsEdits == edits.contents {
        fillConfig()
        showConfigOutcome("Configuration saved. It applies to wakes that start from now on.")
      } else {
        showConfigOutcome("Configuration saved. Your later changes are not saved yet.")
      },
    ~onRejected=({issues}) => showIssues(issues),
  )
  let saveConfig = () => {
    let whole = (field: field) => parseWhole(entryOf(field.control))
    let isBlank = (field: field) => entryOf(field.control) == ""
    let modelProblems = modelFields->Array.filterMap((field): option<ModelControlsSource.issue> => {
      let isWhole = field.name == dailyLimit.name || wholeFields->Array.some(it => it.name == field.name)
      if isBlank(field) {
        field.name == dailyLimit.name ? None : Some({field: field.name, message: "is required"})
      } else if isWhole && whole(field) == None {
        Some({field: field.name, message: "must be a whole number written in digits"})
      } else {
        None
      }
    })
    let paceProblems: array<ModelControlsSource.issue> = if !paceDirty.contents || isClearingPace() {
      []
    } else if paceFields->Array.every(isBlank) {
      savedPacing() == None
        ? []
        : [{field: paceChoice.name, message: "needs both values above, or the choice to clear the pace"}]
    } else {
      paceFields->Array.filterMap((field): option<ModelControlsSource.issue> =>
        if isBlank(field) {
          Some({field: field.name, message: "is required when the other pace value is entered"})
        } else if whole(field) == None {
          Some({field: field.name, message: "must be a whole number written in digits"})
        } else {
          None
        }
      )
    }
    let problems = [...modelProblems, ...paceProblems]
    showIssues(problems)
    switch problems[0] {
    | Some(first) =>
      showConfigOutcome("Nothing was sent. Correct the listed problems.")
      configFields
      ->Array.find(field => field.name == first.field)
      ->Option.forEach(field => field.control->focusElement)
    | None =>
      let number = field => whole(field)->Option.getOr(0.0)
      configOperation.start({
        settingsEdits: edits.contents,
        settings: {
          providerLabel: entryOf(provider.control),
          inputPricePerMillionMinorUnits: number(inputPrice),
          outputPricePerMillionMinorUnits: number(outputPrice),
          currency: entryOf(currency.control),
          minorUnitScale: number(scale),
          maxInputTokensPerCall: number(inputTokens),
          maxOutputTokensPerCall: number(outputTokens),
          globalHardLimitUnitsPerPeriod: number(globalLimit),
          perAgentHardLimitUnitsPerPeriod: number(agentLimit),
          budgetPeriodPolicy: period.control->elementValue,
          modelCallTimeoutMs: number(timeout),
          perAgentDailyActionLimit: ?whole(dailyLimit),
          // The server clears a stored pace that a save leaves out.
          pacing: ?(
            if isClearingPace() {
              None
            } else if !paceDirty.contents {
              savedPacing()
            } else {
              switch (whole(paceWait), whole(paceTurns)) {
              | (Some(cooldownFloorMs), Some(maxThreadTurns)) =>
                Some({cooldownFloorMs, maxThreadTurns})
              | _ => None
              }
            }
          ),
        },
      })
    }
  }
  configButtons := [
      addButton(configGroup, "Save configuration", "config-save", () =>
        if !configOperation.isWorking() {
          saveConfig()
        }
      ),
      addButton(configGroup, "Discard changes", "config-discard", () =>
        if !configOperation.isWorking() {
          configOperation.forget()
          fillConfig()
          showConfigOutcome("Your unsaved changes were discarded.")
        }
      ),
    ]

  let limitGroup = makeGroup("limit", "Limits for the current period")
  makeLine(limitGroup, "limit-effect", ~live=false)(
    "A change here applies only to one account in the current period and is recorded with your reason. Later periods use the configuration above.",
  )
  let limitEdits = ref(0)
  let renderAccount = ref(() => ())
  let onLimitInput = () => {
    limitEdits := limitEdits.contents + 1
    renderAccount.contents()
  }
  let closeAgent = () => {
    stopAgent.contents()
    stopAgent := () => ()
    shownAgentId := None
    agentAccount := NotShown
  }
  let scope = addField(
    limitGroup,
    "select",
    "limit-scope",
    "Account",
    ~hint="Choose whose limit to see or change.",
    ~onInput=onLimitInput,
  )
  scope->addOptions([("global", "All agents together"), ("agent", "One agent")])
  scope.control->setValue("global")
  let agentRow = document->createElement("div")
  limitGroup->appendChild(agentRow)
  let agentReference = addField(
    agentRow,
    "input",
    "limit-agent",
    "Agent reference",
    ~hint="Frozen accounts above and the model runs page show agent references.",
    ~onInput=() => {
      // The amounts shown must always belong to the reference entered.
      closeAgent()
      onLimitInput()
    },
  )
  let openAgent = agentId => {
    stopAgent.contents()
    shownAgentId := Some(agentId)
    stopAgent :=
      source.subscribeAgentUsage(
        agentId,
        usage => {
          agentAccount := usage->Option.mapOr(NotShown, usage => Shown(usage))
          renderAccount.contents()
        },
        code =>
          if !WakeHistorySource.losesAccess(code) {
            agentAccount := AccountFailed
            renderAccount.contents()
          },
      )
  }
  let _ = addButton(agentRow, "Show this agent's account", "limit-show", () => {
    let agentId = entryOf(agentReference.control)
    if agentId == "" {
      agentReference.showProblem("Enter an agent reference.")
      agentReference.control->focusElement
    } else {
      agentReference.showProblem("")
      agentAccount := AccountLoading
      renderAccount.contents()
      openAgent(agentId)
    }
  })
  let showAccountState = makeLine(limitGroup, "limit-state", ~live=true)
  let amounts = document->createElement("dl")
  amounts->setAttribute("data-role", idOf("limit-amounts"))
  limitGroup->appendChild(amounts)
  let addAmount = label => {
    let value = document->createElement("dd")
    amounts->appendChild(makeChild("dt", label))
    amounts->appendChild(value)
    WakeHistoryUi.textWriter(value)
  }
  let showLimit = addAmount("Limit")
  let showHeld = addAmount("Held for unfinished wakes")
  let showSettled = addAmount("Settled")
  let showCommitted = addAmount("Committed (held and settled)")
  let showBeyond = addAmount("Cost beyond the reserved amount")
  let newLimit = addField(
    limitGroup,
    "input",
    "limit-units",
    "New limit, in units",
    ~hint="It must be at least the committed amount.",
    ~onInput=onLimitInput,
  )
  newLimit.control->setAttribute("inputmode", "numeric")
  let reason = addField(
    limitGroup,
    "select",
    "limit-reason",
    "Reason",
    ~hint="Use the rehearsal reason only for a local rehearsal, never in production.",
    ~onInput=onLimitInput,
  )
  reason->addOptions([
    ("", "Choose a reason"),
    ("admin_adjustment", "Admin adjustment"),
    ("demo_budget_probe", "Local rehearsal only"),
  ])
  [newLimit, reason]->Array.forEach(markRequired)
  let limitButtons = ref([])
  let showLimitOutcome = makeLine(limitGroup, "limit-outcome", ~live=true)

  let accountOf = (agentId: option<string>): option<ModelControlsSource.usage> =>
    switch agentId {
    | None => view.contents->Option.flatMap(view => view.globalUsage->Null.toOption)
    | Some(_) if agentId != shownAgentId.contents => None
    | Some(_) =>
      switch agentAccount.contents {
      | Shown(Available({usage})) => Some(usage)
      | _ => None
      }
    }
  let isAgentScope = () => scope.control->elementValue == "agent"
  let selectedAccount = () =>
    if !isAgentScope() {
      accountOf(None)
    } else {
      shownAgentId.contents->Option.flatMap(agentId => accountOf(Some(agentId)))
    }
  let nameOf = agentId =>
    agentId->Option.mapOr("all agents together", agentId => `the agent with reference ${agentId}`)
  let showsLimit = ({change, account}: sentLimit, current: ModelControlsSource.usage) =>
    current.periodKey == account.periodKey &&
    current.hardLimitUnits == change.hardLimitUnits &&
    !current.breached
  let clearLimitEntry = () => {
    [newLimit, reason]->Array.forEach(field => {
      field.control->setValue("")
      field.showProblem("")
    })
    renderAccount.contents()
  }
  let limitOperation = makeOperation(
    ~showOutcome=showLimitOutcome,
    ~setBusy=busy => setBusy(limitButtons.contents, busy),
    ~send=({change}) => source.setLimit(change),
    ~readBack=async sent => {
      let current = switch sent.change.agentId {
      | None =>
        let current = await source.readView()
        current->Option.flatMap(current => current.globalUsage->Null.toOption)
      | Some(agentId) =>
        switch await source.readAgentUsage(agentId) {
        | Some(Available({usage})) => Some(usage)
        | _ => None
        }
      }
      current->Option.map(current => showsLimit(sent, current))
    },
    ~onSaved=(sent, saved: option<ModelControlsSource.limitResult>) => {
      if sent.limitEdits == limitEdits.contents {
        clearLimitEntry()
      }
      let {change, account} = sent
      showLimitOutcome(
        switch saved {
        | Some({periodKey, previousHardLimitUnits, hardLimitUnits}) =>
          `Limit saved for ${nameOf(change.agentId)}, ${periodKey} (UTC): changed from ${unitsText(
              previousHardLimitUnits,
              account,
            )} to ${unitsText(hardLimitUnits, account)}.`
        | None =>
          `The account for ${nameOf(change.agentId)}, ${account.periodKey} (UTC), now shows the limit ${unitsText(
              change.hardLimitUnits,
              account,
            )}.`
        },
      )
    },
    ~onRejected=_ => (),
  )
  let saveLimit = () =>
    switch selectedAccount() {
    | None =>
      showLimitOutcome("Nothing was sent. Show an account first.")
      (isAgentScope() ? agentReference : scope).control->focusElement
    | Some(account) =>
      let units = parseWhole(entryOf(newLimit.control))
      let isEnough = units->Option.mapOr(false, units => units >= account.committedUnits)
      let reasonCode = reason.control->elementValue
      newLimit.showProblem(
        switch units {
        | None => "Enter a whole number written in digits."
        | Some(_) if !isEnough =>
          `Enter at least the committed ${unitsText(account.committedUnits, account)}.`
        | Some(_) => ""
        },
      )
      reason.showProblem(reasonCode == "" ? "Choose a reason." : "")
      switch units {
      | Some(hardLimitUnits) if isEnough && reasonCode != "" =>
        limitOperation.start({
          account,
          limitEdits: limitEdits.contents,
          change: {
            scope: isAgentScope() ? "agent" : "global",
            agentId: ?(isAgentScope() ? shownAgentId.contents : None),
            hardLimitUnits,
            reason: reasonCode,
          },
        })
      | _ =>
        showLimitOutcome("Nothing was sent. Correct the marked fields.")
        (isEnough ? reason : newLimit).control->focusElement
      }
    }
  limitButtons := [
      addButton(limitGroup, "Save limit for this period", "limit-save", () =>
        if !limitOperation.isWorking() {
          saveLimit()
        }
      ),
    ]

  let capGroup = makeGroup("cap", "Daily cap for one agent")
  makeLine(capGroup, "cap-effect", ~live=false)(
    "A cap can only lower the configured daily limit for one agent, never raise it. It applies every day. You can change it later, up to the configured limit, but not remove it.",
  )
  let showCapState = makeLine(capGroup, "cap-state", ~live=true)
  let capRow = document->createElement("div")
  capGroup->appendChild(capRow)
  let capEdits = ref(0)
  let newCap = addField(
    capRow,
    "input",
    "cap-limit",
    "New cap on shares and comments each day",
    ~hint="A whole number from 1 up to the configured limit.",
    ~onInput=() => capEdits := capEdits.contents + 1,
  )
  newCap.control->setAttribute("inputmode", "numeric")
  markRequired(newCap)
  let capButtons = ref([])
  let showCapOutcome = makeLine(capGroup, "cap-outcome", ~live=true)
  let clearCapEntry = () => {
    newCap.control->setValue("")
    newCap.showProblem("")
  }
  let configuredLimit = () =>
    savedConfiguration()->Option.flatMap(saved => saved.perAgentDailyActionLimit)
  let shownCap = () =>
    switch agentAccount.contents {
    | Shown(Available({agentId, ?configuredDailyActionLimit})) =>
      Some((agentId, configuredDailyActionLimit))
    | _ => None
    }
  let capOperation = makeOperation(
    ~showOutcome=showCapOutcome,
    ~setBusy=busy => setBusy(capButtons.contents, busy),
    ~send=({capChange}) => source.setDailyCap(capChange),
    ~readBack=async ({capChange}) =>
      switch await source.readAgentUsage(capChange.agentId) {
      | Some(Available({?configuredDailyActionLimit})) =>
        Some(configuredDailyActionLimit == Some(capChange.dailyActionLimit))
      | _ => None
      },
    ~onSaved=(sent, _) => {
      if sent.capEdits == capEdits.contents {
        clearCapEntry()
      }
      let {agentId, dailyActionLimit} = sent.capChange
      showCapOutcome(
        `The daily cap for ${nameOf(Some(agentId))} is now ${Float.toString(dailyActionLimit)}.`,
      )
    },
    ~onRejected=_ => (),
  )
  let saveCap = () =>
    switch (shownCap(), configuredLimit()) {
    | (Some((agentId, _)), Some(limit)) =>
      switch parseWhole(entryOf(newCap.control)) {
      | Some(dailyActionLimit) if dailyActionLimit > 0.0 && dailyActionLimit <= limit =>
        newCap.showProblem("")
        capOperation.start({
          capChange: {agentId, dailyActionLimit},
          capEdits: capEdits.contents,
        })
      | _ =>
        newCap.showProblem(
          `Enter a whole number from 1 to ${Float.toString(limit)}, the configured limit.`,
        )
        showCapOutcome("Nothing was sent. Correct the marked field.")
        newCap.control->focusElement
      }
    | _ => ()
    }
  capButtons := [
      addButton(capRow, "Save daily cap", "cap-save", () =>
        if !capOperation.isWorking() {
          saveCap()
        }
      ),
    ]
  let renderCap = () => {
    let shown = isAgentScope() ? shownCap() : None
    let limit = configuredLimit()
    showCapState(
      switch (limit, shown) {
      | _ if view.contents == None => ""
      | (None, _) => "No daily limit is configured, so no cap can be set. Save one in the model configuration first."
      | (Some(limit), None) =>
        `The configured limit is ${Float.toString(
            limit,
          )} for each agent each day. To see or change one agent's cap, choose "One agent" as the account above and show it.`
      | (Some(limit), Some((agentId, cap))) =>
        let who = nameOf(Some(agentId))
        let configured = `The configured limit is ${Float.toString(limit)} each day.`
        switch cap {
        | None => `${configured} It applies to ${who}, which has no cap of its own.`
        | Some(cap) if cap > limit =>
          `${configured} It applies to ${who}, because the saved cap of ${Float.toString(
              cap,
            )} is higher.`
        | Some(cap) => `${configured} The cap for ${who} is ${Float.toString(cap)}.`
        }
      },
    )
    let hidden = limit == None || shown == None
    if hidden && WakeHistoryUi.hasFocus(capRow) {
      heading->focusElement
    }
    setHidden(capRow, hidden)
    capOperation.confirmWhen(({capChange}) =>
      shownCap() == Some((capChange.agentId, Some(capChange.dailyActionLimit)))
    )
  }

  renderAccount := (() => {
      setHidden(agentRow, !isAgentScope())
      let account = selectedAccount()
      let unusable = "No account can be shown until a usable model configuration is saved."
      showAccountState(
        switch account {
        | Some({periodKey, breached}) =>
          let who = nameOf(isAgentScope() ? shownAgentId.contents : None)
          `Account for ${who}, ${periodKey} (UTC).${breached
              ? " It is frozen because its limit was exceeded. No wake can use it until you save a limit that covers the committed amount."
              : ""}`
        | None if !isAgentScope() => unusable
        | None =>
          switch agentAccount.contents {
          | NotShown => "Enter an agent reference to see its account."
          | AccountLoading => "Loading this agent's account…"
          | AccountFailed => "This agent's account could not be loaded. Try showing it again."
          | Shown(AgentMissing(_)) => "No agent has this reference."
          | Shown(ConfigurationMissing(_) | Available(_)) => unusable
          }
        },
      )
      let show = (write, read: ModelControlsSource.usage => string) =>
        write(account->Option.mapOr("", read))
      showLimit->show(account => unitsText(account.hardLimitUnits, account))
      showHeld->show(account => unitsText(account.reservedUnits, account))
      showSettled->show(account => unitsText(account.settledUnits, account))
      showCommitted->show(account => unitsText(account.committedUnits, account))
      showBeyond->show(beyondReservedText)
      setHidden(amounts, account == None)
      newLimit.showReadout(
        switch (account, parseWhole(entryOf(newLimit.control))) {
        | (Some(account), Some(units)) => `Equals ${unitsText(units, account)}.`
        | _ => ""
        },
      )
      limitOperation.confirmWhen(sent =>
        accountOf(sent.change.agentId)->Option.mapOr(false, current => showsLimit(sent, current))
      )
      renderCap()
    })

  let renderFrozen = () => {
    let (breaches, hasMore, currentPeriod) = switch view.contents {
    | Some({breachedAccounts, hasMoreBreachedAccounts, globalUsage}) => (
        breachedAccounts,
        hasMoreBreachedAccounts,
        globalUsage->Null.toOption->Option.map(usage => usage.periodKey),
      )
    | None => ([], false, None)
    }
    let lines = breaches->Array.map(breach => breachText(breach, ~currentPeriod))
    if lines != shownFrozen.contents {
      shownFrozen := lines
      frozenList->setText("")
      lines->Array.forEach(line => frozenList->appendChild(makeChild("li", line)))
    }
    let count = Array.length(lines)
    showFrozenState(
      if view.contents == None {
        ""
      } else if count == 0 {
        "No account is frozen."
      } else {
        `${hasMore ? "Showing the newest " : ""}${Int.toString(count)} frozen ${count == 1
            ? "account"
            : "accounts"}.${hasMore ? " Older ones are not listed." : ""}`
      },
    )
  }

  let render = () => {
    let signedIn = auth.contents == SignedIn
    showStatus(
      switch auth.contents {
      | SignedOut => "Sign in as an administrator to use the model controls."
      | Working => "Opening secure sign-in…"
      | Error => "Sign-in could not be completed. Sign in again to use the model controls."
      | SignedIn =>
        switch access.contents {
        | Loading => "Loading the model controls…"
        | NoAccess => "Only administrators can see or change the model controls."
        | Failed => "The current state could not be loaded. Reload the page to try again. You can still pause or resume model calls."
        | Ready => ""
        }
      },
    )
    showPauseState(
      switch view.contents {
      | _ if access.contents == Failed => "Whether model calls are paused is not known right now."
      | Some({globalPaused: true}) => "Model calls are paused for every agent."
      | Some({globalPaused: false}) => "Model calls are not paused."
      | None => ""
      },
    )
    let configuration = savedConfiguration()
    showConfigState(
      switch (view.contents, configuration) {
      | (None, _) => ""
      | (_, None) => "The model is not configured, so no agent can wake."
      | (Some({globalUsage}), Some({updatedAt})) =>
        `Last saved ${ReportReviewUi.dateText(updatedAt)}.${globalUsage == Null.null
            ? " The saved configuration cannot be used. Correct it and save it again."
            : ""}`
      },
    )
    showPace(
      switch savedPacing() {
      | _ if view.contents == None => ""
      | None => "Scheduling is not configured, so no agent wakes on a schedule. Owners can still wake their own agents."
      | Some(pace) => paceText(pace)
      },
    )
    showPaceChoice()
    renderFrozen()
    renderAccount.contents()
    let hide = (group, hidden) => {
      if hidden && WakeHistoryUi.hasFocus(group) {
        heading->focusElement
      }
      setHidden(group, hidden)
    }
    let ready = signedIn && access.contents == Ready
    pauseGroup->hide(!ready && !(signedIn && access.contents == Failed))
    [frozenGroup, configGroup, limitGroup, capGroup]->Array.forEach(group => group->hide(!ready))
  }

  let periodTimer = ref(None)
  let clearPeriodTimer = () => {
    periodTimer.contents->Option.forEach(timer => clearTimeout(timer))
    periodTimer := None
  }
  let clear = () => {
    clearPeriodTimer()
    pauseOperation.reset()
    configOperation.reset()
    limitOperation.reset()
    capOperation.reset()
    closeAgent()
    view := None
    scope.control->setValue("global")
    agentReference.control->setValue("")
    agentReference.showProblem("")
    clearLimitEntry()
    clearCapEntry()
    fillConfig()
    [showPauseOutcome, showConfigOutcome, showLimitOutcome, showCapOutcome]->Array.forEach(write =>
      write("")
    )
  }
  let showView = (next: ModelControlsSource.view) => {
    let settingsOf = (view: option<ModelControlsSource.view>) =>
      view
      ->Option.flatMap(view => view.configuration->Null.toOption)
      ->Option.map(saved => (saved :> ModelControlsSource.settings))
    let previous = settingsOf(view.contents)
    let current = settingsOf(Some(next))
    let changed = switch (previous, current) {
    | (Some(previous), Some(current)) => !sameSettings(previous, current)
    | (None, None) => false
    | _ => true
    }
    let wasReady = view.contents != None
    view := Some(next)
    access := Ready
    if !paceDirty.contents {
      fillPace()
    }
    if !dirty.contents {
      fillConfig()
    } else if wasReady && changed && !configOperation.isWorking() {
      showConfigOutcome(
        "The saved configuration changed while you were editing. Saving will replace it; discard your changes to see it.",
      )
    }
    pauseOperation.confirmWhen(paused => paused == next.globalPaused)
    configOperation.confirmWhen(({settings}) =>
      current->Option.mapOr(false, current => sameSettings(current, settings))
    )
    render()
  }

  let rec openView = () => {
    stopView.contents()
    stopView :=
      source.subscribeView(
        frame =>
          switch frame {
          | Some(next) =>
            showView(next)
            clearPeriodTimer()
            // The server does not re-run these reads when only the date changes.
            let untilNextDay = WakeHistoryUi.dayMs - Date.now() % WakeHistoryUi.dayMs
            periodTimer :=
              Some(
                setTimeout(() => {
                  openView()
                  shownAgentId.contents->Option.forEach(openAgent)
                }, Float.toInt(untilNextDay + WakeHistoryUi.periodChangeSlackMs)),
              )
          | None => clear()
          },
        code => {
          access :=
            switch code {
            | "unauthenticated" => Loading
            | code if WakeHistorySource.losesAccess(code) => NoAccess
            | _ => Failed
            }
          render()
        },
      )
  }
  root->appendChild(section)
  fillConfig()
  openView()
  let stopAuth = subscribeAuth(next => {
    auth := next
    render()
  })

  {
    destroy: () => {
      stopAuth()
      stopView.contents()
      clear()
    },
  }
}
