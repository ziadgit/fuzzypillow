type themeTokens = {
  schemaVersion: float,
  palette: {
    background: string,
    surface: string,
    ink: string,
    inkMuted: string,
    accent: string,
    accentInk: string,
    rule: string,
    focus: string,
  },
  typography: {
    heading: string,
    body: string,
    scaleRatio: float,
    baseFontSizePx: float,
  },
  spacing: {
    scale: string,
    measure: string,
  },
  border: {weightPx: float},
  density: string,
  accents: {geometry: string},
}

/** Encode the closed typed token object without introducing an open shape. */
let themeTokensToJson = (tokens: themeTokens): JSON.t =>
  JSON.Encode.object(
    Dict.fromArray([
      ("schemaVersion", JSON.Encode.float(tokens.schemaVersion)),
      (
        "palette",
        JSON.Encode.object(
          Dict.fromArray([
            ("background", JSON.Encode.string(tokens.palette.background)),
            ("surface", JSON.Encode.string(tokens.palette.surface)),
            ("ink", JSON.Encode.string(tokens.palette.ink)),
            ("inkMuted", JSON.Encode.string(tokens.palette.inkMuted)),
            ("accent", JSON.Encode.string(tokens.palette.accent)),
            ("accentInk", JSON.Encode.string(tokens.palette.accentInk)),
            ("rule", JSON.Encode.string(tokens.palette.rule)),
            ("focus", JSON.Encode.string(tokens.palette.focus)),
          ]),
        ),
      ),
      (
        "typography",
        JSON.Encode.object(
          Dict.fromArray([
            ("heading", JSON.Encode.string(tokens.typography.heading)),
            ("body", JSON.Encode.string(tokens.typography.body)),
            ("scaleRatio", JSON.Encode.float(tokens.typography.scaleRatio)),
            ("baseFontSizePx", JSON.Encode.float(tokens.typography.baseFontSizePx)),
          ]),
        ),
      ),
      (
        "spacing",
        JSON.Encode.object(
          Dict.fromArray([
            ("scale", JSON.Encode.string(tokens.spacing.scale)),
            ("measure", JSON.Encode.string(tokens.spacing.measure)),
          ]),
        ),
      ),
      (
        "border",
        JSON.Encode.object(
          Dict.fromArray([("weightPx", JSON.Encode.float(tokens.border.weightPx))]),
        ),
      ),
      ("density", JSON.Encode.string(tokens.density)),
      (
        "accents",
        JSON.Encode.object(
          Dict.fromArray([("geometry", JSON.Encode.string(tokens.accents.geometry))]),
        ),
      ),
    ]),
  )

type tokenIssue = {path: string, code: string}
type contrastPairResult = {pair: string, ratio: float, floor: float, pass: bool}
type parsedTokens = {tokens: option<themeTokens>, issues: array<tokenIssue>}
type contrastAnalysis = {
  valid: bool,
  hardPairs: array<contrastPairResult>,
  hardFailures: array<contrastPairResult>,
  warnings: array<contrastPairResult>,
}
type saveValidationResult = {
  valid: bool,
  errors: array<tokenIssue>,
  warnings: array<contrastPairResult>,
}
type publishValidationResult = {
  valid: bool,
  errors: array<tokenIssue>,
  warnings: array<contrastPairResult>,
  contrastFailures: array<contrastPairResult>,
}
type themeLimitValues = {
  themeSchemaVersion: float,
  contrastNormalTextMin: float,
  contrastUiMin: float,
  contrastAaaInfo: float,
  maxThemeHistoryItems: float,
}

let themeLimits: themeLimitValues = {
  themeSchemaVersion: 1.0,
  contrastNormalTextMin: 4.5,
  contrastUiMin: 3.0,
  contrastAaaInfo: 7.0,
  maxThemeHistoryItems: 50.0,
}

let rootKeys = [
  "schemaVersion",
  "palette",
  "typography",
  "spacing",
  "border",
  "density",
  "accents",
]
let paletteKeys = [
  "background",
  "surface",
  "ink",
  "inkMuted",
  "accent",
  "accentInk",
  "rule",
  "focus",
]
let typographyKeys = ["heading", "body", "scaleRatio", "baseFontSizePx"]
let spacingKeys = ["scale", "measure"]
let borderKeys = ["weightPx"]
let accentsKeys = ["geometry"]

