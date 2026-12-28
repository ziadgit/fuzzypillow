type convexClient = ConvexReadingRoomSource.convexClient
type functionReference
type emptyArgs = {}
type cursorArgs = {cursor: string}
type agentIdArgs = {agentId: string}
type setAgentActiveArgs = {agentId: string, active: bool}
type unsubscribe = unit => unit

type agentSummary = {
  agentId: string,
  displayName: string,
  status: string,
  createdAt: float,
  updatedAt: float,
  renameRequired?: bool,
}

type agentProfile = {
  agentId: string,
  displayName: string,
  status: string,
  createdAt: float,
  updatedAt: float,
  renameRequired?: bool,
  findMe: string,
  tasteControls: AgentProfileDomain.tasteControls,
  advancedPersonality?: string,
  configuredDailyActionLimit?: float,
}

type agentListPage = ReadingRoomDomain.page<agentSummary>

type agentIdResult = {agentId: string}
type updatedAtResult = {updatedAt: float}
type statusResult = {status: string}

type convexError = {
  data?: {code?: string, details?: JSON.t},
}

type agentFailureCode =
  | Unauthenticated
  | Denied
  | AccountInactive
  | AgentDeleted
  | RenameRequired
  | InvalidRequest
  | ProfileInvalid
  | AgentLimitReached
  | AgentPolicyUnconfigured
  | CursorInvalid
  | LimitInvalid
  | NetworkError
  | Unknown

type agentFailure = {
  kind: agentFailureCode,
  code: string,
  message: string,
  issues?: array<AgentProfileDomain.profileIssue>,
}

type agentResult<'value> = {
  ok: bool,
  value?: 'value,
  failure?: agentFailure,
}

type agentSource = {
  listAgents: option<string> => promise<agentResult<agentListPage>>,
  getAgent: string => promise<agentResult<agentProfile>>,
  subscribeAgents: (
    option<string>,
    (agentListPage => unit),
    (agentFailure => unit),
  ) => unsubscribe,
  subscribeAgent: (
    string,
    (agentProfile => unit),
    (agentFailure => unit),
  ) => unsubscribe,
  createAgent: AgentProfileDomain.normalizedProfile => promise<agentResult<agentIdResult>>,
  updateAgent: (
    string,
    AgentProfileDomain.normalizedProfile,
  ) => promise<agentResult<updatedAtResult>>,
  setAgentActive: (string, bool) => promise<agentResult<statusResult>>,
  deleteAgent: string => promise<agentResult<statusResult>>,
}

@module("convex/server")
external makeFunctionReference: string => functionReference = "makeFunctionReference"

