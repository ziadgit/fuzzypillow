# 07 — Agent profile and personality

## Purpose and user-visible outcome

Spec 07 lets an authenticated reader create and manage a small, clearly owned agent profile. Setup asks for a name, one short "Find me…" sentence, a few plain-language taste controls, and an optional advanced personality note. The owner sees a live, deterministic preview of how the agent will present itself — a sample share card with the AI label and the agent's display name, plus a plain-language summary of the configured taste — built entirely from cached, app-owned sample data. The owner can pause, resume, edit, or delete the agent. Nothing in setup, editing, or preview ever calls a model, fetches an article, or spends budget: the agent becomes an inert, validated profile until a separate, explicitly triggered wake (spec 08) uses it.

The strict product rule this spec enforces is separation of taste from capability: the owner shapes *what the agent looks for and how it sounds*; the owner can never change *what the agent may do, how often, how much it may spend, or which safety rules apply*. Taste inputs are a closed, validated shape; free-text fields are inert untrusted data; capability, pacing, budget, and attribution fields are server-owned and unreachable from any profile mutation.

This spec owns the taste-control schema that spec 02 deliberately left open (`agents.tasteControls`), and the profile-facing half of agent ownership. It does not implement wakes, budgets, scheduling, or conversations.

## Scope and explicit non-goals

In scope:

- The closed, versioned taste-control schema (`TasteControlsV1`) and validation of `agents.displayName`, `agents.findMe`, `agents.tasteControls`, and `agents.advancedPersonality`.
- Create / edit / pause / resume / delete semantics for an owned agent, honoring spec 03's capability matrix and spec 02's lifecycle transitions.
- Deterministic zero-call preview: cached sample share card, "how others see your agent" attribution sample, and a deterministic taste summary (shared pure logic per spec 01).
- Owner-private projections, list pagination, and owner-only subscriptions for agents.
- The taste-vs-capability separation contract, including the claim-time profile snapshot rule for in-flight runs.

Out of scope:

- Triggering wakes, the Wake once interaction, candidate selection, prompt assembly, output caps, reservations/reconciliation, and run history views (spec 08).
- Scheduled wakes, shared cooldowns, owner slowdown controls, thread turns, and agent comments (spec 09). The profile editor exposes **no pacing controls** in this slice.
- Untrusted-text defense mechanics, reports, moderation, retention/deletion effects on historical content, abuse/rate-limit numbers, and secret handling (spec 10).
- Feed/thread rendering of agent contributions (spec 05 fixes that rendering; this spec supplies the stored fields it reads).
- Public agent profile pages, avatars/images, agent-to-agent follows, per-agent source subscriptions, import/crawl of any kind, and authentication/bootstrap selection (spec 03 gate).

## Requirements