let shouldApplyPublishedThemeVersion = (
  currentVersionNumber: float,
  nextVersionNumber: float,
) =>
  currentVersionNumber < 1.0 || nextVersionNumber > currentVersionNumber

let presetTokens = (): themeTokens => {
  schemaVersion: 1.0,
  palette: {
    background: "#F5EFE3",
    surface: "#FCF8EE",
    ink: "#191512",
    inkMuted: "#4E463A",
    accent: "#9C2F1D",
    accentInk: "#F5EFE3",
    rule: "#3A342B",
    focus: "#1C4B9B",
  },
  typography: {
    heading: "geometric",
    body: "sans",
    scaleRatio: 1.25,
    baseFontSizePx: 16.0,
  },
  spacing: {scale: "normal", measure: "normal"},
  border: {weightPx: 2.0},
  density: "comfortable",
  accents: {geometry: "circle"},
}

let addIssue = (issues: array<tokenIssue>, path: string, code: string) =>
  Array.push(issues, {path, code})

let childPath = (parent: string, key: string) =>
  parent == "" ? key : `${parent}.${key}`

let hasOwn = (object: dict<JSON.t>, key: string) =>
  object->Dict.keysToArray->Array.includes(key)

let getOwn = (object: dict<JSON.t>, key: string) =>
  hasOwn(object, key) ? Dict.get(object, key) : None

let checkExactKeys = (
  object: dict<JSON.t>,
  allowed: array<string>,
  path: string,
  issues: array<tokenIssue>,
) => {
  let present = object->Dict.keysToArray
  present->Array.forEach(key =>
    if !(allowed->Array.includes(key)) {
      addIssue(issues, childPath(path, key), "unknown_key")
    }
  )
  allowed->Array.forEach(key =>
    if !(present->Array.includes(key)) {
      addIssue(issues, childPath(path, key), "missing_key")
    }
  )
}

let validateObject = (
  parent: dict<JSON.t>,
  key: string,
  allowed: array<string>,
  issues: array<tokenIssue>,
) =>
  if !hasOwn(parent, key) {
    None
  } else {
    switch JSON.Decode.object(Dict.getUnsafe(parent, key)) {
    | None =>
      addIssue(issues, key, "bad_enum")
      None
    | Some(object) =>
      checkExactKeys(object, allowed, key, issues)
      Some(object)
    }
  }

let validateEnum = (
  object: dict<JSON.t>,
  key: string,
  allowed: array<string>,
  path: string,
  issues: array<tokenIssue>,
) =>
  if !hasOwn(object, key) {
    ()
  } else {
    switch JSON.Decode.string(Dict.getUnsafe(object, key)) {
    | None => addIssue(issues, path, "bad_enum")
    | Some(actual) =>
      if !(allowed->Array.includes(actual)) {
        addIssue(issues, path, "bad_enum")
      }
    }
  }

let validateNumber = (
  object: dict<JSON.t>,
  key: string,
  allowed: array<float>,
  path: string,
  issues: array<tokenIssue>,
) =>
  if !hasOwn(object, key) {
    ()
  } else {
    switch JSON.Decode.float(Dict.getUnsafe(object, key)) {
    | None => addIssue(issues, path, "bad_number")
    | Some(actual) =>
      if !(allowed->Array.includes(actual)) {
        addIssue(issues, path, "bad_number")
      }
    }
  }

let isHexDigit = (character: string) =>
  String.includes("0123456789abcdefABCDEF", character)

let isHexColor = (value: string) =>
  String.length(value) == 7 &&
  String.getUnsafe(value, 0) == "#" &&
  [1, 2, 3, 4, 5, 6]->Array.every(index =>
    isHexDigit(String.getUnsafe(value, index))
  )

let validateColor = (
  object: dict<JSON.t>,
  key: string,
  path: string,
  issues: array<tokenIssue>,
) =>
  if !hasOwn(object, key) {
    ()
  } else {
    switch JSON.Decode.string(Dict.getUnsafe(object, key)) {
    | None => addIssue(issues, path, "bad_color")
    | Some(actual) =>
      if !isHexColor(actual) {
        addIssue(issues, path, "bad_color")
      }
    }
  }

let requiredString = (object: dict<JSON.t>, key: string) =>
  getOwn(object, key)
  ->Option.flatMap(JSON.Decode.string)
  ->Option.getOrThrow

