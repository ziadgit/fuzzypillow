type authStatus = SignedOut | SignedIn | Working | Error

type signInPayload = {
  authorizationUrl: string,
  codeVerifier: string,
  state: string,
}

type sessionTokens = {
  accessToken: string,
  refreshToken: string,
  publicDisplayHandle: string,
}

type sessionActions = {
  createSignIn: string => promise<signInPayload>,
  exchange: (string, string) => promise<sessionTokens>,
  refresh: string => promise<sessionTokens>,
}

type browserStorage = {
  getItem: string => Null.t<string>,
  setItem: (string, string) => unit,
  removeItem: string => unit,
}

type browserLocation = {
  origin: string,
  href: string,
  search: string,
  assign: string => unit,
}

type browserHistory = {
  replaceState: (unit, string, string) => unit,
}

type environment = {
  storage: browserStorage,
  location: browserLocation,
  history: browserHistory,
}

type session = {
  initialize: unit => promise<unit>,
  signIn: unit => promise<unit>,
  signOut: unit => unit,
  status: unit => authStatus,
  subscribe: (authStatus => unit) => unit => unit,
  accessToken: bool => promise<option<string>>,
}

type authListener = {
  id: int,
  notify: authStatus => unit,
}

@val external browserStorageValue: browserStorage = "window.sessionStorage"
@val external browserLocationValue: browserLocation = "window.location"
@val external browserHistoryValue: browserHistory = "window.history"
@val external decodeQueryComponent: string => string = "decodeURIComponent"

let pendingVerifierKey = "fuzzypillow.workos.pending-verifier"
let pendingStateKey = "fuzzypillow.workos.pending-state"

let browserEnvironment = (): environment => {
  {
    storage: browserStorageValue,
    location: browserLocationValue,
    history: browserHistoryValue,
  }
}

let isValidSignInPayload = (payload: signInPayload): bool => {
  String.length(payload.codeVerifier) >= 43 &&
  String.length(payload.codeVerifier) <= 128 &&
  String.length(payload.state) >= 16 &&
  String.length(payload.state) <= 256
}

let queryParameter = (search: string, name: string): option<string> => {
  let query = String.includes(search, "?") ? String.slice(search, ~start=1) : search
  let prefix = name + "="
  String.split(query, "&")
  ->Array.find(pair => String.slice(pair, ~start=0, ~end=String.length(prefix)) == prefix)
  ->Option.map(pair =>
    decodeQueryComponent(String.slice(pair, ~start=String.length(prefix)))
  )
}

/**
 * Browser session for the server-authorized WorkOS AuthKit flow. The browser
 * stores only the PKCE verifier and OAuth state between the redirect and
 * callback; access/refresh credentials stay in memory, and authorization
 * always comes from the server action.
 */
let makeSession = (
  actions: sessionActions,
  ~environment: option<environment>=None,
): session => {
  let currentStatus: ref<authStatus> = ref(SignedOut)
  let accessToken: ref<option<string>> = ref(None)
  let refreshToken: ref<option<string>> = ref(None)
  let nextListenerId = ref(0)
  let listeners: ref<array<authListener>> = ref([])

  let currentEnvironment = () =>
    switch environment {
    | Some(value) => value
    | None => browserEnvironment()
    }

  let publish = (nextStatus: authStatus) => {
    currentStatus := nextStatus
    listeners.contents->Array.forEach(listener => listener.notify(nextStatus))
  }

  let readStorage = (key: string) =>
    try {
      currentEnvironment().storage.getItem(key)->Null.toOption
    } catch {
    | _ => None
    }

  let writeStorage = (key: string, value: string) =>
    try {
      currentEnvironment().storage.setItem(key, value)
      true
    } catch {
    | _ => false
    }

  let removeStorage = (key: string) =>
    try {
      currentEnvironment().storage.removeItem(key)
    } catch {
    | _ => ()
    }

  let clearPending = () => {
    removeStorage(pendingVerifierKey)
    removeStorage(pendingStateKey)
  }

  let getAccessToken = async (forceRefresh: bool): option<string> => {
    switch (forceRefresh, refreshToken.contents) {
    | (false, _) =>
      switch accessToken.contents {
      | Some(token) => Some(token)
      | None => None
      }
    | (true, Some(token)) =>
      try {
        let refreshed = await actions.refresh(token)
        accessToken := Some(refreshed.accessToken)
        refreshToken := Some(refreshed.refreshToken)
        Some(refreshed.accessToken)
      } catch {
      | _ =>
        accessToken := None
        refreshToken := None
        publish(SignedOut)
        None
      }
    | (true, None) => None
    }
  }

  let completeCallback = async () => {
    try {
      let env = currentEnvironment()
      let code = queryParameter(env.location.search, "code")
      let returnedState = queryParameter(env.location.search, "state")
      if code != None && returnedState != None {
        env.history.replaceState((), "", "/")
      }
      switch (code, returnedState) {
      | (Some(code), Some(returnedState)) =>
        switch (readStorage(pendingVerifierKey), readStorage(pendingStateKey)) {
        | (Some(verifier), Some(expectedState)) if expectedState == returnedState =>
          let exchanged = await actions.exchange(code, verifier)
          accessToken := Some(exchanged.accessToken)
          refreshToken := Some(exchanged.refreshToken)
          clearPending()
          publish(SignedIn)
        | _ =>
          clearPending()
          publish(Error)
        }
      | _ =>
        switch await getAccessToken(false) {
        | Some(_) => publish(SignedIn)
        | None => publish(SignedOut)
        }
      }
    } catch {
    | _ => publish(Error)
    }
  }

  let signIn = async () => {
    publish(Working)
    try {
      let env = currentEnvironment()
      let payload = await actions.createSignIn(env.location.origin + "/callback")
      if !isValidSignInPayload(payload) {
        publish(Error)
      } else {
        try {
          if String.slice(payload.authorizationUrl, ~start=0, ~end=8) != "https://" {
            publish(Error)
          } else {
            let verifierSaved = writeStorage(
              pendingVerifierKey,
              payload.codeVerifier,
            )
            let stateSaved = writeStorage(pendingStateKey, payload.state)
            if !verifierSaved || !stateSaved {
              clearPending()
              publish(Error)
            } else {
              env.location.assign(payload.authorizationUrl)
            }
          }
        } catch {
        | _ => publish(Error)
        }
      }
    } catch {
    | _ => publish(Error)
    }
  }

  let signOut = () => {
    let shouldPublish = currentStatus.contents != SignedOut
    accessToken := None
    refreshToken := None
    clearPending()
    if shouldPublish {
      publish(SignedOut)
    }
  }

  let subscribe = (notify: authStatus => unit) => {
    let id = nextListenerId.contents
    nextListenerId := id + 1
    listeners := Array.concat(listeners.contents, [{id, notify}])
    notify(currentStatus.contents)
    () =>
      listeners :=
        listeners.contents->Array.filter(listener => listener.id != id)
  }

  {
    initialize: completeCallback,
    signIn,
    signOut,
    status: () => currentStatus.contents,
    subscribe,
    accessToken: getAccessToken,
  }
}
