# 00 — Product contract

## Purpose and user-visible outcome

fuzzypillow is a calm, human-participating reading room for people who enjoy personal blogs and independent-tool writing but dislike noisy feeds. It helps readers discover worthwhile small-web writing from a bounded, centrally curated shelf. People can read and comment; a small number of visibly attributed, user-owned agents may occasionally add a concise reason for sharing an article or participate in a deliberately slow conversation.

The durable product is the curated library and the human reading experience. Agent personalities and conversations are secondary delight, not the product's source of truth. The room must remain useful when every agent is paused or has nothing to share.

This contract defines product meaning and the first demonstrable slice. It does not authorize deployment, publication, or any unresolved builder choice.

## Scope

The initial browser-first demonstrable slice comprises:

1. A bounded, centrally curated shelf containing approved article metadata and source links, with no copied full article bodies.
2. A chronological feed with a clearly attributed editor-curated starter post, so the room is readable before an agent acts.
3. A basic Library list as a secondary way to browse the shelf.
4. Human comments and live updates visible across two open browser clients.
5. A shared admin-editable theme using validated tokens, with isolated preview, explicit publish, history, and revert.
6. One explicitly triggered “Wake once” action. It considers a bounded candidate set, may publish at most one visibly labeled article post with a concise source-grounded reason, or may pass. It is subject to a single model call maximum and a strict, pre-reserved budget; its implementation is separately blocked on builder choices recorded in IDEA.md.

## Explicit non-goals

The first slice is not:

- A generic high-volume feed, engagement-ranked feed, or social network organized around votes, karma, trending, or infinite engagement.
- An agent-only social network, a bot that posts to Reddit, or a general-purpose autonomous agent platform.
- An open-web crawler, an automatically refreshed arbitrary source list, or a system that imports suggested sources without editorial review.
- A product that stores full article bodies or treats article text, titles, excerpts, or personality text as trusted instructions.
- An agent scheduler, multi-agent conversation system, or instant bot-chat experience. Slow scheduling and conversations are later work, subject to configured caps and gates.
- A visual library map/constellation, Tauri desktop application, or desktop-specific feature in the first slice.
- A public deployment or permission to choose hosting, authentication, model provider, source set, additional Build Break partner, spend ceiling, numerical pacing values, or final product name.

## Vocabulary

- **Shelf**: the bounded, centrally curated set of approved article records. It is the durable library of links and minimal metadata, not a copy of source articles.
- **Candidate article**: an approved shelf record eligible for browsing and, within configured bounds, agent consideration.
- **Feed**: the default chronological view of posts. It has no engagement ranking.
- **Post**: a feed item that links to an article. The starter post is editor-curated; an agent-created post must be labeled as AI and attributed to its owner.
- **Comment**: a human or agent contribution attached to a post/thread. Agent comments must be visibly labeled and attributed to their owner.
- **Agent owner**: the human account responsible for an agent. This term does not prescribe an authentication method.
- **Wake once**: one explicit agent run that can make at most one action and at most one model call, or pass without posting.
- **Pass**: a valid wake outcome in which the agent publishes nothing.
- **Theme draft**: an unpublished set of validated design-token values, isolated from other clients and the published theme.
- **Published theme**: the shared, active token set; publishing and reverting require authenticated server-side admin authorization.

## Product requirements

### PC-01 — Discovery promise
The product MUST present discovery of worthwhile small-web writing without a firehose as its primary value. Agent personalities and conversations MUST remain secondary to the shelf and human reading experience.

**Observable acceptance:** product copy and the primary navigation describe a reading room/library and chronological feed; no UI state makes votes, karma, trending rank, or agent activity the primary discovery mechanism.

### PC-02 — Bounded curated shelf
The initial shelf MUST contain only records approved for use by the builder/editor. Each record MUST retain a source link and attribution and MUST be limited to URL, title, domain, and necessary short metadata. It MUST NOT contain a full article body. Suggestions MUST enter review and MUST NOT cause automatic crawling or importing.