let requiredNumber = (object: dict<JSON.t>, key: string) =>
  getOwn(object, key)
  ->Option.flatMap(JSON.Decode.float)
  ->Option.getOrThrow

let parseTokens = (input: JSON.t): parsedTokens => {
  let issues = []
  switch JSON.Decode.object(input) {
  | None =>
    addIssue(issues, "", "bad_enum")
    {tokens: None, issues}
  | Some(root) =>
    checkExactKeys(root, rootKeys, "", issues)
    if hasOwn(root, "schemaVersion") {
      switch getOwn(root, "schemaVersion")->Option.flatMap(JSON.Decode.float) {
      | None => addIssue(issues, "schemaVersion", "bad_schema_version")
      | Some(version) =>
        if version != themeLimits.themeSchemaVersion {
          addIssue(issues, "schemaVersion", "bad_schema_version")
        }
      }
    }
    let palette = validateObject(root, "palette", paletteKeys, issues)
    let typography = validateObject(root, "typography", typographyKeys, issues)
    let spacing = validateObject(root, "spacing", spacingKeys, issues)
    let border = validateObject(root, "border", borderKeys, issues)
    let accents = validateObject(root, "accents", accentsKeys, issues)
    switch palette {
    | Some(object) =>
      paletteKeys->Array.forEach(key => validateColor(object, key, `palette.${key}`, issues))
    | None => ()
    }
    switch typography {
    | Some(object) =>
      validateEnum(object, "heading", ["geometric", "grotesque", "serif", "mono"], "typography.heading", issues)
      validateEnum(object, "body", ["sans", "serif", "mono"], "typography.body", issues)
      validateNumber(object, "scaleRatio", [1.125, 1.2, 1.25, 1.333], "typography.scaleRatio", issues)
      validateNumber(object, "baseFontSizePx", [16.0, 17.0, 18.0], "typography.baseFontSizePx", issues)
    | None => ()
    }
    switch spacing {
    | Some(object) =>
      validateEnum(object, "scale", ["compact", "normal", "airy"], "spacing.scale", issues)
      validateEnum(object, "measure", ["narrow", "normal", "wide"], "spacing.measure", issues)
    | None => ()
    }
    switch border {
    | Some(object) => validateNumber(object, "weightPx", [1.0, 2.0, 3.0], "border.weightPx", issues)
    | None => ()
    }
    if hasOwn(root, "density") {
      switch JSON.Decode.string(Dict.getUnsafe(root, "density")) {
      | None => addIssue(issues, "density", "bad_enum")
      | Some(actual) =>
        if actual != "compact" && actual != "comfortable" {
          addIssue(issues, "density", "bad_enum")
        }
      }
    }
    switch accents {
    | Some(object) =>
      validateEnum(object, "geometry", ["none", "circle", "bar", "quarterArc"], "accents.geometry", issues)
    | None => ()
    }
    if Array.length(issues) > 0 {
      {tokens: None, issues}
    } else {
      let palette = palette->Option.getOrThrow
      let typography = typography->Option.getOrThrow
      let spacing = spacing->Option.getOrThrow
      let border = border->Option.getOrThrow
      let accents = accents->Option.getOrThrow
      {
        tokens: Some({
          schemaVersion: 1.0,
          palette: {
            background: requiredString(palette, "background")->String.toUpperCase,
            surface: requiredString(palette, "surface")->String.toUpperCase,
            ink: requiredString(palette, "ink")->String.toUpperCase,
            inkMuted: requiredString(palette, "inkMuted")->String.toUpperCase,
            accent: requiredString(palette, "accent")->String.toUpperCase,
            accentInk: requiredString(palette, "accentInk")->String.toUpperCase,
            rule: requiredString(palette, "rule")->String.toUpperCase,
            focus: requiredString(palette, "focus")->String.toUpperCase,
          },
          typography: {
            heading: requiredString(typography, "heading"),
            body: requiredString(typography, "body"),
            scaleRatio: requiredNumber(typography, "scaleRatio"),
            baseFontSizePx: requiredNumber(typography, "baseFontSizePx"),
          },
          spacing: {
            scale: requiredString(spacing, "scale"),
            measure: requiredString(spacing, "measure"),
          },
          border: {weightPx: requiredNumber(border, "weightPx")},
          density: requiredString(root, "density"),
          accents: {geometry: requiredString(accents, "geometry")},
        }),
        issues,
      }
    }
  }
}

