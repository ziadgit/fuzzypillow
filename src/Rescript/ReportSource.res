type convexClient = ConvexReadingRoomSource.convexClient
type functionReference

/** The closed reason set. The server rejects anything else. */
type reportReason =
  | @as("spam") Spam
  | @as("misattributed") Misattributed
  | @as("broken_link") BrokenLink
  | @as("other") Other

type submitArgs = {
  targetType: string,
  postId: string,
  commentId?: string,
  reason: reportReason,
  note?: string,
}

type submitResult = {status: string}

type convexError = {
  data?: {code?: string},
}

type reportFailure =
  | Unauthenticated
  | Denied
  | TargetNotAvailable
  | ReportInvalid
  | LimitReached
  | Unavailable
  | NetworkError
  | Unknown

type reportSource = {
  submitReport: (
    ModerationSource.moderationTarget,
    reportReason,
    option<string>,
  ) => promise<result<unit, reportFailure>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external convexSubmitReport: (
  convexClient,
  functionReference,
  submitArgs,
) => promise<submitResult> = "mutation"

@send external promiseThen: (
  promise<submitResult>,
  (submitResult => promise<result<unit, reportFailure>>),
  (convexError => promise<result<unit, reportFailure>>),
) => promise<result<unit, reportFailure>> = "then"

let failureFromConvexError = (error: convexError): reportFailure =>
  switch error.data {
  | Some({code: "unauthenticated"}) => Unauthenticated
  | Some({code: "denied" | "account_inactive"}) => Denied
  | Some({code: "target_not_available"}) => TargetNotAvailable
  | Some({code: "report_invalid"}) => ReportInvalid
  | Some({code: "abuse_limit"}) => LimitReached
  | Some({code: "abuse_policy_unconfigured"}) => Unavailable
  | Some(_) => Unknown
  | None => NetworkError
  }

/** Browser transport for reader reports. The report's id is not passed on. */
let makeConvexReportSource = (client: convexClient): reportSource => {
  let submitReference = makeFunctionReference("reportBrowser:submitReport")
  {
    submitReport: (target, reason, note) =>
      promiseThen(
        convexSubmitReport(
          client,
          submitReference,
          switch target {
          | Post(postId) => {targetType: "post", postId, reason, ?note}
          | Comment({postId, commentId}) => {
              targetType: "comment",
              postId,
              commentId,
              reason,
              ?note,
            }
          },
        ),
        _ => Promise.resolve(Ok()),
        error => Promise.resolve(Error(failureFromConvexError(error))),
      ),
  }
}