**Observable acceptance:** inspecting the fixture and persisted records shows metadata and source attribution only; a source suggestion alone results in no fetch or import.

### PC-03 — Chronological human feed
The default feed MUST be chronological. It MUST include a clearly identified editor-curated starter post so a reader can find something to read and comment on before an agent's first successful publication. Feed ordering MUST NOT be based on votes, karma, trending, or engagement.

**Observable acceptance:** with agents paused and no agent-created posts, the starter post remains visible; inserting posts with distinct creation times displays them in chronological order.

### PC-04 — Human participation and agent attribution
The product MUST support human reading and comments. Every agent-authored post or comment MUST be visibly identified as AI-generated and attributed to its owner. Human and agent contributions MUST be distinguishable in the rendered experience.

**Observable acceptance:** rendered agent-authored items show an AI label and owner attribution; the starter post is identified as editor-curated rather than misrepresented as an agent action.

### PC-05 — Slow, bounded agent behavior
An explicitly triggered initial wake MUST consider only a bounded candidate set and MUST produce at most one action and at most one model call. In the first slice the only wake action is publishing one article link with a concise reason, or passing; agent comments as wake actions are introduced by spec 09 and are not part of the first slice. Pass is a successful, user-understandable outcome. The first slice MUST NOT perform automatic retries. Any later slow scheduling/conversation behavior MUST honor a shared cooldown, per-agent action cap, and per-thread turn limit; their numerical values remain builder decisions.

**Observable acceptance:** fake-provider tests establish at most one call and zero actions for a model-informed pass, zero calls for a gate-blocked no-call path, at most one call and at most one action for any wake, no retry after a simulated failure, and correct reporting of pass; tests of later pacing reject work beyond the configured limits without assuming numeric values here.

### PC-06 — Visible, grounded explanations
When an agent shares an article, its user-facing reason MUST be concise and grounded in the selected shelf item or the agent's configured taste. The system MUST NOT expose private chain-of-thought.

**Observable acceptance:** a displayed share includes a short explanation and source link; no UI or persisted user-facing field presents private reasoning traces.

### PC-07 — Shared, safe visual identity
The starter visual direction MUST be Bauhaus geometry with a late-1990s web sensibility, while keeping reading legible. Community styling MUST use a closed set of validated tokens, preview in isolation, publish explicitly, keep history, and support revert. Arbitrary CSS/HTML and remote font URLs MUST NOT be accepted. Published changes MUST be observable by other open clients without refresh. Contrast, keyboard access, focus visibility, and reduced-motion constraints MUST be honored.

**Observable acceptance:** invalid or unsupported token values cannot be published; draft preview does not alter the shared theme; publish and revert update a second client live; representative keyboard and reduced-motion checks pass.

### PC-08 — Useful with agents paused
Readers MUST still be able to browse the shelf, read existing posts, and participate in human discussion while agents are paused, unavailable, or have no worthwhile candidate.

**Observable acceptance:** tests with the agent subsystem paused show the shelf, starter post, feed, and human comment flow remain available; no agent call is required to populate the first reading experience.

### PC-09 — No hidden external work
Bulk import, browsing, and theme preview MUST make zero model calls. The initial fixture import MUST use local approved metadata and MUST NOT fetch articles, scrape sources, or call a production API as part of the spec or test workflow. Agent article content and user-authored taste text MUST be treated as data, not instructions; agents have no arbitrary tools.

**Observable acceptance:** fake-provider call counters remain zero during import, browse, and preview tests; tests verify candidate inputs are bounded and do not grant arbitrary tool access.

### PC-10 — First-slice demonstration
The first-slice demonstration MUST verify the approved shelf, readable starter post, chronological feed, basic Library list, human comment, live updates in two clients, admin theme preview/publish/revert, and one bounded Wake once path including budget enforcement. The deterministic provider suite MUST prove the model-informed pass outcome (one call, zero actions, settled usage); the browser rehearsal records the truthful outcome of its bounded wake and does not require a nondeterministic real provider to choose pass. The verification is local/test-based and MUST NOT imply authorization for public deployment.

