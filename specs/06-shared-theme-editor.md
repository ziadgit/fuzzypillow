# 06 — Shared theme editor

## Purpose and user-visible outcome

Spec 06 makes the room's visual identity editable from inside the app, safely. An authenticated admin opens the theme editor, changes a closed set of validated design tokens, and sees a live preview of representative Feed and Library surfaces rendered with those tokens — locally, without touching anyone else's experience. After an explicit publish, every open client re-renders with the new shared theme without a manual refresh; the previous look remains in an immutable version history and can be restored by revert. Non-admin readers only ever receive the published theme; draft work is never broadcast as the community theme.

The starter look is the locked Bauhaus-geometry / late-1990s-web preset: warm paper, near-black ink, a tightly limited primary palette, strict grid, visible rules, square corners, and restrained geometric accents — expressive but fully legible. Arbitrary CSS, arbitrary HTML, and remote font URLs are impossible by construction: styling inputs are a closed token set validated server-side, with computed contrast floors enforced at publish (IDEA invariant 7, PC-07).

Every path in this spec — editing, previewing, saving, publishing, reverting, subscribing — performs zero model calls and zero network fetches (IDEA invariant 3, PC-09).

This spec owns the theme token schema and validation that spec 02 deliberately left open (`themeState.draftTokens` / `themeVersions.tokens`), and supplies the published-theme subscription payload that spec 05 consumes (`blocked-by: spec 06` there).

## Scope and explicit non-goals

In scope:

- The closed versioned token schema (`ThemeTokensV1`), the starter preset, and the fixed token→CSS-variable application map.
- Pure validation: structural token validation and WCAG-based contrast computation/floors/warnings, shared with the UI via compiled ReScript modules per spec 01.
- Draft lifecycle: client-local working copy, admin-gated save/discard of the single shared draft, preview isolation.
- Explicit admin publish over the persisted draft; immutable version history; revert-to-version; admin history listing.
- Public published-theme query + subscription payload, live two-client application, and fail-safe fallback.
- Accessibility of themed surfaces and of the editor itself: contrast floors, keyboard, focus visibility, reduced motion, text scaling.

Out of scope:

- Choosing authentication/bootstrap — admin-gated operations below are enforced per spec 03 and are `blocked-by: builder decision` for *real* principals; all rules are testable now with fake identity doubles.
- Feed/Library/thread surface behavior, projections, and pagination (spec 05); this spec only supplies tokens and the published-theme subscription.
- `themeState`/`themeVersions` record shape, pointer atomicity, and immutability rules (spec 02/DM-10) — this spec changes **no** spec 02 field and adds **no** table.
- The two-browser demo choreography (spec 11); per spec 05's pattern, this spec's two-client acceptance is proven with concurrent in-process observers.
- Agent taste preview (spec 07), pacing/pause mechanics (spec 08/09), moderation/retention (spec 10), the visual Library map, Tauri, webfont-file bundling/licensing (later reviewed decision if ever desired), and any deployment.

## Requirements

