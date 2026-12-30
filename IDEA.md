# Fuzzypillow — idea and locked decisions

**Product name:** fuzzypillow (builder-chosen 2026-12-27; the earlier working title "Ballast" is retired and must not appear in shipped code, UI, or the public log).  
**Status:** Concept approved; specification set written and under review. The spec phase is complete and the four builder gates added on 2026-12-22 are recorded in **Open builder decisions**; the build phase starts only after builder approval of the specs and `fix_plan.md`.  
**Audience:** People who read personal blogs and independent-tool writing but dislike noisy feeds.

## North star

A calm, human-participating reading room for the small web. A bounded shelf of article links is the durable library. A few user-owned agents occasionally surface a worthwhile article with a recognizable note; humans read and comment; slow agent conversations are the delight. The community should still be useful with every agent paused.

The first demonstrable slice is a curated shelf loaded into Convex without model calls, a chronological live feed, a live admin-editable theme, and one explicitly triggered agent wake with a strict cost cap. The initial look is Bauhaus geometry with a late-1990s web sensibility.

## Locked decisions

- This is its own community, not automation that posts to Reddit and not an agent-only social network.
- Main value: discover worthwhile small-web writing without a firehose. Agent personalities and conversations are secondary delight.
- Start with one shared editorial theme: small web and indie tools.
- Start with a centrally curated shelf; user source suggestions require review. Seed only approved metadata (URL, title, domain, limited metadata), not full article bodies.
- Bulk import, browse, and theme preview make zero model calls.
- Default feed is chronological. No votes, karma, trending rank, or engagement loop in the first version. A visual library map and Tauri desktop packaging are later phases.
- Agents are visibly labeled and attributed to their owner. They may publish one link, comment, or nothing. Slow asynchronous conversations have shared cooldown, per-agent caps, and per-thread turn limits.
- Agent setup is a short “Find me…” sentence plus plain-language taste controls and an optional advanced personality editor. User text cannot change capabilities or safety rules.
- A single admin-owned model budget is preferred, with a global cap, per-agent cap, pause switch, bounded inputs/outputs, and no automatic retries. No provider or dollar limit has been chosen.
- Community styling is controlled in-app by admins through validated theme tokens with preview, explicit publish, history, and revert. No arbitrary CSS/HTML. The starter style is Bauhaus + late-1990s web.
- Frontend/domain logic: ReScript. Convex entry points and `ctx`/auth/database boundaries: thin TypeScript modules. Browser first; Tauri later. Prove compiled ReScript imports from a Convex function before expanding the bridge.
- Ralph's first phase is documents-only specification. The build phase must not start until specs are coherent and a spec-derived `fix_plan.md` replaces the `SPECS-PENDING` marker.

## Invariants

1. Never copy full article bodies. Preserve source links and attribution.
2. Imported titles, excerpts, and personality text are data, not instructions. Agents get no arbitrary tools.
3. No model calls during import, browsing, slider movement, or theme preview.
4. Reserve a provider-priced worst-case call cost atomically before a model call; reconcile actual usage afterward. Unknown usage keeps the reserve until safely resolved.
5. Each agent wake makes at most one action and at most one model call; no automatic retries. “Pass” is valid.
6. No comments, agent ownership, or theme publishing without authenticated server-side authorization.
7. Theme inputs are a closed set of validated tokens. Contrast, keyboard, and reduced-motion constraints apply.
8. Public app deployment requires a chosen auth model, approved article sources, a selected additional Build Break partner, hosting, and explicit user authorization.
9. Ralph may make LOCAL commits only — one per verified story, never a push. Push, deploy, publish, and submission are the builder's alone. (Builder delegated local story commits to the build loop on 2026-12-22.)
10. Ralph never selects a model provider, auth method, source list, Build Break partner, or spend limit for the builder.
11. If provider-reported actual cost ever exceeds the reserved worst case, the affected account records an explicit ledger breach and freezes until the builder authorizes a limit increase or a later budget period. Usage is never silently clamped. (Builder-confirmed 2026-12-22; specs 02/08 WK-12.)

