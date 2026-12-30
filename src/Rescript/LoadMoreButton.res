@val external document: BrowserDom.document = "document"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@send external getElementById: (
  BrowserDom.document,
  string,
) => Nullable.t<BrowserDom.element> = "getElementById"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external focusElement: BrowserDom.element => unit = "focus"

type loadMoreButton = {
  /** Remember which items were shown when the reader asked for more. */
  requested: array<string> => unit,
  /** Call after the items are drawn, so that a new one can take focus. */
  show: (~ids: array<string>, ~available: bool, ~pending: bool) => unit,
  /** Hide the button for a new list, without moving focus. */
  reset: unit => unit,
}

/** Keeps a load-more button, and any focus on it, in place while a page loads. */
let make = (
  button: BrowserDom.element,
  ~heading: BrowserDom.element,
  ~itemElementId: string => string,
): loadMoreButton => {
  let visible = ref(false)
  let idsBefore: ref<option<array<string>>> = ref(None)

  let hide = () => {
    visible := false
    idsBefore := None
    button->setAttribute("hidden", "")
  }

  // Newer items can arrive above the known ones, so a new page starts after the last known item.
  let firstNewItem = (ids: array<string>) =>
    idsBefore.contents
    ->Option.flatMap(before => ids[ids->Array.findLastIndex(id => before->Array.includes(id)) + 1])
    ->Option.flatMap(id => document->getElementById(itemElementId(id))->Nullable.toOption)

  hide()
  {
    requested: ids => idsBefore := Some(ids),
    show: (~ids, ~available, ~pending) => {
      // A `disabled` button would drop keyboard focus while a page loads.
      button->setAttribute("aria-disabled", available ? "false" : "true")
      if available {
        visible := true
        idsBefore := None
        button->removeAttribute("hidden")
      } else if !(pending && visible.contents) {
        if document->activeElement->Nullable.toOption === Some(button) {
          firstNewItem(ids)->Option.getOr(heading)->focusElement
        }
        hide()
      }
    },
    reset: hide,
  }
}
