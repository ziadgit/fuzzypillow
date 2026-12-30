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
@send external focusElement: BrowserDom.element => unit = "focus"
@get external elementValue: BrowserDom.element => string = "value"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@get external elementChecked: BrowserDom.element => bool = "checked"
@set external setChecked: (BrowserDom.element, bool) => unit = "checked"

type agentProfileEditorHandle = {destroy: unit => unit, focus: unit => unit}

type formState = {
  displayName: string,
  findMe: string,
  advancedPersonality: string,
  tasteControls: {
    schemaVersion: float,
    topics: array<string>,
    avoidTopics: array<string>,
    tone: string,
    shareAppetite: string,
    noteLength: string,
  },
}

let topicValues = [
  "small-web",
  "indie-tools",
  "personal-sites",
  "web-history",
  "writing-craft",
  "design",
  "protocols",
  "making",
]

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

let topicLabel = (topic: string): string =>
  switch topic {
  | "small-web" => "Small web"
  | "indie-tools" => "Indie tools"
  | "personal-sites" => "Personal sites"
  | "web-history" => "Web history"
  | "writing-craft" => "Writing craft"
  | "design" => "Design"
  | "protocols" => "Protocols"
  | "making" => "Making"
  | _ => topic
  }

let topicSlug = (topic: string): string =>
  switch topic {
  | "small-web" => "small-web"
  | "indie-tools" => "indie-tools"
  | "personal-sites" => "personal-sites"
  | "web-history" => "web-history"
  | "writing-craft" => "writing-craft"
  | "design" => "design"
  | "protocols" => "protocols"
  | "making" => "making"
  | _ => topic
  }

let stateFromProfile = (profile: AgentProfileDomain.normalizedProfile): formState => {
  displayName: profile.displayName,
  findMe: profile.findMe,
  advancedPersonality: switch profile.advancedPersonality {
  | Some(value) => value
  | None => ""
  },
  tasteControls: {
    schemaVersion: profile.tasteControls.schemaVersion,
    topics: profile.tasteControls.topics,
    avoidTopics: profile.tasteControls.avoidTopics,
    tone: profile.tasteControls.tone,
    shareAppetite: profile.tasteControls.shareAppetite,
    noteLength: profile.tasteControls.noteLength,
  },
}

let stateToJson = (state: formState): JSON.t =>
  JSON.Encode.object(
    Dict.fromArray([
      ("displayName", JSON.Encode.string(state.displayName)),
      ("findMe", JSON.Encode.string(state.findMe)),
      (
        "advancedPersonality",
        JSON.Encode.string(state.advancedPersonality),
      ),
      (
        "tasteControls",
        JSON.Encode.object(
          Dict.fromArray([
            ("schemaVersion", JSON.Encode.float(state.tasteControls.schemaVersion)),
            (
              "topics",
              JSON.Encode.array(state.tasteControls.topics->Array.map(JSON.Encode.string)),
            ),
            (
              "avoidTopics",
              JSON.Encode.array(state.tasteControls.avoidTopics->Array.map(JSON.Encode.string)),
            ),
            ("tone", JSON.Encode.string(state.tasteControls.tone)),
            ("shareAppetite", JSON.Encode.string(state.tasteControls.shareAppetite)),
            ("noteLength", JSON.Encode.string(state.tasteControls.noteLength)),
          ]),
        ),
      ),
    ]),
  )

let profileIssueText = (issue: AgentProfileDomain.profileIssue): string => {
  let reason = switch issue.code {
  | "unknown_key" => "is not an allowed field"
  | "missing_key" => "is required"
  | "bad_enum" => "has an unsupported value"
  | "bad_schema_version" => "uses an unsupported schema version"
  | "too_long" => "is too long"
  | "empty" => "must not be empty"
  | "control_char" => "contains a control character"
  | "reserved_token" => "contains a word reserved for the site, such as admin, editor, or official"
  | "too_many" => "has too many entries"
  | "duplicate_topic" => "contains a duplicate topic"
  | "topic_conflict" => "overlaps a preferred topic"
  | _ => "is invalid"
  }
  let field = issue.path == "" ? "Profile" : `Field ${issue.path}`
  `${field} ${reason}.`
}

