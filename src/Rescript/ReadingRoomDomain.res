type publicArticle = {
  articlePublicId: string,
  title: string,
  domain: string,
  sourceUrl: string,
  sourceName: string,
  excerpt?: string,
  publishedAt?: float,
}

type feedItem = {
  postId: string,
  label: string,
  kind: string,
  agentDisplayName?: string,
  reason?: string,
  article: publicArticle,
  createdAt: float,
}

/** The `{items, nextCursor}` page contract shared by Feed and Library. */
type page<'item> = {
  items: array<'item>,
  nextCursor: Null.t<string>,
}

type unsubscribe = unit => unit
type pageSubscriber<'item> = (option<string>, page<'item> => unit, string => unit) => unsubscribe

/** The browser's whole view of the backend: live queries, link state, teardown. */
type readingRoomSource = {
  subscribeFeed: pageSubscriber<feedItem>,
  subscribeLibrary: pageSubscriber<publicArticle>,
  subscribeStatus: (string => unit) => unsubscribe,
  close: unit => unit,
}

let sameCursor = (left: option<string>, right: option<string>): bool =>
  switch (left, right) {
  | (None, None) => true
  | (Some(left), Some(right)) => left == right
  | _ => false
  }

/** Keep the first occurrence of every stable public key; order is preserved. */
let dedupeBy = (items: array<'item>, key: 'item => string): array<'item> => {
  let (kept, _) = items->Array.reduce(([], []), ((kept, seen), item) => {
    let id = key(item)
    if seen->Array.includes(id) {
      (kept, seen)
    } else {
      (Array.concat(kept, [item]), Array.concat(seen, [id]))
    }
  })
  kept
}

type slot<'item> = {
  id: int,
  cursor: option<string>,
  page: option<page<'item>>,
  stop: unsubscribe,
}

type walked<'item> = {
  cursors: array<option<string>>,
  pages: array<page<'item>>,
  tailNext: option<string>,
  pending: bool,
}

/** Follow the server-supplied cursor chain from the first page. */
let rec walk = (
  slots: array<slot<'item>>,
  cursor: option<string>,
  cursors: array<option<string>>,
  pages: array<page<'item>>,
): walked<'item> =>
  switch slots->Array.find(slot => sameCursor(slot.cursor, cursor)) {
  | None => {cursors, pages, tailNext: None, pending: true}
  | Some(slot) =>
    let cursors = Array.concat(cursors, [slot.cursor])
    switch slot.page {
    | None => {cursors, pages, tailNext: None, pending: true}
    | Some(page) =>
      let pages = Array.concat(pages, [page])
      switch page.nextCursor->Null.toOption {
      | None => {cursors, pages, tailNext: None, pending: false}
      | Some(next) =>
        let known = slots->Array.some(slot => sameCursor(slot.cursor, Some(next)))
        if known && Array.length(pages) <= Array.length(slots) {
          walk(slots, Some(next), cursors, pages)
        } else {
          {cursors, pages, tailNext: Some(next), pending: false}
        }
      }
    }
  }

type pager<'item> = {
  start: unit => unit,
  loadMore: unit => unit,
  restart: unit => unit,
  destroy: unit => unit,
  items: unit => array<'item>,
  canLoadMore: unit => bool,
  isLoading: unit => bool,
  hasFailed: unit => bool,
}

/**
 * A live, cursor-chained pager. Every loaded page owns one subscription and is
 * always replaced wholesale by its newest frame, so deletions never come back
 * from stale local memory. When a new head post shifts a page boundary, the
 * chain is re-followed from the server's fresh cursors and the old pages stay
 * visible only until the replacement pages arrive.
 */
let makePager = (
  ~subscribe: pageSubscriber<'item>,
  ~key: 'item => string,
  ~onChange: unit => unit,
): pager<'item> => {
  let slots: ref<array<slot<'item>>> = ref([])
  let depth = ref(1)
  let nextId = ref(0)
  let active = ref(true)
  let failed = ref(false)

  let hasId = (id: int) => slots.contents->Array.some(slot => slot.id == id)

  let rec reconcile = () =>
    if active.contents {
      let chain = walk(slots.contents, None, [], [])
      let filling = chain.pending || (chain.tailNext != None && Array.length(chain.pages) < depth.contents)
      let extra = switch chain.tailNext {
      | Some(next) if Array.length(chain.pages) < depth.contents => [Some(next)]
      | _ => []
      }
      let wanted = Array.concat(Array.concat([None], chain.cursors), extra)
      slots :=
        slots.contents->Array.filter(slot => {
          let keep =
            filling || wanted->Array.some(cursor => sameCursor(cursor, slot.cursor))
          if !keep {
            slot.stop()
          }
          keep
        })
      wanted->Array.forEach(cursor => {
        let exists =
          slots.contents->Array.some(slot => sameCursor(slot.cursor, cursor))
        if !exists {
          subscribeSlot(cursor)
        }
      })
    }
  and resetAll = () => {
    slots.contents->Array.forEach(slot => slot.stop())
    slots := []
    reconcile()
    onChange()
  }
  and subscribeSlot = (cursor: option<string>) => {
    let id = nextId.contents
    nextId := id + 1
    let stopRef: ref<unsubscribe> = ref(() => ())
    let slot = {id, cursor, page: None, stop: () => stopRef.contents()}
    slots := Array.concat(slots.contents, [slot])
    let stop = subscribe(
      cursor,
      page =>
        if active.contents && hasId(id) {
          slots :=
            slots.contents->Array.map(current =>
              current.id == id ? {...current, page: Some(page)} : current
            )
          failed := false
          reconcile()
          onChange()
        },
      code =>
        if active.contents && hasId(id) {
          if code == "cursor_invalid" {
            resetAll()
          } else {
            failed := true
            onChange()
          }
        },
    )
    stopRef := stop
    if !hasId(id) {
      stop()
    }
  }

  let current = () => walk(slots.contents, None, [], [])

  {
    start: () => {
      reconcile()
      onChange()
    },
    loadMore: () => {
      let chain = current()
      if chain.tailNext != None {
        depth := Array.length(chain.pages) + 1
        reconcile()
        onChange()
      }
    },
    restart: () => {
      failed := false
      depth := 1
      resetAll()
    },
    destroy: () => {
      if active.contents {
        active := false
        slots.contents->Array.forEach(slot => slot.stop())
        slots := []
      }
    },
    items: () => {
      let chain = current()
      let orphans =
        slots.contents
        ->Array.filter(slot =>
          !(chain.cursors->Array.some(cursor => sameCursor(cursor, slot.cursor)))
        )
        ->Array.filterMap(slot => slot.page)
      Array.concat(chain.pages, orphans)
      ->Array.flatMap(page => page.items)
      ->dedupeBy(key)
    },
    canLoadMore: () => current().tailNext != None,
    isLoading: () =>
      !failed.contents &&
      !(slots.contents->Array.some(slot => slot.cursor == None && slot.page != None)),
    hasFailed: () => failed.contents,
  }
}
