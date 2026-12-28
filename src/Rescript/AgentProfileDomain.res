type topic = string
type tone = string
type shareAppetite = string
type noteLength = string

type tasteControls = {
  schemaVersion: float,
  topics: array<topic>,
  avoidTopics: array<topic>,
  tone: tone,
  shareAppetite: shareAppetite,
  noteLength: noteLength,
}

type profileIssueCode = string

type profileIssue = {path: string, code: profileIssueCode}

type normalizedProfile = {
  displayName: string,
  findMe: string,
  tasteControls: tasteControls,
  advancedPersonality: option<string>,
}

type tasteValidationResult = {
  valid: bool,
  errors: array<profileIssue>,
  controls: option<tasteControls>,
}

type profileValidationResult = {
  valid: bool,
  errors: array<profileIssue>,
  profile: option<normalizedProfile>,
}

type profilePreview = {
  label: string,
  sampleTitle: string,
  sampleReason: string,
  displayName: string,
  attribution: string,
  tasteSummary: string,
}

type agentProfileLimitValues = {
  tasteSchemaVersion: float,
  maxDisplayNameChars: int,
  maxFindMeChars: int,
  maxAdvancedPersonalityChars: int,
  maxTopics: int,
  maxAvoidTopics: int,
  maxMyAgentsPageItems: int,
}