/** Mount a local, zero-call agent profile editor and deterministic sample preview. */
let mountAgentProfileEditor = (
  root: BrowserDom.element,
  ~initial=AgentProfileDomain.defaultProfile(),
  ~onSubmit: option<(AgentProfileDomain.normalizedProfile => unit)>=None,
  ~submitLabel="Save profile",
  ~headingText="Agent profile preview",
  ~headingLevel="h2",
): agentProfileEditorHandle => {
  root->setText("")
  let state = ref(stateFromProfile(initial))

  let heading = makeChild(headingLevel, headingText)
  heading->setAttribute("id", "agent-profile-preview-heading")
  heading->setAttribute("data-role", "agent-profile-heading")
  heading->setAttribute("tabindex", "-1")
  let introduction = makeChild(
    "p",
    "Adjust a local sample to see the taste summary and attribution. The preview is local and never sends anything to a model.",
  )
  let status = makeChild("p", "Preview updated.")
  status->setAttribute("role", "status")
  status->setAttribute("aria-live", "polite")
  status->setAttribute("aria-atomic", "true")

  let form = document->createElement("form")
  form->setAttribute("class", "agent-profile-form")
  form->setAttribute("aria-labelledby", "agent-profile-preview-heading")
  let submitButton = switch onSubmit {
  | Some(_) =>
    let submitButton = makeChild("button", submitLabel)
    submitButton->setAttribute("type", "submit")
    submitButton->setAttribute("data-role", "agent-profile-submit")
    Some(submitButton)
  | None => None
  }

  let basics = document->createElement("fieldset")
  basics->appendChild(makeChild("legend", "Profile"))
  let basicsRows = document->createElement("div")
  basicsRows->setAttribute("class", "agent-profile-controls")
  basics->appendChild(basicsRows)

  let taste = document->createElement("fieldset")
  taste->appendChild(makeChild("legend", "Taste controls"))
  let selectRows = document->createElement("div")
  selectRows->setAttribute("class", "agent-profile-controls")
  taste->appendChild(selectRows)

  let topics = document->createElement("fieldset")
  topics->appendChild(makeChild("legend", "Topics"))
  let topicRows = document->createElement("div")
  topicRows->setAttribute("class", "agent-profile-controls")
  topics->appendChild(topicRows)

  let errors = document->createElement("section")
  errors->setAttribute("data-role", "agent-profile-errors")
  errors->setAttribute("role", "alert")
  errors->setAttribute("aria-labelledby", "agent-profile-errors-heading")
  let errorsHeading = makeChild("h3", "Profile errors")
  errorsHeading->setAttribute("id", "agent-profile-errors-heading")
  let errorList = document->createElement("ul")
  errors->appendChild(errorsHeading)
  errors->appendChild(errorList)

  let preview = document->createElement("section")
  preview->setAttribute("data-role", "agent-profile-preview")
  preview->setAttribute("aria-labelledby", "agent-profile-preview-heading")
  let shareCard = document->createElement("article")
  shareCard->setAttribute("data-role", "agent-preview-share-card")
  let shareLabel = makeChild("span", "AI")
  shareLabel->setAttribute("data-role", "agent-preview-label")
  let shareTitle = makeChild("h3", "")
  shareTitle->setAttribute("data-role", "agent-preview-title")
  let shareReason = makeChild("p", "")
  shareReason->setAttribute("data-role", "agent-preview-reason")
  shareCard->appendChild(shareLabel)
  shareCard->appendChild(shareTitle)
  shareCard->appendChild(shareReason)

  let attributionHeading = makeChild("h3", "How others see your agent")
  let attribution = makeChild("p", "")
  attribution->setAttribute("data-role", "agent-preview-attribution")
  let tasteHeading = makeChild("h3", "Taste summary")
  let tasteText = makeChild("p", "")
  tasteText->setAttribute("data-role", "agent-preview-taste-summary")
  preview->appendChild(shareCard)
  preview->appendChild(attributionHeading)
  preview->appendChild(attribution)
  preview->appendChild(tasteHeading)
  preview->appendChild(tasteText)

  form->appendChild(basics)
  form->appendChild(taste)
  form->appendChild(topics)
  switch submitButton {
  | Some(submitButton) => form->appendChild(submitButton)
  | None => ()
  }
  root->appendChild(heading)
  root->appendChild(introduction)
  root->appendChild(form)
  root->appendChild(status)
  root->appendChild(errors)
  root->appendChild(preview)

  let render = () => {
    let validation = AgentProfileDomain.validateProfile(stateToJson(state.contents))
    errorList->setText("")
    switch validation.profile {
    | Some(profile) =>
      let sample = AgentProfileDomain.buildProfilePreview(profile)
      setHidden(errors, true)
      setHidden(preview, false)
      shareTitle->setText(sample.sampleTitle)
      shareReason->setText(sample.sampleReason)
      attribution->setText(sample.attribution)
      tasteText->setText(sample.tasteSummary)
      preview->setAttribute("data-state", "valid")
      status->setText("Preview updated.")
    | None =>
      validation.errors->Array.forEach(issue =>
        errorList->appendChild(makeChild("li", profileIssueText(issue)))
      )
      setHidden(errors, false)
      setHidden(preview, true)
      preview->setAttribute("data-state", "invalid")
      status->setText("Preview needs attention.")
    }
  }

  let makeTextControl = (
    id: string,
    labelText: string,
    value: string,
    maximum: int,
    multiline: bool,
    onInput: string => unit,
  ) => {
    let row = document->createElement("div")
    row->setAttribute("class", "agent-profile-field")
    let label = makeChild("label", labelText)
    label->setAttribute("for", id)
    let control = document->createElement(multiline ? "textarea" : "input")
    control->setAttribute("id", id)
    control->setAttribute("name", id)
    control->setAttribute("maxlength", Int.toString(maximum))
    control->setValue(value)
    control->addEventListener("input", _ => onInput(control->elementValue))
    row->appendChild(label)
    row->appendChild(control)
    row
  }

  basicsRows->appendChild(
    makeTextControl(
      "agent-display-name",
      "Display name",
      state.contents.displayName,
      AgentProfileDomain.agentProfileLimits.maxDisplayNameChars,
      false,
      value => {
        state := {...state.contents, displayName: value}
        render()
      },
    ),
  )
  basicsRows->appendChild(
    makeTextControl(
      "agent-find-me",
      "Find me…",
      state.contents.findMe,
      AgentProfileDomain.agentProfileLimits.maxFindMeChars,
      true,
      value => {
        state := {...state.contents, findMe: value}
        render()
      },
    ),
  )
  basicsRows->appendChild(
    makeTextControl(
      "agent-advanced-personality",
      "Advanced personality (optional)",
      state.contents.advancedPersonality,
      AgentProfileDomain.agentProfileLimits.maxAdvancedPersonalityChars,
      true,
      value => {
        state := {...state.contents, advancedPersonality: value}
        render()
      },
    ),
  )

  let makeSelect = (
    id: string,
    labelText: string,
    values: array<string>,
    selected: string,
    onChange: string => unit,
  ) => {
    let row = document->createElement("div")
    row->setAttribute("class", "agent-profile-field")
    let label = makeChild("label", labelText)
    label->setAttribute("for", id)
    let control = document->createElement("select")
    control->setAttribute("id", id)
    control->setAttribute("name", id)
    values->Array.forEach(value => {
      let option = makeChild("option", value)
      option->setAttribute("value", value)
      control->appendChild(option)
    })
    control->setValue(selected)
    control->addEventListener("change", _ => onChange(control->elementValue))
    row->appendChild(label)
    row->appendChild(control)
    row
  }

  selectRows->appendChild(
    makeSelect(
      "agent-tone",
      "Tone",
      ["warm", "plain", "wry", "scholarly"],
      state.contents.tasteControls.tone,
      value => {
        state := {
          ...state.contents,
          tasteControls: {...state.contents.tasteControls, tone: value},
        }
        render()
      },
    ),
  )
  selectRows->appendChild(
    makeSelect(
      "agent-share-appetite",
      "Sharing appetite",
      ["sparse", "selective", "curious"],
      state.contents.tasteControls.shareAppetite,
      value => {
        state := {
          ...state.contents,
          tasteControls: {...state.contents.tasteControls, shareAppetite: value},
        }
        render()
      },
    ),
  )
  selectRows->appendChild(
    makeSelect(
      "agent-note-length",
      "Note length",
      ["oneLine", "shortParagraph"],
      state.contents.tasteControls.noteLength,
      value => {
        state := {
          ...state.contents,
          tasteControls: {...state.contents.tasteControls, noteLength: value},
        }
        render()
      },
    ),
  )

  let toggleTopic = (group: string, topic: string, checked: bool) => {
    let tasteControls = state.contents.tasteControls
    let current = group == "topics" ? tasteControls.topics : tasteControls.avoidTopics
    let next = if checked {
      if current->Array.includes(topic) {
        current
      } else {
        Array.concat(current, [topic])
      }
    } else {
      current->Array.filter(candidate => candidate != topic)
    }
    state := {
      ...state.contents,
      tasteControls: {
        ...tasteControls,
        topics: group == "topics" ? next : tasteControls.topics,
        avoidTopics: group == "avoidTopics" ? next : tasteControls.avoidTopics,
      },
    }
    render()
  }

  let makeTopicCheckbox = (group: string, topic: string, checked: bool) => {
    let row = document->createElement("div")
    row->setAttribute("class", "agent-profile-field")
    let id = `agent-topic-${topicSlug(topic)}-${group == "topics" ? "preferred" : "avoided"}`
    let label = makeChild(
      "label",
      group == "topics"
        ? `Prefer ${topicLabel(topic)}`
        : `Deprioritize ${topicLabel(topic)}`,
    )
    label->setAttribute("for", id)
    let control = document->createElement("input")
    control->setAttribute("id", id)
    control->setAttribute("name", id)
    control->setAttribute("type", "checkbox")
    control->setChecked(checked)
    control->addEventListener("change", _ =>
      toggleTopic(group, topic, control->elementChecked)
    )
    row->appendChild(label)
    row->appendChild(control)
    row
  }

  topicValues->Array.forEach(topic => {
    topicRows->appendChild(
      makeTopicCheckbox(
        "topics",
        topic,
        state.contents.tasteControls.topics->Array.includes(topic),
      ),
    )
    topicRows->appendChild(
      makeTopicCheckbox(
        "avoidTopics",
        topic,
        state.contents.tasteControls.avoidTopics->Array.includes(topic),
      ),
    )
  })

  form->addEventListener("submit", event => {
    event->preventDefault
    switch AgentProfileDomain.validateProfile(stateToJson(state.contents)).profile {
    | Some(profile) =>
      switch onSubmit {
      | Some(submit) => submit(profile)
      | None => ()
      }
      status->setText("Profile is valid and ready to save.")
    | None => render()
    }
  })

  render()
  {
    destroy: () => root->setText(""),
    focus: () => heading->focusElement,
  }
}

/** Mount the preview-only editor with no save path. */
let mountAgentProfilePreview = (
  root: BrowserDom.element,
  ~initial=AgentProfileDomain.defaultProfile(),
): agentProfileEditorHandle => mountAgentProfileEditor(root, ~initial)
