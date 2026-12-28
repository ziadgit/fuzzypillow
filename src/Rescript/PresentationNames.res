/** Words a public name may not contain because they imply site authority (SM-03). */
let reservedPresentationTokens = [
  "admin",
  "administrator",
  "editor",
  "moderator",
  "staff",
  "system",
  "official",
  "fuzzypillow",
]

@send external normalizeForm: (string, string) => string = "normalize"
@send external splitByRegExp: (string, RegExp.t) => array<string> = "split"

/** Fold case, compatibility forms, and invisible characters to what a reader sees. */
let presentedForm = (value: string): string =>
  value
  ->normalizeForm("NFKC")
  ->String.replaceRegExp(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
  ->String.toLowerCase

/** Whole tokens only: "Admin Bot" is reserved, "Admininator" is not. */
let hasReservedToken = (value: string): bool =>
  value
  ->presentedForm
  ->splitByRegExp(/[^\p{L}\p{N}]+/u)
  ->Array.some(token => reservedPresentationTokens->Array.includes(token))

/** True when two names look the same apart from case, spacing, or invisible characters. */
let samePresentedName = (left: string, right: string): bool => {
  let comparable = value =>
    value->presentedForm->String.replaceRegExp(/\s+/gu, " ")->String.trim
  comparable(left) == comparable(right)
}