type colorPairDefinition = {foreground: string, background: string, floor: float}
type computedPair = {result: contrastPairResult, rawRatio: float}

let colorPairDefinitions = [
  {foreground: "ink", background: "background", floor: themeLimits.contrastNormalTextMin},
  {foreground: "ink", background: "surface", floor: themeLimits.contrastNormalTextMin},
  {foreground: "inkMuted", background: "background", floor: themeLimits.contrastNormalTextMin},
  {foreground: "inkMuted", background: "surface", floor: themeLimits.contrastNormalTextMin},
  {foreground: "accent", background: "background", floor: themeLimits.contrastNormalTextMin},
  {foreground: "accent", background: "surface", floor: themeLimits.contrastNormalTextMin},
  {foreground: "accentInk", background: "accent", floor: themeLimits.contrastNormalTextMin},
  {foreground: "focus", background: "background", floor: themeLimits.contrastUiMin},
  {foreground: "focus", background: "surface", floor: themeLimits.contrastUiMin},
]

let rulePairDefinitions = [
  {foreground: "rule", background: "background", floor: themeLimits.contrastUiMin},
  {foreground: "rule", background: "surface", floor: themeLimits.contrastUiMin},
]

let paletteColor = (tokens: themeTokens, name: string) =>
  switch name {
  | "background" => tokens.palette.background
  | "surface" => tokens.palette.surface
  | "ink" => tokens.palette.ink
  | "inkMuted" => tokens.palette.inkMuted
  | "accent" => tokens.palette.accent
  | "accentInk" => tokens.palette.accentInk
  | "rule" => tokens.palette.rule
  | "focus" => tokens.palette.focus
  | _ => ""
  }

let hexChannel = (color: string, start: int) =>
  String.slice(color, ~start, ~end=start + 2)
  ->Int.fromString(~radix=16)
  ->Option.getOrThrow
  ->Int.toFloat
  /. 255.0

let linearChannel = (channel: float) =>
  channel <= 0.03928
    ? channel /. 12.92
    : Math.pow((channel +. 0.055) /. 1.055, ~exp=2.4)

let relativeLuminance = (color: string) => {
  let red = linearChannel(hexChannel(color, 1))
  let green = linearChannel(hexChannel(color, 3))
  let blue = linearChannel(hexChannel(color, 5))
  0.2126 *. red +. 0.7152 *. green +. 0.0722 *. blue
}

let contrastRatio = (foreground: string, background: string) => {
  let first = relativeLuminance(foreground)
  let second = relativeLuminance(background)
  let lighter = first > second ? first : second
  let darker = first > second ? second : first
  (lighter +. 0.05) /. (darker +. 0.05)
}

let roundRatio = ratio => Math.floor(ratio *. 100.0 +. 0.5) /. 100.0

let computePair = (tokens: themeTokens, definition: colorPairDefinition): computedPair => {
  let rawRatio = contrastRatio(
    paletteColor(tokens, definition.foreground),
    paletteColor(tokens, definition.background),
  )
  let result = {
    pair: `${definition.foreground}/${definition.background}`,
    ratio: roundRatio(rawRatio),
    floor: definition.floor,
    pass: rawRatio >= definition.floor,
  }
  {result, rawRatio}
}

let analyzeContrast = (tokens: themeTokens): contrastAnalysis => {
  let computed = colorPairDefinitions->Array.map(definition => computePair(tokens, definition))
  let hardPairs = computed->Array.map(pair => pair.result)
  let hardFailures = computed->Array.filter(pair => !pair.result.pass)->Array.map(pair => pair.result)
  let aaaWarnings = computed->Array.filter(pair => pair.rawRatio < themeLimits.contrastAaaInfo)->Array.map(pair => pair.result)
  let ruleWarnings = rulePairDefinitions
    ->Array.map(definition => computePair(tokens, definition))
    ->Array.filter(pair => !pair.result.pass)
    ->Array.map(pair => pair.result)
  {
    valid: true,
    hardPairs,
    hardFailures,
    warnings: Array.concat(aaaWarnings, ruleWarnings),
  }
}

let analyzeThemeContrast = (input: JSON.t): contrastAnalysis => {
  let parsed = parseTokens(input)
  switch parsed.tokens {
  | Some(tokens) => analyzeContrast(tokens)
  | None => {valid: false, hardPairs: [], hardFailures: [], warnings: []}
  }
}

