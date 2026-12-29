@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@send external getElementById: (
  BrowserDom.document,
  string,
) => Nullable.t<BrowserDom.element> = "getElementById"
@get external activeElement: BrowserDom.document => Nullable.t<BrowserDom.element> = "activeElement"
@get external elementId: BrowserDom.element => Nullable.t<string> = "id"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@set external setValue: (BrowserDom.element, string) => unit = "value"
@get external elementValue: BrowserDom.element => string = "value"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"
@send external removeAttribute: (BrowserDom.element, string) => unit = "removeAttribute"
@send external addEventListener: (
  BrowserDom.element,
  string,
  (BrowserDom.event => unit),
) => unit = "addEventListener"
@send external preventDefault: BrowserDom.event => unit = "preventDefault"

let makeChild = ReportReviewUi.makeChild
let setHidden = ReportReviewUi.setHidden
let focus = ReportReviewUi.focus
let hasFocus = ReportReviewUi.hasFocus

type suggestionHandle = {destroy: unit => unit}

/** Match the server's `sourceSuggestionLimits`. */
let maxUrlChars = 2048
let maxNoteChars = 500

/** The server rejects the same input; this only explains why beforehand. */
let urlProblem = (url: string): option<string> =>
  switch CatalogDomain.canonicalizeUrl(url, maxUrlChars) {
  | {ok: true} => None
  | {errorCode: "url_too_long"} =>
    Some(`The address can contain at most ${Int.toString(maxUrlChars)} characters.`)
  | {errorCode: "credentials_in_url"} =>
    Some("Remove the user name or password from the address.")
  | _ => Some("Enter a full web address that starts with http:// or https://.")
  }

let noteProblem = (note: string): option<string> =>
  if String.length(note) > maxNoteChars {
    Some(`The note can contain at most ${Int.toString(maxNoteChars)} characters.`)
  } else if /[\p{Cc}\p{Cf}]/u->RegExp.test(note) {
    Some("Use plain text on one line, without line breaks or hidden characters.")
  } else {
    None
  }

let statusText = (status: string): string =>
  switch status {
  | "pending" => "Waiting for review"
  | "approved" => "Approved"
  | "rejected" => "Not accepted"
  | "withdrawn" => "Withdrawn"
  | _ => "Unknown"
  }

let submitFailure = (failure: SuggestionSource.failure): string =>
  switch failure {
  | SignedOut => "Sign in again to suggest a source."
  | Denied => "This account cannot suggest sources right now."
  | UrlInvalid => "That address was not accepted. Check it and try again."
  | NoteInvalid => "That note was not accepted. Check it and try again."
  | LimitReached => "You have sent as many suggestions as allowed for now. Please try again later."
  | Unavailable => "Suggestions are temporarily unavailable. Please try again later."
  | NetworkError =>
    "We could not confirm that your suggestion was sent. It is safe to try again."
  | AlreadyReviewed | ArticleUnavailable | CursorInvalid | Unknown =>
    "The suggestion could not be sent. Please try again."
  }

let withdrawFailure = (failure: SuggestionSource.failure): string =>
  switch failure {
  | SignedOut => "Sign in again to withdraw a suggestion."
  | Denied => "This account cannot withdraw that suggestion."
  | AlreadyReviewed => "That suggestion has already been reviewed, so it cannot be withdrawn."
  | NetworkError =>
    "We could not confirm that the suggestion was withdrawn. It is safe to try again."
  | _ => "The suggestion could not be withdrawn. Please try again."
  }

/**
 * Mount the signed-in reader's suggestion form and private history. Suggested
 * addresses and notes are shown as plain text and never opened.
 */