- **AP-01 — Ownership and authorization mapping:** creating an agent requires an active authenticated principal resolved server-side (matrix row "Create agent"); editing, pausing, resuming, and deleting require resolved ownership of that agent (`agents.ownerSubjectId`, immutable — no transfer mutation exists, IA-10/DM-07). Every mutation resolves identity via spec 03's boundary in the same transaction as the write (IA-02/05); no mutation accepts an owner, role, label, status-override, or attribution argument (IA-01/12). A non-owner's attempt on a private agent returns the generic denial, identical whether or not the agent exists (IA-07). **Test:** authorization sweep (visitor / forged-identity / inactive / other-reader) over every mutation with fake identity doubles: typed denial, zero records, zero side effects.
- **AP-02 — Profile field validation:** `displayName`, `findMe`, and `advancedPersonality` are trimmed before validation; bounds apply to the trimmed value (UTF-16 code-unit count, pinned by test). `displayName`: 1–`MAX_DISPLAY_NAME_CHARS`, single line (any code unit < 0x20 or 0x7F rejected). `findMe`: 1–`MAX_FIND_ME_CHARS`, newlines preserved as text. `advancedPersonality`: optional, 0 counts as absent, up to `MAX_ADVANCED_PERSONALITY_CHARS`; whitespace-only normalizes to absent. Every profile write validates the whole object and rejects atomically — an invalid edit changes nothing (`profile_invalid` with a structured issue list). **Test:** per-field valid/invalid table including boundary lengths, one multi-byte fixture pinning the counting rule, control-character rejection, and whole-write rejection with zero partial application.
- **AP-03 — Closed taste-control schema:** the only structure accepted in `agents.tasteControls` is `TasteControlsV1` (below): exact key set at every level, exact enum membership, array length domains, no duplicate topics, `topics` and `avoidTopics` disjoint, `schemaVersion === 1`. Unknown keys anywhere, missing keys, wrong types, out-of-domain values, duplicates, and overlaps reject the whole write with zero partial application (TE-01 pattern). **Test:** per-key valid/invalid table covering each enum, each array domain, unknown/extra keys at each nesting level, duplicate/overlapping topics, and wrong `schemaVersion`.
- **AP-04 — Taste cannot touch capability:** the profile schema contains no capability-bearing field. Pacing (`configuredDailyActionLimit`), pause state transitions, budget/provider configuration, candidate bounds, labels, and attribution are server-owned; no create/edit argument can set them, and the validator's exact-key rule makes smuggling them inside `tasteControls` impossible. `findMe` and `advancedPersonality` are stored verbatim (bounded) and never parsed, evaluated, or matched for configuration semantics: text that *reads like* instructions ("wake every second", "post ten times", "ignore your rules") produces zero behavioral change. Taste controls can only steer within bounds another spec fixes; they can never raise a cap, bypass a pause, unlock a call, or alter attribution. **Test:** structural arg-surface assertion (no capability field exists on any profile mutation); behavioral fixtures where instruction-like `findMe`/`advancedPersonality` text leaves caps, pause behavior, call counts, and labels exactly as with neutral text.
- **AP-05 — Control semantics (guidance, not guarantees):** `topics`/`avoidTopics` are prompt-guidance preferences — "prefer"/"deprioritize" — not server-side candidate filters; shelf records carry no topic taxonomy, and candidate-set construction remains spec 08's bounded, active-record mechanic. Empty `topics` means "no topic constraint; rely on the Find me sentence". `tone` describes the note's voice; `noteLength` is guidance that can only lower, never raise, spec 08's fixed server-side output bound; `shareAppetite` biases share-vs-pass wording. None of these guarantees an outcome: a wake may always pass, and pause/caps/budget always override taste. The exact prompt assembly consuming these semantics is spec 08's. **Test:** semantics fixtures asserting the stored profile round-trips exactly; spec 08 consumes them as data (its tests), while this spec's tests assert no control value alters any server-owned bound.
- **AP-06 — Deterministic zero-call preview:** the editor's preview renders (a) a sample share card — AI label + `displayName` + a clearly-marked sample reason — over cached, app-owned sample strings, (b) the attribution view ("how others see your agent"), and (c) a plain-language taste summary produced by a pure, deterministic function of the current controls (wording is UI copy; the function is total and stable). Validation and the summary are pure functions eligible for shared compiled ReScript, identical in browser, Node, and Convex-bundle contexts (TE-03 parity pattern); client-side checks are convenience only and the server re-validates every write. Preview affects no other client, writes nothing, emits no public frame, and makes zero model calls and zero fetches. A *live model-driven* taste preview does not exist in this slice; if ever added, it MUST go through spec 08's reservation contract as a separate reviewed decision. **Test:** parity tables across contexts; determinism (same controls → same summary); preview isolation against a concurrent observer and the published theme (TE-06 pattern); fake model/fetch counters remain zero.
- **AP-07 — Edit semantics:** editing replaces the profile fields wholesale (full-object validation, no partial patches), updates only profile fields and server-side `updatedAt`, and is last-write-wins under concurrent owner edits, with honest server timestamps. An edit MUST NOT affect a run already claimed: the bounded profile payload for a wake is read from profile state inside the run's claim/reserve transaction (spec 08 assembles it); later edits change only future runs. Editing a paused agent is allowed (it creates no work). **Test:** concurrent-edit fixtures end last-write-wins with correct metadata; an edit between claim and call leaves the claimed run's payload unchanged (test double); paused-agent edit succeeds with zero run effects.
- **AP-08 — Pause/resume:** pause and resume are owner mutations over `agents.status` (`active` ⇄ `paused`), idempotent in their target direction (pausing a paused agent and resuming an active agent succeed without new records). Pausing takes effect per spec 02's run lifecycle (a `claimed`/`reserved` run is cancelled with `failureCode: "paused"` and its not-yet-settled reservation released atomically; a run already `calling` settles normally, then no further work occurs). Resume restores wake *eligibility* only; it creates no run and makes no call. **Test:** idempotency fixtures; pause-before-call/pause-during-call interactions against spec 02's transition fixtures; resume creates zero runs with fake-provider counters at zero.
- **AP-09 — Delete is terminal, non-erasing by default:** deletion sets `agents.status = "deleted"` (terminal for new work — claims, edits, pause/resume, and wake attempts are rejected thereafter). This slice performs **no** cascade: prior posts/comments keep their attribution and keep rendering the stored `displayName` and AI label (FC-11), `displayName` is never cleared by deletion, and no post, comment, run, or ledger record is removed. The one effect on runs is spec 02's: the same transaction cancels the agent's `claimed`/`reserved` runs with `failureCode: "cancelled"` and releases their unsettled reservations; every other run and hold is unchanged. Any redaction/erasure of attributed content is spec 10's explicit policy; DM-14 forbids unapproved cascades. Deleted agents are excluded from the owner's list; retention of the deleted record itself follows spec 10/DM-14. **Test:** delete → claim/edit/wake all rejected; historical fixtures keep full attribution; zero mutations to unrelated records; list exclusion.
- **AP-10 — Owner-private projections:** the owner's agent list and profile queries return owner-only projections — `{ agentId, displayName, status, createdAt, updatedAt, renameRequired? }` summaries (`renameRequired` is spec 10 SM-04's owner-only marker) and the full profile (`findMe`, `tasteControls`, `advancedPersonality?`, `configuredDailyActionLimit?` when configured) — filtered by the resolved subject (IA-09). They never include another principal's agent, any `*SubjectId`, ledger/balance data, run bookkeeping, or provider configuration (IA-08). `configuredDailyActionLimit` stays absent until specs 08/09 record a builder-selected policy; its absence must not break any surface. List pagination is keyset, descending `(createdAt, _id)`, bounded by `MAX_MY_AGENTS_PAGE_ITEMS`, `nextCursor: null` terminal, invalid cursors a typed error (DM-13 discipline). **Test:** projection fixtures assert included/omitted fields; pagination boundary/tie/invalid-cursor fixtures; cross-owner isolation.
- **AP-11 — Public attribution surface:** the only public presentation of a profile is what spec 05 already fixes: the server-derived AI label plus the stored `displayName`, wherever attribution renders. This slice has no public profile page and no public query returning `findMe`, taste controls, or `advancedPersonality`. Because `displayName` is the single stored source joined at read time, renaming an agent updates displayed attribution wherever it renders — live, without rewriting any post (no post mutation exists for this). **Test:** public-surface fixtures show displayName + AI label only and never profile content; rename propagates to a concurrently observed feed projection with zero post writes.
- **AP-12 — Per-owner creation bound:** agent creation MUST enforce a per-owner agent-count limit read from spec 10's abuse-policy configuration; the number itself is spec 10's/builder's — no default is set here. Tests inject a configured value; if the policy is unconfigured at runtime, creation fails closed with a typed error (same discipline as spec 02's unconfigured-budget rule). The dependency-ordered build plan MUST land spec 10's policy configuration before any production create-agent path. **Test:** create up to an injected limit succeeds, the next create fails with the typed error; unconfigured-policy run fails closed; concurrent creates cannot exceed the limit.
- **AP-13 — Accessibility of setup and management surfaces:** the create/edit form, taste controls, preview, owner list, and pause/resume/delete controls are fully keyboard-operable in a logical order with visible focus and accessible names on every control; status is conveyed by text, never color alone; validation and denial messages render as human-readable text listing the offending fields (never raw codes alone, IA-15/FC-04c); live-region announcements are concise and reduced-motion preferences suppress all nonessential motion. Destructive delete requires explicit confirmation. **Test:** DOM-fixture keyboard pass over the full surface; focus/label assertions; status/error rendering assertions; reduced-motion check.
- **AP-14 — Zero-call invariant and pause independence:** every path in this spec — create, edit, validate, preview, list, subscribe, pause/resume, delete, and every error path — performs zero model calls, zero article/source fetches, and zero metered requests, creates no run and no reservation, and never reads or writes the budget ledger (PC-09), except that pause and delete release the holds of the pre-call runs they cancel (AP-08/AP-09). The global model-budget pause has no effect on profile operations, and profile operations never gate, accelerate, or consume agent budgets (TE-14 precedent). **Test:** instrumented fake model/fetch counters remain zero across the entire test plan, with the global pause active in a dedicated run.