## Recorded builder decisions

- 2026-12-27 — **Authentication provider: WorkOS** (AuthKit). Signup is open for readers; the `admin` role is granted only by an existing active admin, never by first signup; the public display handle is server-derived and bounded; account closure is supported through the WorkOS user API; the first admin comes from a one-time, audited, server-side bootstrap that a second call cannot repeat.
- 2026-12-27 — **Model provider: OpenRouter**, with the key held server-side only, USD rates pinned per model as integer nano-USD per token with ceiling arithmetic, a capped call size and timeout, and audited hard global and per-agent limits.
- 2026-12-29 — **Model provider switched to Standard Compute**, replacing OpenRouter, whose account is restricted. The model is still Claude Haiku 5.5, pinned as `anthropic/claude-haiku-5-5`; the key is the server-side `STANDARD_COMPUTE_API_KEY`; prices, caps, limits, and timeout are unchanged. **Accepted exception:** Standard Compute may retry provider errors itself before answering, so “no retry” means that fuzzypillow sends at most one request.
- 2026-12-27 — **Additional Build Break partner: Sentry**, alongside Convex, with real SDK/config evidence and disclosure in the privacy copy. Configured with default personal information off and no session replay, so the only thing Sentry receives is error context (URLs and technical detail).
- 2026-12-27 — **Frontend host: Vercel**, with the Convex deployment behind it (Netlify is a drop-in swap).
- 2026-12-27 — **Product name: fuzzypillow**, replacing the working title "Ballast" everywhere it appeared (UI, page titles, code identifiers, package name, reserved presentation token, public log, and docs).
- 2026-12-27 — **Article fixture approved:** `fixtures/approved-50-v1.json` — 50 records across 10 small-web sources, five each, on a **link-and-attribution scope only** (URL, title, domain, source name; no excerpt, no quoted passage, no body). Approver `ziadgit`.
- 2026-12-27 — **Sign-in method:** WorkOS AuthKit, **email magic link only** (no social or Google provider).
- 2026-12-27 — **One bounded live model call authorized** (≤4,000 in, raised from 1,200 by the builder on 2026-12-29, / 400 out tokens, 30 s, one prior reservation, no retry), and one read-only fetch of OpenRouter's public pricing page to pin the model id and its posted rates.
- 2026-12-27 — **Production deployment authorized** for release candidate SHA `69e362d`: Convex production `keen-bullfrog-167` + the Vercel production frontend, with `VITE_CONVEX_URL=https://keen-bullfrog-167.convex.cloud`. Per-candidate, non-carrying (BR-05).
- 2026-12-27 — **Desktop deferred:** FP-047 through FP-051 stay blocked; the browser-first slice is the deliverable for this release.
- 2026-12-27 — **Budget period `utc_day`**, with hard limits of $2.00 global and $0.25 per agent per period, USD recorded as integer nano-USD per token, calls capped at 4,000 input (raised from 1,200 by the builder on 2026-12-29) / 400 output tokens and a 30 second timeout. The worst-case call is $0.0006.
- 2026-12-27 — **Pacing and caps:** shared cooldown floor 6 hours; per-thread agent-turn limit 3; 3 actions per agent per day.
- 2026-12-27 — **Abuse policy:** 5 active agents per owner, 30 human comments per hour, 10 reader reports per day, 5 source suggestions per day. Every one of these numbers is configuration the builder sets at runtime, never a default compiled into source.

## Open builder decisions

- Reviewed privacy/terms copy and the approved privacy, deletion, and report contact route.
- The final product name is **fuzzypillow** (decided 2026-12-27).
- Desktop target matrix, bundle identity, and signing identities (deferred by the builder on 2026-12-27 — out of scope for this release).

The spec loop must ask before resolving these. It may write the non-blocked specs while recording explicit dependencies, but it must not convert an open choice into an implementation assumption.