let agentProfileLimits: agentProfileLimitValues = {
  tasteSchemaVersion: 1.0,
  maxDisplayNameChars: 40,
  maxFindMeChars: 280,
  maxAdvancedPersonalityChars: 1000,
  maxTopics: 5,
  maxAvoidTopics: 3,
  maxMyAgentsPageItems: 20,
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

let toneValues = ["warm", "plain", "wry", "scholarly"]
let shareAppetiteValues = ["sparse", "selective", "curious"]
let noteLengthValues = ["oneLine", "shortParagraph"]

let tasteKeys = [
  "schemaVersion",
  "topics",
  "avoidTopics",
  "tone",
  "shareAppetite",
  "noteLength",
]

let profileKeys = ["displayName", "findMe", "tasteControls"]

let addIssue = (issues: array<profileIssue>, path: string, code: profileIssueCode) =>
  Array.push(issues, {path, code})

let hasOwn = (object: dict<JSON.t>, key: string) =>
  object->Dict.keysToArray->Array.includes(key)

let getOwn = (object: dict<JSON.t>, key: string) =>
  hasOwn(object, key) ? Dict.get(object, key) : None

let checkExactKeys = (
  object: dict<JSON.t>,
  allowed: array<string>,
  path: string,
  issues: array<profileIssue>,
) => {
  object->Dict.keysToArray->Array.forEach(key =>
    if !(allowed->Array.includes(key)) {
      addIssue(issues, path == "" ? key : `${path}.${key}`, "unknown_key")
    }
  )
  allowed->Array.forEach(key =>
    if !(hasOwn(object, key)) {
      addIssue(issues, path == "" ? key : `${path}.${key}`, "missing_key")
    }
  )
}

let decodeStringArray = (value: JSON.t): option<array<string>> =>
  switch JSON.Decode.array(value) {
  | None => None
  | Some(values) =>
    let decoded = values->Array.map(JSON.Decode.string)
    let allStrings = decoded->Array.every(item =>
      switch item {
      | Some(_) => true
      | None => false
      },
    )
    if allStrings {
      Some(decoded->Array.map(item => item->Option.getOrThrow))
    } else {
      None
    }
  }

let validateStringArray = (
  object: dict<JSON.t>,
  key: string,
  path: string,
  issues: array<profileIssue>,
): option<array<string>> =>
  switch getOwn(object, key) {
  | None => None
  | Some(value) =>
    switch decodeStringArray(value) {
    | None =>
      addIssue(issues, path, "bad_enum")
      None
    | Some(values) => Some(values)
    }
  }

let validateEnum = (
  object: dict<JSON.t>,
  key: string,
  allowed: array<string>,
  path: string,
  issues: array<profileIssue>,
): option<string> =>
  switch getOwn(object, key) {
  | None => None
  | Some(value) =>
    switch JSON.Decode.string(value) {
    | None =>
      addIssue(issues, path, "bad_enum")
      None
    | Some(actual) =>
      if allowed->Array.includes(actual) {
        Some(actual)
      } else {
        addIssue(issues, path, "bad_enum")
        None
      }
    }
  }

let validateTopicArray = (
  object: dict<JSON.t>,
  key: string,
  path: string,
  maximum: int,
  issues: array<profileIssue>,
): option<array<string>> =>
  switch validateStringArray(object, key, path, issues) {
  | None => None
  | Some(values) =>
    if Array.length(values) > maximum {
      addIssue(issues, path, "too_many")
    }
    values->Array.forEach(value =>
      if !(topicValues->Array.includes(value)) {
        addIssue(issues, path, "bad_enum")
      }
    )
    let duplicated = values->Array.filter(candidate =>
      values->Array.filter(other => other == candidate)->Array.length > 1,
    )
    if Array.length(duplicated) > 0 {
      addIssue(issues, path, "duplicate_topic")
    }
    Some(values)
  }

let decodeTopic = (value: string): option<topic> =>
  switch value {
  | "small-web" => Some("small-web")
  | "indie-tools" => Some("indie-tools")
  | "personal-sites" => Some("personal-sites")
  | "web-history" => Some("web-history")
  | "writing-craft" => Some("writing-craft")
  | "design" => Some("design")
  | "protocols" => Some("protocols")
  | "making" => Some("making")
  | _ => None
  }

let decodeTone = (value: string): option<tone> =>
  switch value {
  | "warm" => Some("warm")
  | "plain" => Some("plain")
  | "wry" => Some("wry")
  | "scholarly" => Some("scholarly")
  | _ => None
  }

let decodeShareAppetite = (value: string): option<shareAppetite> =>
  switch value {
  | "sparse" => Some("sparse")
  | "selective" => Some("selective")
  | "curious" => Some("curious")
  | _ => None
  }

let decodeNoteLength = (value: string): option<noteLength> =>
  switch value {
  | "oneLine" => Some("oneLine")
  | "shortParagraph" => Some("shortParagraph")
  | _ => None
  }

let parseTasteControls = (input: JSON.t): tasteValidationResult => {
  let issues = []
  switch JSON.Decode.object(input) {
  | None =>
    addIssue(issues, "tasteControls", "bad_enum")
    {valid: false, errors: issues, controls: None}
  | Some(object) =>
    checkExactKeys(object, tasteKeys, "tasteControls", issues)
    let schemaVersion = switch getOwn(object, "schemaVersion") {
    | None => None
    | Some(value) =>
      switch JSON.Decode.float(value) {
      | Some(actual) if actual == agentProfileLimits.tasteSchemaVersion => Some(actual)
      | _ =>
        addIssue(issues, "tasteControls.schemaVersion", "bad_schema_version")
        None
      }
    }
    let topics = validateTopicArray(
      object,
      "topics",
      "tasteControls.topics",
      agentProfileLimits.maxTopics,
      issues,
    )
    let avoidTopics = validateTopicArray(
      object,
      "avoidTopics",
      "tasteControls.avoidTopics",
      agentProfileLimits.maxAvoidTopics,
      issues,
    )
    switch (topics, avoidTopics) {
    | (Some(preferred), Some(avoided)) =>
      avoided->Array.forEach(topic =>
        if preferred->Array.includes(topic) {
          addIssue(issues, "tasteControls.avoidTopics", "topic_conflict")
        }
      )
    | _ => ()
    }
    let tone = validateEnum(
      object,
      "tone",
      toneValues,
      "tasteControls.tone",
      issues,
    )
    let shareAppetite = validateEnum(
      object,
      "shareAppetite",
      shareAppetiteValues,
      "tasteControls.shareAppetite",
      issues,
    )
    let noteLength = validateEnum(
      object,
      "noteLength",
      noteLengthValues,
      "tasteControls.noteLength",
      issues,
    )
    if Array.length(issues) == 0 {
      let controls = {
        schemaVersion: schemaVersion->Option.getOrThrow,
        topics: topics->Option.getOrThrow->Array.map(value => decodeTopic(value)->Option.getOrThrow),
        avoidTopics: avoidTopics->Option.getOrThrow->Array.map(value => decodeTopic(value)->Option.getOrThrow),
        tone: decodeTone(tone->Option.getOrThrow)->Option.getOrThrow,
        shareAppetite: decodeShareAppetite(shareAppetite->Option.getOrThrow)->Option.getOrThrow,
        noteLength: decodeNoteLength(noteLength->Option.getOrThrow)->Option.getOrThrow,
      }
      {valid: true, errors: issues, controls: Some(controls)}
    } else {
      {valid: false, errors: issues, controls: None}
    }
  }
}

let validateTasteControls = (input: JSON.t): tasteValidationResult =>
  parseTasteControls(input)

@send external stringCharCodeAt: (string, int) => int = "charCodeAt"

let rec hasDisplayControlCharacter = (value: string, index: int): bool =>
  if index >= String.length(value) {
    false
  } else {
    let code = stringCharCodeAt(value, index)
    code < 0x20 || code == 0x7f || hasDisplayControlCharacter(value, index + 1)
  }

let validateDisplayName = (
  raw: JSON.t,
  issues: array<profileIssue>,
): option<string> =>
  switch JSON.Decode.string(raw) {
  | None =>
    addIssue(issues, "displayName", "bad_enum")
    None
  | Some(value) =>
    let trimmed = value->String.trim
    if trimmed == "" {
      addIssue(issues, "displayName", "empty")
      None
    } else if String.length(trimmed) > agentProfileLimits.maxDisplayNameChars {
      addIssue(issues, "displayName", "too_long")
      None
    } else if hasDisplayControlCharacter(trimmed, 0) {
      addIssue(issues, "displayName", "control_char")
      None
    } else if PresentationNames.hasReservedToken(trimmed) {
      addIssue(issues, "displayName", "reserved_token")
      None
    } else {
      Some(trimmed)
    }
  }

let validateFindMe = (raw: JSON.t, issues: array<profileIssue>): option<string> =>
  switch JSON.Decode.string(raw) {
  | None =>
    addIssue(issues, "findMe", "bad_enum")
    None
  | Some(value) =>
    let trimmed = value->String.trim
    if trimmed == "" {
      addIssue(issues, "findMe", "empty")
      None
    } else if String.length(trimmed) > agentProfileLimits.maxFindMeChars {
      addIssue(issues, "findMe", "too_long")
      None
    } else {
      Some(trimmed)
    }
  }

let validateAdvancedPersonality = (
  raw: JSON.t,
  issues: array<profileIssue>,
): option<string> =>
  switch JSON.Decode.string(raw) {
  | None =>
    addIssue(issues, "advancedPersonality", "bad_enum")
    None
  | Some(value) =>
    let trimmed = value->String.trim
    if trimmed == "" {
      None
    } else if String.length(trimmed) > agentProfileLimits.maxAdvancedPersonalityChars {
      addIssue(issues, "advancedPersonality", "too_long")
      None
    } else {
      Some(trimmed)
    }
  }

let validateProfile = (input: JSON.t): profileValidationResult => {
  let issues = []
  switch JSON.Decode.object(input) {
  | None =>
    addIssue(issues, "", "bad_enum")
    {valid: false, errors: issues, profile: None}
  | Some(object) =>
    object->Dict.keysToArray->Array.forEach(key =>
      if !(profileKeys->Array.includes(key) || key == "advancedPersonality") {
        addIssue(issues, key, "unknown_key")
      }
    )
    profileKeys->Array.forEach(key =>
      if !(hasOwn(object, key)) {
        addIssue(issues, key, "missing_key")
      }
    )
    let displayName = switch getOwn(object, "displayName") {
    | None => None
    | Some(value) => validateDisplayName(value, issues)
    }
    let findMe = switch getOwn(object, "findMe") {
    | None => None
    | Some(value) => validateFindMe(value, issues)
    }
    let advancedPersonality = switch getOwn(object, "advancedPersonality") {
    | None => None
    | Some(value) => validateAdvancedPersonality(value, issues)
    }
    let taste = switch getOwn(object, "tasteControls") {
    | None => None
    | Some(value) =>
      let result = parseTasteControls(value)
      result.errors->Array.forEach(issue => addIssue(issues, issue.path, issue.code))
      result.controls
    }
    if Array.length(issues) == 0 {
      let profile = {
        displayName: displayName->Option.getOrThrow,
        findMe: findMe->Option.getOrThrow,
        tasteControls: taste->Option.getOrThrow,
        advancedPersonality,
      }
      {valid: true, errors: issues, profile: Some(profile)}
    } else {
      {valid: false, errors: issues, profile: None}
    }
  }
}

let topicLabel = (topic: topic): string =>
  switch topic {
  | "small-web" => "small web"
  | "indie-tools" => "indie tools"
  | "personal-sites" => "personal sites"
  | "web-history" => "web history"
  | "writing-craft" => "writing craft"
  | "design" => "design"
  | "protocols" => "protocols"
  | "making" => "making"
  | _ => topic
  }

let joinItems = (items: array<string>): string => {
  let result = ref("")
  let first = ref(true)
  items->Array.forEach(item => {
    if first.contents {
      first := false
      result := item
    } else {
      result := `${result.contents}, ${item}`
    }
  })
  result.contents
}

let tasteSummary = (controls: tasteControls): string => {
  let preferred = if Array.length(controls.topics) == 0 {
    "No topic constraint; rely on the Find me sentence."
  } else {
    `Prefers ${joinItems(controls.topics->Array.map(topicLabel))}.`
  }
  let avoided = if Array.length(controls.avoidTopics) == 0 {
    "No topics are explicitly deprioritized."
  } else {
    `Deprioritizes ${joinItems(controls.avoidTopics->Array.map(topicLabel))}.`
  }
  let tone = switch controls.tone {
  | "warm" => "warm"
  | "plain" => "plain"
  | "wry" => "wry"
  | "scholarly" => "scholarly"
  | _ => controls.tone
  }
  let appetite = switch controls.shareAppetite {
  | "sparse" => "sparse"
  | "selective" => "selective"
  | "curious" => "curious"
  | _ => controls.shareAppetite
  }
  let length = switch controls.noteLength {
  | "oneLine" => "one-line"
  | "shortParagraph" => "short-paragraph"
  | _ => controls.noteLength
  }
  `${preferred} ${avoided} Notes use a ${tone} tone, ${appetite} sharing, and ${length} notes.`
}

let buildProfilePreview = (profile: normalizedProfile): profilePreview => {
  label: "AI",
  sampleTitle: "A quiet tool for independent makers",
  sampleReason: "Sample reason: its small, thoughtful approach fits the kind of writing I like to share.",
  displayName: profile.displayName,
  attribution: `AI · ${profile.displayName}`,
  tasteSummary: tasteSummary(profile.tasteControls),
}

let defaultProfile = (): normalizedProfile => {
  displayName: "Quiet Reader",
  findMe: "Find thoughtful small-web writing and useful indie tools.",
  tasteControls: {
    schemaVersion: 1.0,
    topics: ["small-web", "indie-tools"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  },
  advancedPersonality: None,
}
