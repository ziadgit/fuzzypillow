@val external document: BrowserDom.document = "document"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@get external body: BrowserDom.document => Nullable.t<BrowserDom.element> = "body"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"

let isFocused = (element: BrowserDom.element): bool =>
  document->activeElement->Nullable.toOption === Some(element)

/** Removing a focused element leaves focus on the page body. */
let nothingFocused = (): bool =>
  switch document->activeElement->Nullable.toOption {
  | None => true
  | active => active === document->body->Nullable.toOption
  }

/**
 * Turn a button off or on. `disabled` would drop keyboard focus, so a button
 * that has focus, or is about to get it back, is only marked `aria-disabled`.
 * Its click handler must therefore check for itself whether it may act.
 */
let setDisabled = (~holdsFocus=false, button: BrowserDom.element, disabled: bool) => {
  let keepsFocus = holdsFocus || isFocused(button)
  if disabled && !keepsFocus {
    button->setAttribute("disabled", "")
  } else {
    button->removeAttribute("disabled")
  }
  if disabled && keepsFocus {
    button->setAttribute("aria-disabled", "true")
  } else {
    button->removeAttribute("aria-disabled")
  }
}