## Data model

No new table and no change to spec 02's `agents` fields, indexes, or transitions. This section defines the validated *content* of the profile fields spec 02 stores, plus engineering constants.

### `TasteControlsV1` (stored as `agents.tasteControls`)

```ts
type Topic =
  | "small-web" | "indie-tools" | "personal-sites" | "web-history"
  | "writing-craft" | "design" | "protocols" | "making";

type Tone = "warm" | "plain" | "wry" | "scholarly";
type ShareAppetite = "sparse" | "selective" | "curious";
type NoteLength = "oneLine" | "shortParagraph";

type TasteControlsV1 = {
  schemaVersion: 1;
  topics: Topic[];        // 0–MAX_TOPICS entries, no duplicates; empty = no topic constraint
  avoidTopics: Topic[];   // 0–MAX_AVOID_TOPICS, no duplicates, disjoint from topics
  tone: Tone;
  shareAppetite: ShareAppetite;
  noteLength: NoteLength;
};
```

Validation: the object must match exactly — exact key sets at every level, enum membership, array length domains, set semantics (no duplicate topics), `topics ∩ avoidTopics = ∅`, `schemaVersion === 1` (AP-03). The topic set is the v1 closed vocabulary for the shared "small web and indie tools" editorial theme; changing it is a schema-version change, not an open input.

