@get external elementStyle: BrowserDom.element => BrowserDom.styleDeclaration = "style"
@send external setCssProperty: (BrowserDom.styleDeclaration, string, string) => unit = "setProperty"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"

type themeController = ref<option<float>>

type themeDecision =
  | IgnoreFrame
  | ApplyPreset
  | ApplyPublished({versionNumber: float, tokens: JSON.t})

let makeThemeController = (): themeController => ref(None)

let hasExactKeys = (object: dict<JSON.t>, expected: array<string>): bool => {
  let actual = object->Dict.keysToArray
  actual->Array.every(key => expected->Array.includes(key)) &&
  expected->Array.every(key => actual->Array.includes(key))
}

let decodeString = (object: dict<JSON.t>, key: string): option<string> =>
  switch Dict.get(object, key) {
  | Some(value) => JSON.Decode.string(value)
  | None => None
  }

let decodeFloat = (object: dict<JSON.t>, key: string): option<float> =>
  switch Dict.get(object, key) {
  | Some(value) => JSON.Decode.float(value)
  | None => None
  }

let isVersionNumber = (version: option<float>): bool =>
  switch version {
  | Some(value) => value >= 1.0 && Math.floor(value) == value
  | None => false
  }

let isPublishedTimestamp = (publishedAt: option<float>): bool =>
  switch publishedAt {
  | Some(value) => value >= 0.0
  | None => false
  }

let validTokens = (tokens: option<JSON.t>): option<JSON.t> =>
  switch tokens {
  | Some(value) => ThemeDomain.validateThemeTokens(value).valid ? Some(value) : None
  | None => None
  }

/** Decide whether a public frame may replace the currently applied theme. */
let decideThemeFrame = (
  frame: JSON.t,
  currentVersionNumber: option<float>,
): themeDecision =>
  switch JSON.Decode.object(frame) {
  | None => ApplyPreset
  | Some(object) =>
    switch decodeString(object, "state") {
    | Some("preset") =>
      switch currentVersionNumber {
      | Some(_) => IgnoreFrame
      | None => ApplyPreset
      }
    | Some("published") =>
      let version = decodeFloat(object, "versionNumber")
      let stale =
        switch (version, currentVersionNumber) {
        | (Some(next), Some(current)) => next <= current
        | _ => false
        }
      if stale {
        IgnoreFrame
      } else {
        let tokens = validTokens(Dict.get(object, "tokens"))
        let complete =
          hasExactKeys(object, ["state", "versionNumber", "tokens", "publishedAt"]) &&
          isVersionNumber(version) &&
          isPublishedTimestamp(decodeFloat(object, "publishedAt")) &&
          tokens != None
        switch (complete, version, tokens) {
        | (true, Some(versionNumber), Some(tokens)) =>
          ApplyPublished({versionNumber, tokens})
        | _ => ApplyPreset
        }
      }
    | _ => ApplyPreset
    }
  }

let applyVariables = (
  root: BrowserDom.element,
  variables: dict<string>,
) => {
  variables
  ->Dict.toArray
  ->Array.forEach(((name, value)) => root->elementStyle->setCssProperty(name, value))
}

/** Apply typed working-copy tokens to one isolated preview root. */
let applyTokenVariables = (
  root: BrowserDom.element,
  tokens: ThemeDomain.themeTokens,
) => {
  let validation = ThemeDomain.validateThemeTokens(
    ThemeDomain.themeTokensToJson(tokens),
  )
  if validation.valid {
    applyVariables(root, ThemeDomain.cssVariablesForTokens(tokens))
  } else {
    applyVariables(root, ThemeDomain.presetThemeToCssVariables())
  }
}

/** Activate the compiled preset through the same fixed-variable engine. */
let applyPresetTheme = (root: BrowserDom.element) => {
  applyVariables(root, ThemeDomain.presetThemeToCssVariables())
  root->setAttribute("data-fuzzypillow-theme", "preset")
}

/** Read the last accepted published version from a theme controller. */
let currentThemeVersion = (controller: themeController): option<float> => controller.contents

/**
 * Inspect a published frame without applying it. The version is returned even
 * when the rest of the frame is malformed so callers can keep a stale-frame
 * floor. The tokens are present only for a complete valid published frame.
 */
let inspectPublishedThemeFrame = (
  frame: JSON.t,
): option<(float, option<ThemeDomain.themeTokens>)> =>
  switch JSON.Decode.object(frame) {
  | None => None
  | Some(object) =>
    switch decodeString(object, "state") {
    | Some("published") =>
      let version = decodeFloat(object, "versionNumber")
      let publishedAt = decodeFloat(object, "publishedAt")
      if isVersionNumber(version) && isPublishedTimestamp(publishedAt) {
        let frameShapeValid = hasExactKeys(object, [
          "state",
          "versionNumber",
          "tokens",
          "publishedAt",
        ])
        let tokens =
          frameShapeValid
            ? switch Dict.get(object, "tokens") {
            | Some(rawTokens) => ThemeDomain.parseTokens(rawTokens).tokens
            | None => None
            }
            : None
        switch version {
        | Some(versionNumber) => Some((versionNumber, tokens))
        | None => None
        }
      } else {
        None
      }
    | _ => None
    }
  }

/**
 * Accept one public frame with the same version guard used by the browser
 * root. Returns whether the frame advanced the controller and the accepted
 * published/preset tokens.
 */
let acceptThemeFrame = (
  controller: themeController,
  frame: JSON.t,
): (bool, option<ThemeDomain.themeTokens>) =>
  switch decideThemeFrame(frame, controller.contents) {
  | IgnoreFrame => (false, None)
  | ApplyPreset =>
    controller := None
    (true, Some(ThemeDomain.presetTokens()))
  | ApplyPublished({versionNumber, tokens}) =>
    controller := Some(versionNumber)
    switch ThemeDomain.parseTokens(tokens).tokens {
    | Some(parsed) => (true, Some(parsed))
    | None => (true, Some(ThemeDomain.presetTokens()))
    }
  }

/**
 * Apply one public theme frame. Invalid frames fall back atomically to the
 * compiled preset; stale published frames leave the current variables intact.
 */
let applyPublishedThemeFrame = (
  root: BrowserDom.element,
  controller: themeController,
  frame: JSON.t,
): bool =>
  switch decideThemeFrame(frame, controller.contents) {
  | IgnoreFrame => false
  | ApplyPreset =>
    applyVariables(root, ThemeDomain.presetThemeToCssVariables())
    root->setAttribute("data-fuzzypillow-theme", "preset")
    controller := None
    true
  | ApplyPublished({versionNumber, tokens}) =>
    applyVariables(root, ThemeDomain.themeToCssVariables(tokens))
    root->setAttribute("data-fuzzypillow-theme", "published")
    controller := Some(versionNumber)
    true
  }
