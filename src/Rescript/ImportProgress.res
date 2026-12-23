type element
type document

@val external document: document = "document"
@send external createElement: (document, string) => element = "createElement"
@set external setText: (element, string) => unit = "textContent"
@send external appendChild: (element, element) => unit = "appendChild"
@send external setAttribute: (element, string, string) => unit = "setAttribute"
@send external removeAttribute: (element, string) => unit = "removeAttribute"

type counts = {
  totalRecords: int,
  processedRecords: int,
  insertedRecords: int,
  updatedRecords: int,
  rejectedRecords: int,
}

type progress = {
  state: string,
  counts: counts,
  cursor: option<string>,
  sourceManifestDigest: string,
  errorCode: option<string>,
  errorSummary: option<string>,
  createdAt: float,
  updatedAt: float,
  completedAt: option<float>,
}

type mountedProgress = {
  section: element,
  status: element,
  summary: element,
  error: element,
  digest: element,
}

let formatImportProgress = (next: progress): string => {
  let cursor = switch next.cursor {
  | Some(value) => value
  | None => "none"
  }
  `${Int.toString(next.counts.processedRecords)}/${Int.toString(
    next.counts.totalRecords,
  )} processed; ${Int.toString(next.counts.insertedRecords)} inserted; ${Int.toString(
    next.counts.updatedRecords,
  )} updated; ${Int.toString(next.counts.rejectedRecords)} rejected; cursor ${cursor}`
}

let formatImportError = (next: progress): string =>
  switch (next.errorCode, next.errorSummary) {
  | (None, _) => "No error recorded."
  | (Some(code), None) => `Error: ${code}`
  | (Some(code), Some(summary)) => `Error: ${code} — ${summary}`
  }

let makeChild = (tag: string, value: string): element => {
  let child = document->createElement(tag)
  child->setText(value)
  child
}

let mountImportProgress = (root: element): mountedProgress => {
  let section = document->createElement("section")
  section->setAttribute("aria-label", "Admin import progress")
  section->setAttribute("aria-live", "polite")
  section->setAttribute("role", "status")
  section->setAttribute("hidden", "")
  let heading = makeChild("h2", "Import progress")
  let status = makeChild("p", "No authorized import progress available.")
  let summary = makeChild("p", "")
  let error = makeChild("p", "")
  let digest = makeChild("p", "")
  section->appendChild(heading)
  section->appendChild(status)
  section->appendChild(summary)
  section->appendChild(error)
  section->appendChild(digest)
  root->appendChild(section)
  {section, status, summary, error, digest}
}

let clearImportProgress = (mounted: mountedProgress): unit => {
  mounted.status->setText("No authorized import progress available.")
  mounted.summary->setText("")
  mounted.error->setText("")
  mounted.digest->setText("")
  mounted.section->setAttribute("hidden", "")
}

let updateImportProgress = (mounted: mountedProgress, next: progress): unit => {
  mounted.status->setText(`Import ${next.state}`)
  mounted.summary->setText(formatImportProgress(next))
  mounted.error->setText(formatImportError(next))
  mounted.digest->setText(`Manifest digest: ${next.sourceManifestDigest}`)
  mounted.section->removeAttribute("hidden")
}

type readResult =
  | ReadOk(progress)
  | ReadDenied
  | ReadError

let readOk = (next: progress): readResult => ReadOk(next)
let readDenied = (): readResult => ReadDenied
let readError = (): readResult => ReadError

type readProgress = unit => promise<readResult>
type unsubscribe = unit => unit
type progressSource = {
  read: readProgress,
  subscribe: (unit => unit) => unsubscribe,
}

let subscribeToImportProgress = (
  source: progressSource,
  mounted: mountedProgress,
): unsubscribe => {
  let active = ref(true)
  let generation = ref(0)
  let readFrame = async () => {
    let currentGeneration = generation.contents + 1
    generation := currentGeneration
    try {
      let result = await source.read(())
      if (!active.contents || currentGeneration !== generation.contents) {
        ()
      } else {
        switch result {
        | ReadOk(next) => updateImportProgress(mounted, next)
        | ReadDenied => clearImportProgress(mounted)
        | ReadError => clearImportProgress(mounted)
        }
      }
    } catch {
    | _ =>
      if (active.contents && currentGeneration === generation.contents) {
        clearImportProgress(mounted)
      }
    }
  }
  let _ = readFrame()
  let stop = source.subscribe(() => {
    if (active.contents) {
      let _ = readFrame()
    }
  })
  () => {
    active := false
    generation := generation.contents + 1
    clearImportProgress(mounted)
    stop()
  }
}