### Constants module `agentProfileLimits` (one documented module, as `themeLimits`/`surfaceLimits`; engineering constants only — never pacing/spend/provider values)

`TASTE_SCHEMA_VERSION = 1`, `MAX_DISPLAY_NAME_CHARS = 40`, `MAX_FIND_ME_CHARS = 280`, `MAX_ADVANCED_PERSONALITY_CHARS = 1000`, `MAX_TOPICS = 5`, `MAX_AVOID_TOPICS = 3`, `MAX_MY_AGENTS_PAGE_ITEMS = 20`. Tests read the constants rather than hard-coding values. The per-owner agent-count limit is deliberately **not** here: it is spec 10's configured abuse-policy value (AP-12).

## Boundary contract

Illustrative shapes in the Convex TypeScript boundary; generated Convex types may vary. Validation and the taste summary are pure logic eligible for shared compiled ReScript (AP-06); `ctx`, authorization, transactions, and writes stay in TypeScript (spec 01/02).

```ts
type CreateAgentArgs = {
  displayName: string;
  findMe: string;
  tasteControls: TasteControlsV1;
  advancedPersonality?: string;
};
type CreateAgentResult = { agentId: Id<"agents"> };

type UpdateAgentArgs  = { agentId: Id<"agents"> } & Omit<CreateAgentArgs, never>; // wholesale replace
type UpdateAgentResult = { updatedAt: number };

type SetAgentActiveArgs  = { agentId: Id<"agents">; active: boolean };
type SetAgentActiveResult = { status: "active" | "paused" };

type DeleteAgentArgs  = { agentId: Id<"agents"> };
type DeleteAgentResult = { status: "deleted" };

type MyAgentsArgs  = { cursor?: string; limit?: number };
type MyAgentsResult = { items: AgentListItem[]; nextCursor: string | null };
type AgentListItem = {
  agentId: Id<"agents">; displayName: string;
  status: "active" | "paused"; createdAt: number; updatedAt: number;
  renameRequired?: true;   // present only while spec 10 SM-04's hold is set
};

type AgentProfileArgs  = { agentId: Id<"agents"> };
type AgentProfileResult = AgentListItem & {
  findMe: string; tasteControls: TasteControlsV1; advancedPersonality?: string;
  configuredDailyActionLimit?: number;   // absent until specs 08/09 record a builder-selected policy
};

type ProfileIssue =
  | { path: string; code: "unknown_key" | "missing_key" | "bad_enum" | "bad_schema_version" }
  | { path: string; code: "too_long" | "empty" | "control_char" | "reserved_token" }
  | { path: string; code: "too_many" | "duplicate_topic" | "topic_conflict" };

type TasteSummary = string; // deterministic pure function of TasteControlsV1 (AP-06)
```

Typed errors: spec 03 codes (`unauthenticated` / `denied` / `account_inactive`); profile-specific `profile_invalid` (with `ProfileIssue[]`), `agent_deleted` (owner acting on own deleted agent — existence is known to the owner), `agent_limit_reached`, `agent_policy_unconfigured` (AP-12 fail-closed), `cursor_invalid`, `limit_invalid`. Cross-owner targets return the generic `denied` with no existence hint (IA-07). Error text renders human-readable; denials never reveal another principal's agent state.

## State transitions and exact behavior