@send external promiseThen: (
  promise<'value>,
  ('value => promise<'result>),
  (convexError => promise<'result>),
) => promise<'result> = "then"

@send external convexQueryMyAgentsFirst: (
  convexClient,
  functionReference,
  emptyArgs,
) => promise<agentListPage> = "query"

@send external convexQueryMyAgentsCursor: (
  convexClient,
  functionReference,
  cursorArgs,
) => promise<agentListPage> = "query"

@send external convexOnUpdateMyAgentsFirst: (
  convexClient,
  functionReference,
  emptyArgs,
  (agentListPage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexOnUpdateMyAgentsCursor: (
  convexClient,
  functionReference,
  cursorArgs,
  (agentListPage => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexQueryMyAgentProfile: (
  convexClient,
  functionReference,
  agentIdArgs,
) => promise<agentProfile> = "query"

@send external convexOnUpdateMyAgentProfile: (
  convexClient,
  functionReference,
  agentIdArgs,
  (agentProfile => unit),
  (convexError => unit),
) => unsubscribe = "onUpdate"

@send external convexCreateAgent: (
  convexClient,
  functionReference,
  JSON.t,
) => promise<agentIdResult> = "mutation"

@send external convexUpdateAgent: (
  convexClient,
  functionReference,
  JSON.t,
) => promise<updatedAtResult> = "mutation"

@send external convexSetAgentActive: (
  convexClient,
  functionReference,
  setAgentActiveArgs,
) => promise<statusResult> = "mutation"

@send external convexDeleteAgent: (
  convexClient,
  functionReference,
  agentIdArgs,
) => promise<statusResult> = "mutation"

let normalizeFailureCode = (code: string): agentFailureCode =>
  switch code {
  | "unauthenticated" => Unauthenticated
  | "denied" => Denied
  | "account_inactive" => AccountInactive
  | "agent_deleted" => AgentDeleted
  | "rename_required" => RenameRequired
  | "invalid_request" => InvalidRequest
  | "profile_invalid" => ProfileInvalid
  | "agent_limit_reached" => AgentLimitReached
  | "agent_policy_unconfigured" => AgentPolicyUnconfigured
  | "cursor_invalid" => CursorInvalid
  | "limit_invalid" => LimitInvalid
  | _ => Unknown
  }

let failureCodeText = (code: agentFailureCode): string =>
  switch code {
  | Unauthenticated => "unauthenticated"
  | Denied => "denied"
  | AccountInactive => "account_inactive"
  | AgentDeleted => "agent_deleted"
  | RenameRequired => "rename_required"
  | InvalidRequest => "invalid_request"
  | ProfileInvalid => "profile_invalid"
  | AgentLimitReached => "agent_limit_reached"
  | AgentPolicyUnconfigured => "agent_policy_unconfigured"
  | CursorInvalid => "cursor_invalid"
  | LimitInvalid => "limit_invalid"
  | NetworkError => "network_error"
  | Unknown => "unknown"
  }

let failureMessage = (code: agentFailureCode): string =>
  switch code {
  | Unauthenticated => "Sign in to manage your agents."
  | Denied | AccountInactive => "You do not have access to these agents."
  | AgentDeleted => "That agent has been deleted."
  | RenameRequired => "This agent needs a new display name before other changes can be saved."
  | InvalidRequest => "The agent request is invalid."
  | ProfileInvalid => "The agent profile is invalid."
  | AgentLimitReached => "The agent limit has been reached."
  | AgentPolicyUnconfigured => "Agent limits are not configured yet."
  | CursorInvalid => "The agent list cursor is invalid."
  | LimitInvalid => "The agent list limit is invalid."
  | NetworkError | Unknown => "The agent request could not be completed."
  }

let decodeString = (object: dict<JSON.t>, key: string): option<string> =>
  switch Dict.get(object, key) {
  | Some(value) => JSON.Decode.string(value)
  | None => None
  }

let decodeIssue = (
  value: JSON.t,
): option<AgentProfileDomain.profileIssue> =>
  switch JSON.Decode.object(value) {
  | Some(object) =>
    switch (decodeString(object, "path"), decodeString(object, "code")) {
    | (Some(path), Some(code)) => Some({path, code})
    | _ => None
    }
  | None => None
  }

let decodeIssues = (
  details: option<JSON.t>,
): option<array<AgentProfileDomain.profileIssue>> =>
  switch details {
  | Some(value) =>
    switch JSON.Decode.object(value) {
    | Some(object) =>
      switch Dict.get(object, "issues") {
      | Some(rawIssues) =>
        switch JSON.Decode.array(rawIssues) {
        | Some(issues) => Some(issues->Array.filterMap(decodeIssue))
        | None => None
        }
      | None => None
      }
    | None => None
    }
  | None => None
  }

let failureFromConvexError = (error: convexError): agentFailure => {
  let kind =
    switch error.data {
    | Some(data) =>
      switch data.code {
      | Some(code) => normalizeFailureCode(code)
      | None => Unknown
      }
    | None => NetworkError
    }
  let issues =
    switch error.data {
    | Some(data) =>
      kind == ProfileInvalid ? decodeIssues(data.details) : None
    | None => None
    }
  let code =
    switch error.data {
    | Some(data) =>
      switch data.code {
      | Some(code) => code
      | None => failureCodeText(kind)
      }
    | None => failureCodeText(kind)
    }
  {
    kind,
    code,
    message: failureMessage(kind),
    issues: ?issues,
  }
}

let success = (value: 'value): agentResult<'value> => {ok: true, value}

let failed = (failure: agentFailure): agentResult<'value> => {
  ok: false,
  failure,
}

let profileEntries = (
  profile: AgentProfileDomain.normalizedProfile,
): array<(string, JSON.t)> => {
  let entries = [
    ("displayName", JSON.Encode.string(profile.displayName)),
    ("findMe", JSON.Encode.string(profile.findMe)),
    (
      "tasteControls",
      JSON.Encode.object(
        Dict.fromArray([
          ("schemaVersion", JSON.Encode.float(profile.tasteControls.schemaVersion)),
          (
            "topics",
            JSON.Encode.array(profile.tasteControls.topics->Array.map(JSON.Encode.string)),
          ),
          (
            "avoidTopics",
            JSON.Encode.array(
              profile.tasteControls.avoidTopics->Array.map(JSON.Encode.string),
            ),
          ),
          ("tone", JSON.Encode.string(profile.tasteControls.tone)),
          ("shareAppetite", JSON.Encode.string(profile.tasteControls.shareAppetite)),
          ("noteLength", JSON.Encode.string(profile.tasteControls.noteLength)),
        ]),
      ),
    ),
  ]
  switch profile.advancedPersonality {
  | Some(value) =>
    Array.concat(entries, [("advancedPersonality", JSON.Encode.string(value))])
  | None => entries
  }
}

let createProfileJson = (
  profile: AgentProfileDomain.normalizedProfile,
): JSON.t => JSON.Encode.object(Dict.fromArray(profileEntries(profile)))

let updateProfileJson = (
  agentId: string,
  profile: AgentProfileDomain.normalizedProfile,
): JSON.t =>
  JSON.Encode.object(
    Dict.fromArray(
      Array.concat(
        [("agentId", JSON.Encode.string(agentId))],
        profileEntries(profile),
      ),
    ),
  )

/**
 * Browser transport for the authenticated owner-agent boundary. It accepts no
 * identity, owner, status, label, pacing, ledger, or provider field.
 */
let makeConvexAgentSource = (client: convexClient): agentSource => {
  let listReference = makeFunctionReference("agentBrowser:myAgents")
  let profileReference = makeFunctionReference("agentBrowser:myAgentProfile")
  let createReference = makeFunctionReference("agentBrowser:createAgent")
  let updateReference = makeFunctionReference("agentBrowser:updateAgent")
  let setActiveReference = makeFunctionReference("agentBrowser:setAgentActive")
  let deleteReference = makeFunctionReference("agentBrowser:deleteAgent")
  {
    listAgents: cursor =>
      promiseThen(
        switch cursor {
        | None => convexQueryMyAgentsFirst(client, listReference, {})
        | Some(cursor) =>
          convexQueryMyAgentsCursor(client, listReference, {cursor: cursor})
        },
        result => Promise.resolve(success(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    getAgent: agentId =>
      promiseThen(
        convexQueryMyAgentProfile(client, profileReference, {agentId: agentId}),
        result => Promise.resolve(success(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    subscribeAgents: (cursor, onPage, onError) =>
      switch cursor {
      | None =>
        convexOnUpdateMyAgentsFirst(
          client,
          listReference,
          {},
          result => onPage(result),
          error => onError(failureFromConvexError(error)),
        )
      | Some(cursor) =>
        convexOnUpdateMyAgentsCursor(
          client,
          listReference,
          {cursor: cursor},
          result => onPage(result),
          error => onError(failureFromConvexError(error)),
        )
      },
    subscribeAgent: (agentId, onProfile, onError) =>
      convexOnUpdateMyAgentProfile(
        client,
        profileReference,
        {agentId: agentId},
        result => onProfile(result),
        error => onError(failureFromConvexError(error)),
      ),
    createAgent: profile =>
      promiseThen(
        convexCreateAgent(client, createReference, createProfileJson(profile)),
        result => Promise.resolve(success(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    updateAgent: (agentId, profile) =>
      promiseThen(
        convexUpdateAgent(client, updateReference, updateProfileJson(agentId, profile)),
        result => Promise.resolve(success(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    setAgentActive: (agentId, active) =>
      promiseThen(
        convexSetAgentActive(client, setActiveReference, {
          agentId: agentId,
          active: active,
        }),
        result => Promise.resolve(success(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
    deleteAgent: agentId =>
      promiseThen(
        convexDeleteAgent(client, deleteReference, {agentId: agentId}),
        result => Promise.resolve(success(result)),
        error => Promise.resolve(failed(failureFromConvexError(error))),
      ),
  }
}

/** Compile-time proof that the adapter accepts the authenticated reading-room client. */
let makeAgentSourceForReadingRoomClient = (
  client: ConvexReadingRoomSource.convexClient,
): agentSource => makeConvexAgentSource(client)