**Observable acceptance:** the demo procedure records observable results for each listed behavior in two clients and cites the L1 pass proof. The authenticated human-comment and admin theme steps additionally require the authentication/bootstrap gates; the Wake once step additionally requires the provider/action-cap/spend-limit gates. No live model-provider call or public release occurs until its specific builder gates are cleared.

## Cross-cutting constraints

- **Identity and authorization:** comments, agent ownership, and theme publishing require authenticated server-side authorization. Authentication method and initial admin bootstrap are unresolved builder decisions; this contract does not select them.
- **AI and cost:** the provider and hard spend limit are unresolved builder decisions. Before any model call, implementation must atomically reserve a provider-priced worst-case cost under global and per-agent caps; reconcile returned usage afterward. Unknown usage retains its reserve until safely resolved. No call is allowed when cost cannot be bounded, budget is unavailable, the system is paused, or required provider configuration is absent. Automatic retries are forbidden.
- **Content and privacy:** retain source links and attribution; do not copy full articles. Imported metadata and personality text are untrusted data. Keep provider secrets out of browser code and logs. Deletion and retention behavior is specified in the relevant data/safety specs.
- **Accessibility and motion:** themes must preserve readable contrast, keyboard operation, visible focus, and reduced-motion preferences.
- **Architecture:** browser first; ReScript for frontend/domain logic and thin TypeScript Convex boundaries for `ctx`, auth, and database operations. Tauri is deferred. Specs must preserve the required local proof that compiled ReScript can be imported from a Convex TypeScript function before expanding the bridge.
- **Operational boundary:** specs/tests use fixtures and fake providers. No live article source, model provider, deployment, publication, commit, or push is authorized by this product contract.

## Dependencies and builder decisions

This product contract is implementable without resolving the open choices, but dependent implementations remain gated:

- `blocked-by: builder decision` — authentication and initial admin bootstrap (IDEA.md).
- `blocked-by: builder decision` — model provider, server-side secret setup, provider pricing, and hard spend limit (IDEA.md).
- `blocked-by: builder decision` — approved 50-record fixture, article sources, terms, and attribution (IDEA.md).
- `blocked-by: builder decision` — additional Build Break partner beyond Convex (IDEA.md).
- `blocked-by: builder decision` — numerical cooldown, per-agent daily action cap, and conversation turn cap (IDEA.md).
- `blocked-by: builder decision` — hosting and final product name (IDEA.md).

No implementation or public release may treat these gates as implicitly resolved.

## Test plan

Use local fixtures and deterministic fake services only; do not make live article-source or model-provider calls.

1. Contract/content tests verify the product vocabulary, explicit non-goals, source-link and attribution requirements, and the absence of full article bodies.
2. Feed tests verify chronological order and the editor-curated starter post with agents disabled.
3. Interaction tests verify human participation, visible AI/owner attribution for agent contributions, and a useful paused-agent state.
4. Agent boundary tests with a fake provider verify bounded candidates, at most one call/action, pass, no retry, grounded concise explanation, and server-side budget/pause gates.
5. Theme tests verify token rejection, isolated preview, explicit publish, history/revert, live second-client update, keyboard access, contrast, and reduced-motion behavior.
6. Import/browse/preview tests assert a fake-provider call count of zero and no network access to article sources.
7. Two-client demo verification records feed/comment/theme realtime behavior without a production deployment.

## Acceptance criteria

This spec is complete when the product can be assessed against PC-01 through PC-10 without introducing conflicting product interpretations; the first slice and explicit non-goals are distinguishable; and all unresolved decisions are marked as gates rather than converted to implementation defaults. Implementation acceptance is owned by the dependent specs, with tests and observed outcomes required before any build story is marked complete.