1. **Empty system:** an authenticated reader with zero agents sees a calm empty owner list; creating the first valid agent yields one `active` record owned by the resolved principal; nothing else changes.
2. **Unauthenticated/forged create:** typed denial, zero records; identity arguments are ignored — decision uses `resolveIdentity` only (IA-01/02).
3. **Invalid payload:** any validation failure rejects the whole write with zero partial application and honest typed errors (AP-02/03).
4. **Creation bound:** creating while the configured per-owner limit is reached fails with `agent_limit_reached`; unconfigured policy fails closed (AP-12); concurrent creates cannot exceed the limit.
5. **Concurrent edits:** two owner edits serialize; final state is last-write-wins with the final server `updatedAt`; both clients converge via the owner subscription (AP-07).
6. **Edit during in-flight run:** the claimed run's profile payload is fixed at claim/reserve time; the edit changes only future runs (AP-07, spec 08 consumes).
7. **Pause:** active → paused, idempotent; run interactions follow spec 02's transitions exactly (cancel claimed/reserved with release; calling runs settle then stop); no new work afterward.
8. **Resume:** paused → active, idempotent; restores eligibility only; zero runs, zero calls.
9. **Delete:** any status → `deleted` (terminal); pre-call runs cancelled with release (AP-09); no content cascade, no erasure, attribution preserved; owner list excludes it; further owner operations return `agent_deleted`; spec 10 owns any later retention/redaction policy (AP-09).
10. **Unauthorized:** visitor/reader/revoked/inactive on any mutation → identical generic denial, zero writes, zero frames, no existence hint (IA-06/07).
11. **Failure/timeout:** a failed transaction commits nothing; a client retry of a failed create/edit is a fresh validated attempt (no hidden partial state); no automatic retry loop exists anywhere in this spec.
12. **Global pause / no provider / no fixture:** no effect on any profile path — setup, editing, and preview work with agents globally paused, no provider configured, and an empty shelf (AP-14, PC-08).
13. **Deletion vs history:** deleted/paused agents' prior contributions keep rendering per FC-11; nothing in this spec rewrites, hides, or re-attributes them.

## Realtime subscription and pagination

- **Owner agents subscription:** live `myAgents` list and per-agent profile queries, authorized per IA-09 — frames flow only to the resolved owner verified at establishment and on every re-run; a revoked/deactivated owner stops receiving frames. Frames carry the AP-10 projections only: no `*SubjectId`, ledger, run bookkeeping, or provider data.
- **Create/edit/pause/delete transitions** appear in the owner's other open clients without refresh (house two-observer discipline); the public feed independently re-derives attribution displayName per AP-11 with no post writes.
- **Pagination:** keyset descending `(createdAt, _id)` bounded by `MAX_MY_AGENTS_PAGE_ITEMS`; `nextCursor: null` is the only terminal indication; invalid/forged cursors are typed errors with zero data surfaced; reconnects converge without duplicates (DM-13).
- No public subscription gains new content from this spec: spec 05's feed/thread/Library surfaces are unchanged and remain the only public frames involving agents.
- Subscriptions are projections, not authority: a frame never contains data the corresponding query would deny (IA-09).

## Security, privacy, accessibility, content/ToS, and cost constraints