- **TE-01 — Closed token schema:** the only styling inputs in the app are the keys of `ThemeTokensV1` (below): 8 palette colors, 4 typography tokens, 2 spacing tokens, 1 border token, 1 density token, 1 geometric-accent token, plus `schemaVersion`. Every write path (draft save, publish) MUST validate the *entire* object: exact key set (no missing, no extra, no nested additions), exact enum membership, exact numeric domains, opaque `#RRGGBB` colors only. Any violation rejects the whole write with zero partial application (DM-10; extends spec 02 "malformed tokens reject the entire write"). **Test:** per-key valid/invalid table covers each enum, each numeric domain, each color rule, unknown/extra keys, wrong types, and absent `schemaVersion`.
- **TE-02 — Starter preset and empty-state fallback:** the built-in Bauhaus/late-1990s preset (`PRESET_TOKENS`, below) is compiled into the app and MUST pass every TE-01/TE-04 validation itself. Before the first publish — and whenever a received frame is structurally invalid — all surfaces render `PRESET_TOKENS`; the room is never unstyled, half-styled, or broken by a bad frame (PC-07, FC-04-grade calm degradation). The preset MUST be rendered through the same token engine as published themes — no parallel hard-coded stylesheet path. **Test:** preset passes the full validator; the engine's fallback path emits byte-identical variables for preset and for a published version holding identical tokens.
- **TE-03 — Deterministic validation pipeline:** structural validation and contrast computation are pure functions with no I/O, no network, and no model calls; they SHOULD live in compiled ReScript modules consumed by both the editor UI (client-side live feedback) and the Convex TypeScript boundary (server-side enforcement). Both contexts MUST produce identical results for the same input (CS-04 pattern). Client-side validation is convenience only; the server MUST re-run full validation on save and on publish — client checks never gate anything. **Test:** Node-side and Convex-bundle-side validator outputs match over the fixed case tables; a mutated payload cannot pass server validation via any client state.
- **TE-04 — Contrast validation:** color contrast is computed per the pinned WCAG 2.1 relative-luminance definition (sRGB, 0.03928 channel threshold; ratio `(L1+0.05)/(L2+0.05)`; comparisons use the unrounded ratio; reported values round to two decimals). Palette tokens are opaque sRGB: 3-digit, 4/8-digit, `rgb()`/named colors are rejected so every ratio is computable. Floors at **publish** (hard, typed `contrast_failure` listing every failing pair with its computed ratio): `ink`/`background`, `ink`/`surface`, `inkMuted`/`background`, `inkMuted`/`surface`, `accent`/`background`, `accent`/`surface`, `accentInk`/`accent` ≥ **4.5** (normal text); `focus`/`background`, `focus`/`surface` ≥ **3.0** (non-text indicator). Warnings only (never blocking, shown in editor and returned on draft save): `rule`/`background` or `rule`/`surface` < 3.0, and any hard-pair ratio < 7.0 (below AAA, informational). **Test:** hand-computed fixture pairs (e.g. `#FFFFFF`/`#000000` = 21; `#FFFFFF`/`#767676` ≈ 4.53) pin the algorithm; each floor pair has pass/fail fixtures; warnings-vs-blocks distinguish exactly as listed.
- **TE-05 — Draft lifecycle:** the admin editor holds an unsaved **working copy** used for local preview; nothing is written until "save draft". `saveThemeDraft` (admin-gated) structurally validates and overwrites the optional `themeState.draftTokens` wholesale (last-write-wins between concurrent admins, with `draftUpdatedAt`/`draftUpdatedBy`/`draftUpdatedByHandle` set server-side from the resolved admin), returning contrast warnings; structurally invalid input is rejected whole (TE-01). `discardThemeDraft` (admin-gated) removes the persisted saved draft by clearing all four optional draft fields; the editor's local working copy is then reset to the currently published snapshot's tokens (or `PRESET_TOKENS` when none is published). Draft reads/subscriptions are admin-only (IA-09); a draft is never included in any public frame. **Test:** working-copy edits issue zero writes; save persists validated tokens and nothing else; discard removes the saved draft and resets the local working copy to published/preset tokens; concurrent saves end last-writer-wins with honest metadata; non-admin draft access gets the generic denial.
- **TE-06 — Preview isolation:** preview renders the admin's local working copy (or saved draft) through the real token engine inside the editor page over representative surfaces — a Feed item (title, source link, domain, `sourceName`, label slot, agent `reason` slot, comment-count affordance), a Library row, a heading, an accent-filled control with `accentInk` text, a focus-state sample, a rule separator, and the selected geometric accent. Preview MUST: affect no other client, no public frame, and no published pointer; never fetch or call a model (cached/static sample data only); render sample text as inert data. **Test:** during any preview interaction, published-theme frames to a concurrent observer are unchanged; fake model/fetch counters stay zero; preview DOM contains the enumerated representative elements driven by draft variables.
- **TE-07 — Explicit publish:** `publishThemeDraft` (admin-gated, matrix row "Theme draft save / publish / revert") takes **no token argument**: it validates and publishes the *persisted* draft only — no client-supplied token payload can bypass validation or publish unsaved state. On success it atomically (one transaction) inserts a new `themeVersions` snapshot and updates the singleton `publishedVersionId` pointer (DM-10); concurrent publishes serialize and receive strictly increasing `versionNumber`s starting at 1. Failures: no saved draft ⇒ `draft_missing`; structurally invalid draft ⇒ token errors; contrast below any TE-04 floor ⇒ `contrast_failure` with the full failing-pair list; non-admin ⇒ generic denial (IA-07). A publish transaction that fails commits nothing. Publish is **not** idempotency-keyed: an ambiguous network outcome MUST be resolved by reading back the current published version before any retry — at most one such reconciliation, mirroring spec 04's runner discipline; a deliberate re-publish of identical tokens is allowed and honestly creates a new version. **Test:** admin publish creates version 1 then 2 monotonically; every failure path leaves pointer/history untouched; concurrent publishes yield distinct increasing versions; forged-token publish attempts are impossible (no argument exists); read-back discipline after simulated lost response creates no duplicate version.
- **TE-08 — Immutable history and revert:** published versions are immutable and never deleted or rewritten (DM-10/DM-14); `listThemeVersions` (admin-only, keyset-descending on `versionNumber`, bounded by `MAX_THEME_HISTORY_ITEMS`) returns `{ versionNumber, publishedAt, revertedFromVersionId?, tokens, isCurrent }` — never `publishedBy` subjectIds (IA-08). `revertThemeToVersion(targetVersionNumber)` (admin-gated) validates that the target exists and is **not** the currently published version (`revert_target_is_current` otherwise), then atomically creates a *new* version holding the target's tokens (spec 02 sets `revertedFromVersionId`) and moves the pointer. Revert MUST NOT mutate `draftTokens`; a draft in progress survives a revert untouched. There is no version-delete, version-edit, or rollback-of-pointer-in-place mutation. **Test:** revert to v1 after v3 yields a new v4 with v1's tokens and v1–v3 byte-unchanged; revert-to-current rejected; revert leaves draft intact; history pagination/omitted-field assertions.
- **TE-09 — Published projection and subscription:** the public `publishedTheme` query/subscription returns `{ state: "preset" } + preset tokens, or `{ state: "published", versionNumber, tokens, publishedAt }` — public fields only (IA-08): no `publishedBy`, no draft, no bookkeeping. The subscription is the mechanism by which any open client applies a newly published or reverted theme without refresh (DESIGN slice item 5, PC-07). Clients MUST ignore out-of-order frames (`versionNumber` ≤ currently applied) and converge via query on reconnect; a structurally invalid frame triggers TE-02 preset fallback, never partial application. Authorization per IA-09: public projection for everyone; draft frames flow only to admins verified at establishment and on every re-run, and a revoked admin stops receiving them. **Test:** two concurrent observers receive publish and revert transitions live with no refresh, no duplicates, no regressions; forged/stale frames ignored; revoked-admin draft frames stop; public frames omit admin fields.
- **TE-10 — Token application engine:** tokens are applied by emitting the fixed token→CSS-custom-property map (below) as variable values on the app theme root (`[data-fuzzypillow-theme]`); all styling rules live in the checked-in stylesheet referencing those variables. The fixed map is exactly the 21 properties enumerated below, including exactly seven type-scale properties `--b-step-0` through `--b-step-6`; no other `--b-step-*` property is permitted. For the only permitted integer step index `i` in the inclusive range 0..6, `--b-step-i` has the numeric value `round4((baseFontSizePx / 16) × scaleRatio^(i−2))` with unit `rem`, where `round4(x) = floor(x × 10^4 + 0.5) / 10^4` (positive half-up) and the declared token values are used literally (`1.333` is not silently replaced by `4/3`); `i = 2` is the base text size. Exactly seven step properties are emitted. The engine MUST NOT emit selectors, rules, `url()`, `@import`, `@font-face`, or any string built from user/app data beyond the fixed variable map — no arbitrary CSS/HTML and no remote font requests can arise (IDEA invariant 7, DESIGN). Fonts resolve to fixed local/system stacks per the mapping table (no network fetch, no licensing-bearing font files in this slice); text renders in `rem` with `baseFontSizePx` applied as `baseFontSizePx/16` rem so browser font-size/zoom preferences keep working. **Test:** engine output snapshot contains exactly the 21 fixed property names, exactly `--b-step-0` through `--b-step-6`, and no other `--b-step-*`; independently recomputed step values match the formula for every allowed `scaleRatio`/`baseFontSizePx` pair; built bundle/browser artifact contains no `url(`-font, `@import`, or remote stylesheet reference; rem scaling asserted at 16px-default and with a simulated larger user preference.
- **TE-11 — Themed-surface accessibility:** any token combination that can be published satisfies, by construction: TE-04 floors for text and focus; visible keyboard focus everywhere (2px solid `focus` outline + 2px offset, independent of `border.weightPx`); geometric accents rendered as static, `aria-hidden`, purely decorative elements excluded from the accessibility tree; no theme-driven animation — any transition the engine supports is fully suppressed under `prefers-reduced-motion: reduce`; link text always renders in `accent` meeting its floor on both backgrounds it appears on. **Test:** for the preset and for each published fixture: computed floors pass; DOM focus/outline assertions; `aria-hidden` accent assertions; reduced-motion render check (FC-15-style).
- **TE-12 — Editor accessibility:** the editor (token controls, preview, save/publish/revert/discard, history list, warning/error panels) is fully keyboard-operable in a logical order with visible focus and accessible names on every control; contrast/failure feedback renders as human-readable text listing token names and computed ratios (never raw codes alone, IA-15/FC-04c); preview updates announce politely via a concise live region; no motion-assertive preview transitions; controls are labeled so token purpose is clear without color alone. **Test:** DOM-fixture keyboard pass over the full editor; label/focus assertions; warning/error rendering assertions; reduced-motion check.
- **TE-13 — Authorization mapping:** draft save/discard/read/subscribe/history, publish, and revert require an active admin grant; the public published-theme query/subscription requires none (spec 03 matrix). Enforcement lives in the Convex TypeScript boundary in the same transaction as the write (IA-02/05); a deactivated or revoked admin is denied like any non-admin with the identical generic denial, whether or not a draft exists (IA-06/07); no theme mutation accepts an identity, role, or label argument (IA-01/12). **Test:** authorization sweep (visitor/reader/revoked-admin/inactive-admin vs each mutation) with fake identity doubles: generic denial, zero writes, zero frames.
- **TE-14 — Zero-call invariant and pause independence:** every path — validation, preview, draft save/discard, publish, revert, history, subscriptions, fallback, error paths — performs zero model calls, zero article/source fetches, and zero metered requests (PC-09). The global model-budget pause and any agent pause have **no effect** on theme operations (they govern model calls only, CS-11 precedent); the room's theme remains editable and publishable with every agent paused (PC-08). Theme paths never gate, accelerate, or consume agent budgets. **Test:** instrumented fake model/fetch counters remain zero across the entire test plan, with the global pause active in a dedicated run.

## Data model

No new table and no change to spec 02's `themeState`/`themeVersions` fields, indexes, or transitions. This section defines the validated *content* of the token objects those tables store, plus engineering constants.

### `ThemeTokensV1` (stored as `themeState.draftTokens` and `themeVersions.tokens`)

```ts
type Hex = string; // /^#[0-9a-fA-F]{6}$/ exactly, normalized to uppercase at validation

type ThemeTokensV1 = {
  schemaVersion: 1;
  palette: {
    background: Hex;  // page/paper ground
    surface: Hex;     // cards/panels
    ink: Hex;         // primary text
    inkMuted: Hex;    // secondary text (metadata, timestamps)
    accent: Hex;      // links + primary fill
    accentInk: Hex;   // text/icons on accent fills
    rule: Hex;        // visible rules/borders
    focus: Hex;       // focus indicator
  };
  typography: {
    heading: "geometric" | "grotesque" | "serif" | "mono";
    body: "sans" | "serif" | "mono";
    scaleRatio: 1.125 | 1.2 | 1.25 | 1.333;
    baseFontSizePx: 16 | 17 | 18;
  };
  spacing: { scale: "compact" | "normal" | "airy"; measure: "narrow" | "normal" | "wide" };
  border: { weightPx: 1 | 2 | 3 };
  density: "compact" | "comfortable";
  accents: { geometry: "none" | "circle" | "bar" | "quarterArc" };
};
```

Validation: the object must match exactly — exact key sets at every level, enum membership, numeric domains, `Hex` rule, `schemaVersion === 1`. Unknown keys anywhere, missing keys, wrong types, and non-conforming colors reject the write (TE-01).

### Fixed application maps (engine constants, test-locked)

- **CSS variables (exactly 21):** `--b-background`, `--b-surface`, `--b-ink`, `--b-ink-muted`, `--b-accent`, `--b-accent-ink`, `--b-rule`, `--b-focus`, `--b-border-w`, `--b-space-unit`, `--b-measure`, `--b-step-0`, `--b-step-1`, `--b-step-2`, `--b-step-3`, `--b-step-4`, `--b-step-5`, `--b-step-6`, `--b-row-pad`, `--b-font-heading`, `--b-font-body`. The seven step values use TE-10's exact formula and permitted index range; no wildcard or additional step property exists.
- **Spacing:** unit = compact 4px / normal 6px / airy 8px; fixed multipliers (1, 2, 3, 4, 6) produce the gap/rule spacing scale. Density: comfortable row padding = 3×unit, compact = 2×unit.
- **Measure:** narrow 64ch / normal 72ch / wide 88ch.
- **Fonts (fixed local/system stacks; no remote fetch):** `geometric` → `"Avenir Next", Futura, "Century Gothic", "URW Geometric", sans-serif`; `grotesque` → `"Helvetica Neue", Arial, sans-serif`; `sans` → `system-ui, sans-serif`; `serif` → `Georgia, "Iowan Old Style", serif`; `mono` → `ui-monospace, "SF Mono", Menlo, Consolas, monospace`. Adding a webfont file is a separate reviewed/licensing decision, not part of this slice.

### Starter preset `PRESET_TOKENS` (normative starter values; TE-02's passing test is the arbiter)

`palette.background #F5EFE3`, `palette.surface #FCF8EE`, `palette.ink #191512`, `palette.inkMuted #4E463A`, `palette.accent #9C2F1D`, `palette.accentInk #F5EFE3`, `palette.rule #3A342B`, `palette.focus #1C4B9B`; `typography.heading` `geometric`, `typography.body` `sans`, `typography.scaleRatio` `1.25`, `typography.baseFontSizePx` `16`; `spacing.scale` `normal`, `spacing.measure` `normal`; `border.weightPx` `2`; `density` `comfortable`; `accents.geometry` `circle`. If any TE-04 floor fails against these values, the failing preset value (never the floor) is corrected before implementation, with the test updated.

### Constants module `themeLimits` (one documented module, as `importLimits`/`surfaceLimits`; engineering constants only — no pacing/spend/provider values)

`THEME_SCHEMA_VERSION = 1`, `CONTRAST_NORMAL_TEXT_MIN = 4.5`, `CONTRAST_UI_MIN = 3.0`, `CONTRAST_AAA_INFO = 7.0`, `MAX_THEME_HISTORY_ITEMS = 50`. Tests read the constants rather than hard-coding values.

## Boundary contract

Illustrative shapes in the Convex TypeScript boundary; generated Convex types may vary. Validation/contrast pure logic is eligible for shared compiled ReScript (TE-03); `ctx`, authorization, transactions, pointer updates, and writes stay in TypeScript (spec 01/02).

```ts
type ValidateTokensResult =
  | { valid: true; warnings: ContrastPairResult[] }               // warnings only (TE-04)
  | { valid: false; errors: TokenIssue[] };                       // whole-write rejection

type ContrastPairResult = { pair: string; ratio: number; floor: number; pass: boolean };
type TokenIssue = { path: string; code: "unknown_key" | "missing_key" | "bad_enum" |
                             "bad_number" | "bad_color" | "bad_schema_version" };

type SaveThemeDraftArgs  = { tokens: ThemeTokensV1 };             // admin; validated whole
type SaveThemeDraftResult = { draftUpdatedAt: number; warnings: ContrastPairResult[] };

type PublishThemeDraftArgs  = {};                                 // publishes persisted draft only (TE-07)
type PublishThemeDraftResult = { versionNumber: number; publishedAt: number };

type RevertThemeToVersionArgs  = { targetVersionNumber: number };
type RevertThemeToVersionResult = { versionNumber: number; revertedFromVersionId: Id<"themeVersions"> };

type DiscardThemeDraftResult = { state: "discarded"; draftUpdatedAt?: number };

type PublishedThemeFrame =
  | { state: "preset"; tokens: ThemeTokensV1 }
  | { state: "published"; versionNumber: number; tokens: ThemeTokensV1; publishedAt: number };

type ThemeVersionListItem = {
  versionNumber: number; publishedAt: number;
  revertedFromVersionId?: Id<"themeVersions">; tokens: ThemeTokensV1; isCurrent: boolean;
};
type ThemeHistoryArgs  = { cursor?: string };                     // bounded by MAX_THEME_HISTORY_ITEMS
type ThemeHistoryResult = { items: ThemeVersionListItem[]; nextCursor: string | null };
```

Typed errors: spec 03 codes (`unauthenticated`/`denied`/`account_inactive`); theme-specific `draft_missing`, `contrast_failure` (with pair list), `revert_target_is_current`, `revert_target_unknown`, `tokens_invalid` (with issues), `cursor_invalid`. Error text renders human-readable (TE-12); denials never reveal draft/publish state to non-admins (IA-07).

## State transitions and exact behavior

1. **Empty system:** no published version and no draft ⇒ public surfaces render `PRESET_TOKENS` (`state: "preset"`); editor shows the preset as the starting working copy; publish with no saved draft ⇒ `draft_missing`, zero writes.
2. **First publish:** saved draft validates ⇒ version 1 inserted, pointer set, every open client re-renders live (TE-09); `state` flips `preset → published` everywhere without refresh.
3. **Duplicate publish of identical tokens:** allowed and honest — new version number, new snapshot; no merge/dedup magic.
4. **Invalid tokens:** structurally malformed ⇒ whole-write rejection at save (and at publish if ever persisted); below contrast floors ⇒ draft saves with warnings, publish rejects with the complete failing-pair list; neither creates a version nor moves the pointer.
5. **Unauthorized:** visitor/reader/revoked/inactive principal on any admin theme operation ⇒ identical generic denial, zero writes, zero frames, no draft-existence hint.
6. **Concurrent admins:** two saves ⇒ last write wins, both learn the final `draftUpdatedAt` via the admin draft subscription; concurrent publishes serialize with strictly increasing versions (DM-10); a publish racing a revert both commit as separate ordered versions — neither corrupts history.
7. **Concurrent revert:** two reverts to different versions ⇒ two new versions in serialization order; the pointer's final value is the last committed, and history shows the full chain.
8. **Failure/timeout:** any failed theme transaction commits nothing; ambiguous publish/revert outcomes resolve by one read-back before any retry (TE-07); no automatic retry loop exists.
9. **Global pause / paused agents:** no effect whatsoever on any theme path (TE-14); editing and publishing work with all agents paused.
10. **Deletion:** no published-version delete mutation exists; discard (TE-05) removes only the optional saved draft; account-deletion effects on past publish metadata follow spec 10 (audit rows untouched, DM-14).
11. **Corrupt/foreign frame:** a client receiving a structurally invalid published frame falls back to the preset (TE-02) and converges on the next valid frame/query; it never applies a partial token set.

## Realtime subscription and pagination

- **Public published-theme subscription:** one frame per committed pointer change (publish or revert), carrying the TE-09 payload; monotonic `versionNumber` guards ordering; reconnects converge via the query; no draft content ever appears.
- **Admin draft subscription:** frames are the closed union `{ state: "empty" }` or `{ state: "saved"; draftTokens; draftUpdatedAt; draftUpdatedByHandle }`, where the handle is the saved snapshot (it remains available if the editor's current identity later resolves differently). Frames flow only to verified admins; revoked admins stop receiving them (IA-09).
- **History:** admin-only keyset pagination descending on `versionNumber`, page size ≤ `MAX_THEME_HISTORY_ITEMS`, `nextCursor: null` terminal, invalid cursors a typed error — the same keyset discipline as specs 02/05 (no offset pagination).
- Theme frames are projections, not authority: a frame never contains data the corresponding query would deny (IA-09).

## Security, privacy, accessibility, content/ToS, and cost constraints

- **Injection safety:** the token engine's output surface is exactly the fixed variable map (TE-10); tokens, preset names, and all user text are data, never markup, style rules, or instructions (IDEA invariant 2); no `eval`-shaped or template-built CSS anywhere.
- **Privacy:** no remote fonts, no third-party style/asset requests, no tracking surfaces introduced; public payloads omit publisher identity and all bookkeeping (IA-08); draft content never reaches non-admins.
- **Accessibility:** TE-04 floors, TE-11 surface rules, and TE-12 editor rules operationalize IDEA invariant 7 and PC-07; contrast math is pinned and test-locked so "readable" is a computed property, not a review opinion.
- **Content/ToS:** the preset and editor reference only app-owned sample strings; no article content, source metadata, or third-party marks are embedded in theme assets; nothing in this spec fetches or redistributes third-party content.
- **Cost:** zero model spend by construction (TE-14); preview and validation are pure local computation; subscription volume is one frame per publish/revert; history reads are bounded.

## Test plan

Local and deterministic only: synthetic tokens, fake identity doubles (spec 03), fake clock where supported, instrumented fake model/fetch counters; no live article source, production Convex project, model provider, network call, or real-browser requirement (two-observer tests in-process; spec 11 owns browser verification).

1. **Schema table (TE-01):** valid full object passes; one negative case per key/enum/domain/color rule, unknown/extra keys at each nesting level, wrong `schemaVersion`, 3/4/8-digit and named colors — each rejects whole with the mapped `TokenIssue` code.
2. **Contrast algorithm (TE-04):** hand-computed fixture pairs pin luminance/ratio/rounding; per-floor pass/fail fixtures; warning-only pairs verified non-blocking at save and blocking at publish.
3. **Preset (TE-02):** `PRESET_TOKENS` passes the full validator; fallback and engine paths emit identical variables.
4. **Validator parity (TE-03):** Node-side vs Convex-bundle-side results identical across the tables (CS-04 pattern).
5. **Draft lifecycle (TE-05):** working-copy-only edits write nothing; save persists validated tokens + honest metadata; wholesale rejection on malformed input; discard removes the optional saved draft and resets the local working copy to published/preset tokens; `draft_missing` is unambiguous before the first save; the admin draft frame distinguishes empty from saved and uses the saved handle snapshot; concurrent saves last-writer-wins.
6. **Preview isolation (TE-06):** preview interactions leave the published pointer, public frames, and a concurrent observer untouched; representative-surface checklist present; counters zero.
7. **Publish/revert (TE-07/TE-08):** version monotonicity under concurrency; every failure path (`draft_missing`, `tokens_invalid`, `contrast_failure`, `revert_target_is_current`, `revert_target_unknown`, generic denial) leaves pointer/history untouched with zero partial writes; revert creates a new version, preserves all older snapshots byte-for-byte, and leaves drafts intact; read-back discipline after simulated lost response avoids duplicate versions.
8. **Subscription/realtime (TE-09):** two observers receive publish + revert transitions live without refresh; stale frames ignored; invalid frame ⇒ preset fallback, never partial; revoked-admin draft frames stop; public frames omit `publishedBy`/draft/bookkeeping fields.
9. **Authorization sweep (TE-13):** visitor/reader/revoked-admin/inactive-admin against every mutation ⇒ identical generic denial, zero side effects; admin positives succeed.
10. **Engine/artifact (TE-10):** emitted variable snapshot has exactly the 21 fixed property names and exactly the seven `--b-step-0`..`--b-step-6` entries, with no missing or extra step property; recomputed step values match TE-10's formula over every allowed `scaleRatio`/`baseFontSizePx` pair; built artifacts contain no remote font/stylesheet reference and no user-data-built CSS.
11. **Accessibility (TE-11/TE-12):** computed floors over preset + published fixtures; keyboard pass over reading surfaces and the full editor; focus outline assertions; accent `aria-hidden`; reduced-motion suppression; readable error/warning text.
12. **Zero-call invariant (TE-14):** fake model/fetch counters zero after every test above, including a full pass with the global pause active.

## Acceptance criteria

This spec is complete when: the token schema, preset, validation pipeline, contrast algorithm/floors/warnings, draft/preview/publish/revert semantics, published payload, application engine, and accessibility rules can be implemented without guessing; every requirement above has a named deterministic test; public surfaces provably never carry draft or admin data; a published or reverted theme demonstrably reaches a second concurrent observer without refresh; and the only unresolved item is the recorded auth/bootstrap gate for real-principal admin operations — no provider, source set, hosting, spend, pacing number, font-licensing, or naming choice is selected or implied anywhere in this document.

## Dependencies and builder decisions

- `blocked-by: builder decision` — authentication approach and initial admin bootstrap (spec 03; IDEA.md): required before `saveThemeDraft`/`publishThemeDraft`/`revertThemeToVersion`/`discardThemeDraft`/history run against *real* principals. Every rule in this spec is testable now with fake identity doubles; nothing else in this spec waits on that choice.
- **No other builder decision gates this spec.** The theme system deliberately depends on none of: model provider/spend limit (zero calls by construction), article fixture/sources (preview uses app-owned sample data only), Build Break partner, hosting, numerical pacing values, or the final product name (all UI strings reference the token system, not a product name). This spec *unblocks* spec 05's `blocked-by: spec 06` item (published-theme subscription payload and token validation) once approved.
- Downstream consumers to keep coherent: spec 05 (renders published tokens; FC-14 semantics apply to theme frames), spec 02 (DM-10 lifecycle unchanged), spec 10 (any future moderation/redaction of published versions would amend there, not here).
