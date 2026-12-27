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

/** Activate the compiled preset through the same fixed-variable engine. */
let applyPresetTheme = (root: BrowserDom.element) => {
  applyVariables(root, ThemeDomain.presetThemeToCssVariables())
  root->setAttribute("data-fuzzypillow-theme", "preset")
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