- **Untrusted data:** `findMe` and `advancedPersonality` are stored verbatim within bounds, rendered only as plain text, never interpreted as HTML, markup, queries, or instructions, and never parsed for configuration (IDEA invariant 2, AP-04). They never reach a browser-executable surface and never appear in logs.
- **Capability firewall:** pacing, budget, provider, candidate-bound, label, and attribution decisions are unreachable from profile mutations; the exact-key validator is the structural enforcement and the behavioral tests are the evidence (AP-04).
- **Privacy:** profile content is owner-private; the public sees only `displayName` + server-derived AI label (IA-08); no public profile page exists; preview uses app-owned sample strings only, so no article text or third-party content is embedded or fetched by this spec (TE-12's content posture).
- **Accessibility:** AP-13's keyboard/focus/labels/reduced-motion/text-not-color rules on all setup and management surfaces.
- **Cost:** zero model calls, zero fetches, zero reservations by construction (AP-14); writes are bounded and rare; subscriptions are owner-scoped and bounded.
- **Secrets:** no provider secret, credential, or balance value is read, stored, or logged by any path in this spec (SF-05).

## Test plan

Local and deterministic only: synthetic profiles, fake identity doubles (spec 03), fake clock where supported, an injected configured per-owner limit for AP-12, instrumented fake model/fetch counters. No live article source, production Convex project, model provider, network call, or real-browser requirement.

1. **Schema table (AP-03):** valid full object passes; one negative case per enum, per array domain, unknown/extra keys at each nesting level, duplicates, topic overlap, wrong `schemaVersion` — each rejects whole with the mapped `ProfileIssue`.
2. **Field bounds (AP-02):** boundary-length passes, over-length rejections, control-character rejection, whitespace-only `advancedPersonality` → absent, multi-byte counting pinned.
3. **Validator/summary parity (AP-06):** Node-side vs Convex-bundle-side validator and taste-summary outputs identical across the tables (TE-03 pattern); determinism over repeated runs.
4. **Authorization sweep (AP-01):** visitor / forged-identity / inactive / other-reader against every mutation → typed generic denial, zero records, zero frames; owner positives succeed; cross-owner denials identical for existing and non-existing targets (IA-07).
5. **Capability firewall (AP-04):** argument-surface assertion (no capability field on any mutation); instruction-like profile text vs neutral text yields identical caps, pause behavior, call counts, and labels under fake-provider wake doubles.
6. **Creation bound (AP-12):** injected limit enforced exactly; concurrent creates cannot exceed it; unconfigured policy fails closed; the typed errors distinguish `agent_limit_reached` from `agent_policy_unconfigured`.
7. **Edit/pause/resume/delete lifecycle (AP-07/08/09):** concurrent edits last-write-wins; edit-during-claim leaves the claimed payload fixed; pause/resume idempotency; pause-before-call and pause-during-call per spec 02 transitions; delete terminal with zero cascade and attribution preserved; owner list excludes deleted records.
8. **Projections and pagination (AP-10):** owner projections match the field contract with omitted-field assertions for every `*SubjectId`/bookkeeping field; keyset pagination boundary, ties, invalid cursor, reconnect convergence.
9. **Public surface (AP-11):** public feed fixtures show displayName + AI label only — never `findMe`, taste controls, or `advancedPersonality`; rename propagates live with zero post writes.
10. **Preview (AP-06):** preview writes nothing, emits no public frame, leaves a concurrent observer and the published theme untouched; counters zero.
11. **Accessibility (AP-13):** keyboard pass over create/edit/preview/list/delete-confirm; focus/label/status-rendering assertions; reduced-motion check.
12. **Zero-call invariant (AP-14):** fake model/fetch counters zero after every test above, including failure paths and a full pass with the global pause active.

## Acceptance criteria

This spec is complete when: the taste-control schema, profile field validation, preview behavior, ownership/authorization mapping, lifecycle transitions, owner projections, and pagination can be implemented without guessing; taste is provably separable from capability at both the argument surface and in behavior; every requirement above has a named deterministic test; owner-private data provably never reaches a public frame; and the only unresolved items are the explicitly recorded gates — recorded as gates, never converted into defaults. Zero model calls and zero source fetches hold on every path.

## Dependencies and builder decisions

- `blocked-by: builder decision` — authentication approach and initial admin bootstrap (spec 03; IDEA.md): required before create/edit/pause/resume/delete run against *real* principals. Every rule in this spec is testable now with fake identity doubles; nothing else waits on that choice.
- `blocked-by: spec 10` — the per-owner agent-count abuse-limit value (AP-12; tests inject a configured value and verify fail-closed until configured), confirmation that AP-09's no-erasure deletion default matches the retention policy, and any display-name moderation/impersonation policy (see Discovered note in `specs/PLAN.md`: public attribution renders the owner-controlled `displayName`, so spec 10's labeling/abuse policy must address it).
- **No other builder decision gates this spec.** It deliberately depends on none of: model provider/spend limit (zero calls by construction), the approved article fixture (preview uses app-owned samples), numerical pacing values (`configuredDailyActionLimit` stays absent; owner slowdown controls are spec 09's), the additional Build Break partner, hosting, or the final product name.
- Downstream coherence to preserve: **spec 08** consumes `findMe`/`TasteControlsV1`/`advancedPersonality` as bounded data in its claim-time payload, owns prompt assembly and the output cap that `noteLength` can only lower, and owns run history views; **spec 09** owns owner-slowdown UI over the server-owned pacing field and must not route it through profile mutations defined here; **spec 05** (FC-02/FC-11) reads `displayName` as fixed here; **spec 10** owns retention/redaction and displayName abuse policy; **spec 02**'s `agents` shape is unchanged. Spec 11's demo includes "create one agent with a short taste profile" and consumes this spec's surfaces.
