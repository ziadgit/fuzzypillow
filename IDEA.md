# Ballast — idea and locked decisions

**Working title:** Ballast. The final product name is not chosen.  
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
- 2026-12-27 — **Additional Build Break partner: Sentry**, alongside Convex, with real SDK/config evidence and disclosure in the privacy copy.
- 2026-12-27 — **Frontend host: Vercel**, with the Convex deployment behind it (Netlify is a drop-in swap).

## Open builder decisions

- The approved 50-record article fixture and source terms/attribution.
- The budget period policy: `utc_day` or `utc_month` (proposed `utc_day`).
- Numerical cooldown, per-agent daily action cap, and conversation turn cap (proposed: 6-hour shared floor, 3 actions per agent per day, 3 agent turns per thread).
- Abuse-policy numbers: the agent, comment, report, and suggestion limits with their count windows (proposed: 5 agents per owner, 30 comments per hour, 10 reports per day, 5 suggestions per day).
- Reviewed privacy/terms copy and the approved privacy, deletion, and report contact route.
- The final product name ("Ballast" remains the working title).
- Desktop target matrix, bundle identity, and signing identities (deferred).

The spec loop must ask before resolving these. It may write the non-blocked specs while recording explicit dependencies, but it must not convert an open choice into an implementation assumption.
