@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"

type importProgressHandle = {destroy: unit => unit}

let stateText = (state: string): string =>
  switch state {
  | "pending" => "Import waiting to start"
  | "running" => "Import running"
  | "completed" => "Import completed"
  | "failed" => "Import failed"
  | "cancelled" => "Import cancelled"
  | _ => "Import state unknown"
  }

/** `updatedRecords` also counts rows that matched the shelf exactly. */
let progressText = ({state, counts}: ImportProgressSource.progress): string =>
  `${stateText(state)}. ${Int.toString(counts.processedRecords)} of ${Int.toString(
      counts.totalRecords,
    )} records processed: ${Int.toString(counts.insertedRecords)} added, ${Int.toString(
      counts.updatedRecords,
    )} already on the shelf, ${Int.toString(counts.rejectedRecords)} rejected.`

let errorText = (progress: ImportProgressSource.progress): string =>
  switch (progress.errorCode, progress.errorSummary) {
  | (None, _) => ""
  | (Some(code), None) => `Reason: ${code}`
  | (Some(code), Some(summary)) => `Reason: ${code}. ${summary}`
  }

/**
 * Mount the admin view of the latest import. It stays hidden until the server
 * has answered this viewer as an administrator.
 */
let mountImportProgress = (
  root: BrowserDom.element,
  source: ImportProgressSource.importProgressSource,
): importProgressHandle => {
  let section = document->createElement("section")
  section->setAttribute("class", "import-progress")
  section->setAttribute("aria-labelledby", "import-progress-heading")
  WakeHistoryUi.setHidden(section, true)
  let heading = WakeHistoryUi.makeChild("h2", "Import progress (admin)")
  heading->setAttribute("id", "import-progress-heading")
  section->appendChild(heading)
  let addLine = (role, ~live) => {
    let line = document->createElement("p")
    line->setAttribute("data-role", role)
    if live {
      line->setAttribute("role", "status")
      line->setAttribute("aria-live", "polite")
    }
    section->appendChild(line)
    WakeHistoryUi.textWriter(line)
  }
  let showStatus = addLine("import-progress-status", ~live=true)
  let showError = addLine("import-progress-error", ~live=true)
  let showNotice = addLine("import-progress-notice", ~live=true)
  let showUpdated = addLine("import-progress-updated", ~live=false)
  let showDigest = addLine("import-progress-digest", ~live=false)
  root->appendChild(section)

  let show = (~status, ~error="", ~updated="", ~digest="") => {
    showStatus(status)
    showError(error)
    showNotice("")
    showUpdated(updated)
    showDigest(digest)
  }
  let hasFrame = ref(false)
  let clear = () => {
    hasFrame := false
    WakeHistoryUi.setHidden(section, true)
    show(~status="")
  }

  let stop = source.subscribeLatest(
    frame =>
      switch frame {
      | NoAccess => clear()
      | NoImportYet =>
        hasFrame := true
        WakeHistoryUi.setHidden(section, false)
        show(~status="Nothing has been imported yet.")
      | Latest(progress) =>
        hasFrame := true
        WakeHistoryUi.setHidden(section, false)
        show(
          ~status=progressText(progress),
          ~error=errorText(progress),
          ~updated=`Last change: ${ReportReviewUi.dateText(progress.updatedAt)}`,
          ~digest=`Source list fingerprint: ${progress.sourceManifestDigest}`,
        )
      },
    _ =>
      if hasFrame.contents {
        showNotice("Import progress could not be refreshed. It may be out of date.")
      },
  )

  {
    destroy: () => {
      stop()
      clear()
    },
  }
}