let validateThemeTokens = (input: JSON.t): saveValidationResult => {
  let parsed = parseTokens(input)
  switch parsed.tokens {
  | Some(tokens) => {
    valid: true,
    errors: [],
    warnings: analyzeContrast(tokens).warnings,
  }
  | None => {valid: false, errors: parsed.issues, warnings: []}
  }
}

let validateThemeTokensForPublish = (input: JSON.t): publishValidationResult => {
  let parsed = parseTokens(input)
  switch parsed.tokens {
  | Some(tokens) =>
    let analysis = analyzeContrast(tokens)
    {
      valid: Array.length(analysis.hardFailures) == 0,
      errors: [],
      warnings: analysis.warnings,
      contrastFailures: analysis.hardFailures,
    }
  | None => {valid: false, errors: parsed.issues, warnings: [], contrastFailures: []}
  }
}

let fontStack = (kind: string, value: string) =>
  switch (kind, value) {
  | ("heading", "geometric") => `"Avenir Next", Futura, "Century Gothic", "URW Geometric", sans-serif`
  | ("heading", "grotesque") => `"Helvetica Neue", Arial, sans-serif`
  | ("body", "sans") => `system-ui, sans-serif`
  | ("body", "serif") => `Georgia, "Iowan Old Style", serif`
  | ("body", "mono") => `ui-monospace, "SF Mono", Menlo, Consolas, monospace`
  | ("heading", "serif") => `Georgia, "Iowan Old Style", serif`
  | ("heading", "mono") => `ui-monospace, "SF Mono", Menlo, Consolas, monospace`
  | _ => `system-ui, sans-serif`
  }

let spacingUnit = (scale: string) =>
  switch scale {
  | "compact" => 4.0
  | "airy" => 8.0
  | _ => 6.0
  }

let measureValue = (measure: string) =>
  switch measure {
  | "narrow" => "64ch"
  | "wide" => "88ch"
  | _ => "72ch"
  }

let cssVariablesForTokens = (tokens: themeTokens): dict<string> => {
  let variables = Dict.make()
  Dict.set(variables, "--b-background", tokens.palette.background)
  Dict.set(variables, "--b-surface", tokens.palette.surface)
  Dict.set(variables, "--b-ink", tokens.palette.ink)
  Dict.set(variables, "--b-ink-muted", tokens.palette.inkMuted)
  Dict.set(variables, "--b-accent", tokens.palette.accent)
  Dict.set(variables, "--b-accent-ink", tokens.palette.accentInk)
  Dict.set(variables, "--b-rule", tokens.palette.rule)
  Dict.set(variables, "--b-focus", tokens.palette.focus)
  Dict.set(variables, "--b-border-w", `${Float.toString(tokens.border.weightPx)}px`)
  let unit = spacingUnit(tokens.spacing.scale)
  Dict.set(variables, "--b-space-unit", `${Float.toString(unit)}px`)
  Dict.set(variables, "--b-measure", measureValue(tokens.spacing.measure))
  [0, 1, 2, 3, 4, 5, 6]->Array.forEach(index => {
    let exponent = Float.fromInt(index - 2)
    let raw =
      (tokens.typography.baseFontSizePx /. 16.0) *.
      Math.pow(tokens.typography.scaleRatio, ~exp=exponent)
    let rounded = Math.floor(raw *. 10000.0 +. 0.5) /. 10000.0
    Dict.set(variables, `--b-step-${Int.toString(index)}`, `${Float.toString(rounded)}rem`)
  })
  let rowMultiplier = tokens.density == "compact" ? 2.0 : 3.0
  Dict.set(variables, "--b-row-pad", `${Float.toString(unit *. rowMultiplier)}px`)
  Dict.set(variables, "--b-font-heading", fontStack("heading", tokens.typography.heading))
  Dict.set(variables, "--b-font-body", fontStack("body", tokens.typography.body))
  variables
}

let presetThemeToCssVariables = (): dict<string> =>
  cssVariablesForTokens(presetTokens())

let themeToCssVariables = (input: JSON.t): dict<string> => {
  let parsed = parseTokens(input)
  switch parsed.tokens {
  | Some(tokens) => cssVariablesForTokens(tokens)
  | None => presetThemeToCssVariables()
  }
}
