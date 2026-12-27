/** Shared engineering limits for public reading and writing surfaces. */
type surfaceLimits = {
  maxFeedPageItems: int,
  maxLibraryPageItems: int,
  maxThreadPageItems: int,
  maxCommentBodyChars: int,
  maxReportNoteChars: int,
  maxRequestKeyChars: int,
  maxCursorChars: int,
}

let surfaceLimits: surfaceLimits = {
  maxFeedPageItems: 20,
  maxLibraryPageItems: 50,
  maxThreadPageItems: 50,
  maxCommentBodyChars: 2000,
  maxReportNoteChars: 500,
  maxRequestKeyChars: 128,
  maxCursorChars: 1024,
}
