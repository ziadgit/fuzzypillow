type unsubscribe = ReadingRoomDomain.unsubscribe

/**
 * Keep one private query live only while signed in. Sign-out or lost access
 * replaces its last frame with `empty` before reporting the reason.
 */
let make = (
  ~subscribeAuth: (WorkOsSession.authStatus => unit) => unsubscribe,
  ~openQuery: ('frame => unit, 'error => unit) => unsubscribe,
  ~empty: 'frame,
  ~failureOfError: 'error => 'failure,
  ~signedOut: 'failure,
  ~losesAccess: 'failure => bool,
  onFrame: 'frame => unit,
  onError: 'failure => unit,
): unsubscribe => {
  let closed = ref(false)
  let stopLive: ref<option<unsubscribe>> = ref(None)
  // Frames from a stopped subscription carry an older generation.
  let generation = ref(0)

  let clear = failure => {
    onFrame(empty)
    onError(failure)
  }
  let stop = () => {
    generation := generation.contents + 1
    switch stopLive.contents {
    | Some(stopQuery) => stopQuery()
    | None => ()
    }
    stopLive := None
  }
  let start = () => {
    let opened = generation.contents
    let isCurrent = () => !closed.contents && generation.contents == opened
    stopLive :=
      Some(
        openQuery(
          frame =>
            if isCurrent() {
              onFrame(frame)
            },
          error =>
            if isCurrent() {
              let failure = failureOfError(error)
              if losesAccess(failure) {
                clear(failure)
              } else {
                onError(failure)
              }
            },
        ),
      )
  }
  let stopAuth = subscribeAuth(status =>
    if !closed.contents {
      switch (status, stopLive.contents) {
      | (WorkOsSession.SignedIn, Some(_)) => ()
      | (WorkOsSession.SignedIn, None) => start()
      | _ =>
        stop()
        clear(signedOut)
      }
    }
  )
  () => {
    closed := true
    stopAuth()
    stop()
  }
}