let mountSuggestions = (
  root: BrowserDom.element,
  source: SuggestionSource.suggestionSource,
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => ReadingRoomDomain.unsubscribe,
  ~fallbackFocus: BrowserDom.element,
): suggestionHandle => {
  let section = document->createElement("section")
  section->setAttribute("class", "source-suggestions")
  section->setAttribute("aria-labelledby", "suggestions-heading")
  setHidden(section, true)
  let heading = makeChild("h2", "Suggest a source")
  heading->setAttribute("id", "suggestions-heading")
  let help = makeChild(
    "p",
    "Suggest a small-web page for the Library. Only you and administrators see your suggestions. Nothing is added automatically, even after approval.",
  )
  let makeStatus = (role: string) => {
    let status = makeChild("p", "")
    status->setAttribute("data-role", role)
    status->setAttribute("role", "status")
    status->setAttribute("aria-live", "polite")
    status
  }
  let outcome = makeStatus("suggestion-outcome")
  outcome->setAttribute("class", "suggestion-outcome")

  let form = document->createElement("form")
  form->setAttribute("aria-labelledby", "suggestions-heading")
  // The browser's own messages would replace the ones below.
  form->setAttribute("novalidate", "")
  let addField = (label: string, ~id: string, ~inputType: string, ~maxLength: int) => {
    let labelElement = makeChild("label", label)
    labelElement->setAttribute("for", id)
    let input = document->createElement("input")
    input->setAttribute("type", inputType)
    input->setAttribute("id", id)
    input->setAttribute("maxlength", Int.toString(maxLength))
    input->setAttribute("autocomplete", "off")
    input->setAttribute("aria-describedby", `${id}-error`)
    let error = makeChild("p", "")
    error->setAttribute("id", `${id}-error`)
    error->setAttribute("role", "alert")
    [labelElement, input, error]->Array.forEach(child => form->appendChild(child))
    let showProblem = (problem: option<string>) => {
      error->setText(problem->Option.getOr(""))
      switch problem {
      | Some(_) => input->setAttribute("aria-invalid", "true")
      | None => input->removeAttribute("aria-invalid")
      }
    }
    (input, showProblem)
  }
  let (url, showUrlProblem) = addField(
    "Web address",
    ~id="suggestion-url",
    ~inputType="url",
    ~maxLength=maxUrlChars,
  )
  url->setAttribute("aria-required", "true")
  let (note, showNoteProblem) = addField(
    "Note for administrators (optional)",
    ~id="suggestion-note",
    ~inputType="text",
    ~maxLength=maxNoteChars,
  )
  let submit = makeChild("button", "Send suggestion")
  submit->setAttribute("type", "submit")
  submit->setAttribute("id", "suggestion-submit")
  submit->setAttribute("data-role", "suggestion-submit")
  form->appendChild(submit)

  let listHeading = makeChild("h3", "Your suggestions")
  listHeading->setAttribute("id", "suggestions-list-heading")
  listHeading->setAttribute("tabindex", "-1")
  let listStatus = makeStatus("suggestion-list-status")
  let list = document->createElement("ol")
  list->setAttribute("aria-label", "Your suggestions, newest first")
  let makeListButton = (label, role) => {
    let button = makeChild("button", label)
    button->setAttribute("type", "button")
    button->setAttribute("data-role", role)
    setHidden(button, true)
    button
  }
  let more = makeListButton("Load more suggestions", "suggestion-load-more")
  let retry = makeListButton("Retry loading your suggestions", "suggestion-retry")
  [heading, help, outcome, form, listHeading, listStatus, list, more, retry]->Array.forEach(child =>
    section->appendChild(child)
  )
  root->appendChild(section)

  let signedIn = ref(false)
  let working = ref(false)
  // A result from before a sign-out belongs to nobody here.
  let generation = ref(0)
  let pager: ref<option<ReadingRoomDomain.pager<SuggestionSource.suggestion>>> = ref(None)
  let withdrawButtons: ref<array<BrowserDom.element>> = ref([])
  let listText = ref("")

  let markWorking = (button: BrowserDom.element) =>
    // `disabled` would drop keyboard focus while a request is running.
    working.contents
      ? button->setAttribute("aria-disabled", "true")
      : button->removeAttribute("aria-disabled")
  let setWorking = (value: bool) => {
    working := value
    markWorking(submit)
    withdrawButtons.contents->Array.forEach(markWorking)
  }

  let run = async (
    request: unit => promise<result<SuggestionSource.changeResult, SuggestionSource.failure>>,
    ~progress: string,
    ~onDone: result<SuggestionSource.changeResult, SuggestionSource.failure> => string,
  ) => {
    let started = generation.contents
    setWorking(true)
    outcome->setText(progress)
    let result = await request()
    if started == generation.contents {
      setWorking(false)
      outcome->setText(onDone(result))
    }
  }

  let withdraw = (suggestionId: string) =>
    run(
      () => source.withdraw(suggestionId),
      ~progress="Withdrawing the suggestion…",
      ~onDone=result =>
        switch result {
        | Ok({state: "already_withdrawn"}) => "That suggestion had already been withdrawn."
        | Ok(_) => "The suggestion was withdrawn."
        | Error(failure) => withdrawFailure(failure)
        },
    )

  let makeRow = (item: SuggestionSource.suggestion): BrowserDom.element => {
    let row = document->createElement("li")
    row->setAttribute("id", `suggestion-row-${item.suggestionId}`)
    row->setAttribute("data-role", "suggestion-row")
    row->setAttribute("tabindex", "-1")
    let address = makeChild("p", item.submittedUrl)
    let addressId = `suggestion-address-${item.suggestionId}`
    address->setAttribute("id", addressId)
    row->appendChild(address)
    item.note->Option.forEach(note => row->appendChild(makeChild("p", `Your note: ${note}`)))
    let reviewed =
      item.reviewedAt->Option.mapOr("", at => ` · Reviewed ${ReportReviewUi.dateText(at)}`)
    row->appendChild(
      makeChild(
        "p",
        `${statusText(item.status)} · Sent ${ReportReviewUi.dateText(item.submittedAt)}${reviewed}`,
      ),
    )
    if item.status == "pending" {
      let button = makeChild("button", "Withdraw suggestion")
      button->setAttribute("type", "button")
      button->setAttribute("id", `suggestion-withdraw-${item.suggestionId}`)
      button->setAttribute("data-role", "suggestion-withdraw")
      button->setAttribute("aria-describedby", addressId)
      button->addEventListener("click", _ =>
        if !working.contents {
          let _ = withdraw(item.suggestionId)
        }
      )
      markWorking(button)
      withdrawButtons := Array.concat(withdrawButtons.contents, [button])
      row->appendChild(button)
    }
    row
  }

  let render = () => {
    let focusedId =
      document
      ->activeElement
      ->Nullable.toOption
      ->Option.flatMap(element => element->elementId->Nullable.toOption)
      ->Option.getOr("")
    let items = pager.contents->Option.mapOr([], pager => pager.items())
    list->setText("")
    withdrawButtons := []
    items->Array.forEach(item => list->appendChild(makeRow(item)))

    let failure = pager.contents->Option.flatMap(pager => pager.failureCode())
    let pending = pager.contents->Option.mapOr(false, pager => pager.isPending())
    let canLoadMore = pager.contents->Option.mapOr(false, pager => pager.canLoadMore())
    let count = Array.length(items)
    let text = switch failure {
    | Some("denied") => "This account cannot see its suggestions right now."
    | Some(_) => "Your suggestions could not be loaded."
    | None if count > 0 =>
      `${Int.toString(count)} ${count == 1 ? "suggestion" : "suggestions"} shown.${canLoadMore
          ? " More are available."
          : ""}`
    | None if pending => "Loading your suggestions…"
    | None => "You have not suggested anything yet."
    }
    // Rewriting the same text would announce it again.
    if listText.contents != text {
      listText := text
      listStatus->setText(text)
    }
    setHidden(more, !canLoadMore)
    setHidden(retry, failure == None)

    // Rows are rebuilt, and a withdrawn row has no button to return to.
    let restore = (prefix: string) =>
      if focusedId->String.startsWith(prefix) {
        let suggestionId = focusedId->String.slice(~start=String.length(prefix))
        let find = id => document->getElementById(id)->Nullable.toOption
        let target =
          find(focusedId)->Option.orElse(find(`suggestion-row-${suggestionId}`))
        focus(target->Option.getOr(listHeading))
      }
    restore("suggestion-withdraw-")
    restore("suggestion-row-")
  }

  form->addEventListener("submit", event => {
    event->preventDefault
    if signedIn.contents && !working.contents {
      let (rawUrl, rawNote) = (url->elementValue, note->elementValue)
      let (submittedUrl, text) = (String.trim(rawUrl), String.trim(rawNote))
      let badUrl = urlProblem(submittedUrl)
      let badNote = noteProblem(text)
      showUrlProblem(badUrl)
      showNoteProblem(badNote)
      if badUrl != None {
        focus(url)
      } else if badNote != None {
        focus(note)
      } else {
        let _ = run(
          () => source.submit({submittedUrl, note: ?(text == "" ? None : Some(text))}),
          ~progress="Sending your suggestion…",
          ~onDone=result =>
            switch result {
            | Ok({state}) =>
              // Keep anything typed while the request was running.
              if url->elementValue == rawUrl && note->elementValue == rawNote {
                url->setValue("")
                note->setValue("")
              }
              state == "existing"
                ? "You already have this suggestion waiting for review. It was kept as it is."
                : "Thank you. Your suggestion is waiting for an administrator to review it."
            | Error(failure) => submitFailure(failure)
            },
        )
      }
    }
  })
  more->addEventListener("click", _ => {
    focus(listHeading)
    pager.contents->Option.forEach(pager => pager.loadMore())
  })
  retry->addEventListener("click", _ => {
    focus(listHeading)
    pager.contents->Option.forEach(pager => pager.restart())
  })

  let stopList = () => {
    pager.contents->Option.forEach(pager => pager.destroy())
    pager := None
  }

  let stopAuth = subscribeAuth(status =>
    switch (status, signedIn.contents) {
    | (WorkOsSession.SignedIn, false) =>
      signedIn := true
      setHidden(section, false)
      let mine = ReadingRoomDomain.makePager(
        ~subscribe=(cursor, onPage, onError) =>
          source.subscribeMine(cursor, onPage, failure =>
            onError(SuggestionSource.failureCode(failure))
          ),
        ~key=(item: SuggestionSource.suggestion) => item.suggestionId,
        ~onChange=() => render(),
      )
      pager := Some(mine)
      mine.start()
    | (WorkOsSession.SignedIn, true) | (_, false) => ()
    | (_, true) =>
      let hadFocus = hasFocus(section)
      signedIn := false
      generation := generation.contents + 1
      setWorking(false)
      outcome->setText("")
      url->setValue("")
      note->setValue("")
      showUrlProblem(None)
      showNoteProblem(None)
      stopList()
      render()
      setHidden(section, true)
      if hadFocus {
        focus(fallbackFocus)
      }
    }
  )

  {
    destroy: () => {
      generation := generation.contents + 1
      stopAuth()
      stopList()
    },
  }
}
