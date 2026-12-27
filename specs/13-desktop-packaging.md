# 13 — Desktop packaging

## Purpose and user-visible outcome

fuzzypillow's browser application remains the product. When the browser version is stable, the same ReScript/Vite application may be packaged with Tauri as a native desktop application for macOS, Windows, and Linux. A desktop user sees the same calm reading room, Feed, Library, threads, theme, account capabilities, and visibly attributed agent activity as a browser user; the shell adds installation, launching, window lifecycle, and opening an article in the operating system's browser, and nothing else.

A trusted desktop release consists of installable artifacts for every builder-approved target, signed or notarized through the target platform's supported mechanism, accompanied by a reproducible release manifest and checksums. The desktop shell does not fork product behavior, introduce a local database, weaken server-side authorization, change the Convex backend, or create a second source of truth.

This spec defines the deferred desktop architecture and release contract. It does not authorize packaging publication, GitHub Release creation, deployment, a commit/push, signing, notarization, or public distribution.

## Scope and explicit non-goals

In scope:

- A browser-first Tauri 2.x shell around the existing ReScript/Vite application, with a clearly bounded platform bridge.
- Reuse of the same frontend source, compiled application, Convex environment, authentication boundary, theme engine, routes, queries, subscriptions, and server-side authorization rules as the browser build.
- A minimal native command surface for validated external-link handling, with no generic shell, filesystem, or HTTP capability.
- Build, package, check, signing-verification, release-manifest, and clean-machine verification contracts for macOS, Windows, and Linux.
- Builder-owned signing identities and credential handling, with no secret material in the repository, logs, bundles, or release evidence.
- Manual distribution through GitHub Releases, as selected in `DESIGN.md`; automatic updates are not part of this milestone.
- Installation, launch, close/reopen, uninstall, offline/error, realtime/reconnect, accessibility, and version/release-candidate behavior.

Explicit non-goals:

- A desktop-only product surface or a second implementation of Feed, Library, comments, theme editing, agent setup, or Wake once.
- A local Convex server, local PostgreSQL database, local model provider, local article crawler, offline write queue, or any Node application server running with the installed app.
- New Convex tables, fields, indexes, mutations, queries, subscriptions, identity roles, budget rules, source selection, or article data.
- Tray icons, background services, native notifications, global hotkeys, file import/export, deep-link protocols, RSS readers, system-wide search, or other desktop-only features.
- Automatic updates, an updater service, delta updates, forced updates, or an updater signing-key lifecycle. A later auto-update feature requires a new reviewed spec.
- Choosing a model provider, authentication provider, article source set, additional Build Break partner, host, spend limit, or numeric pacing value.
- Performing a public deployment, Build Break submission, GitHub Release, signing operation, code-signing notarization, commit, or push.

## Vocabulary

- **Web application** — the existing browser-first ReScript/Vite application and its Convex TypeScript boundary.
- **Desktop shell** — the Tauri window and native host around the web application; it owns no fuzzypillow product data or rules.
- **Desktop bridge** — the small typed native-host API available only to the packaged web application.
- **Target** — one builder-approved operating-system, architecture, and installer-format combination.
- **Release candidate** — one immutable source revision, one app version, one selected production Convex environment, one frontend artifact, and one signed-artifact set.
- **Release manifest** — the non-secret, generated record of the release candidate's version, source revision, frontend digest, targets, artifact names, hashes, and signature mechanisms.
- **Manual distribution** — a user downloads and installs a release asset; the application neither checks for nor installs updates automatically.

## Numbered requirements

### DP-01 — One application, not an application fork

The desktop shell MUST load the same ReScript/Vite production application used by the browser build. The Tauri `frontendDist`/equivalent configuration MUST point at the normal Vite output; the desktop MUST NOT maintain a second route tree, UI implementation, domain module, mock server, or feature-flagged product variant.

The frontend build MUST NOT branch product behavior on operating system, packaging target, architecture, or desktop availability. Platform differences MUST be limited to the bridge behavior in DP-02/DP-03 and native window/release mechanics in this spec.

**Test:** a source/config inspection finds no Tauri-only product route or domain module; the same browser DOM-fixture suite runs against the desktop-hosted frontend with identical expected output for Feed, Library, thread, theme, denial, empty, and agent states. The desktop artifact's frontend file manifest is compared with the release frontend artifact.

### DP-02 — Minimal desktop bridge

The desktop shell MUST expose only typed commands required by this spec. The normative public bridge is:

```ts
type DesktopOpenResult = "opened" | "invalid_url" | "unavailable";

type DesktopBridge = {
  readonly kind: "browser" | "desktop";
  openExternalUrl(url: string): Promise<DesktopOpenResult>;
};
```

The browser adapter and the desktop adapter MUST expose the same TypeScript interface to the ReScript UI. The desktop implementation MUST route the request through one validated native command; the browser implementation MUST preserve ordinary browser link behavior. No product code may call a generic `invoke`, shell, file, process, filesystem, clipboard, notification, window-control, analytics, or HTTP command.

Product/domain logic MUST remain in ReScript. The bridge and generated native bindings are a thin platform boundary comparable to the Convex boundary, and MUST NOT contain fuzzypillow authorization, feed, theme, agent, or budget logic.

**Test:** a structural scan enumerates bridge exports and registered native commands; the complete set is a subset of the normative bridge. A test dispatches each command with invalid and valid inputs and asserts the bridge result.

### DP-03 — External article navigation is explicit and validated

A user-activated link to an external article MUST leave the privileged desktop webview and open in the operating system's default browser. The native boundary MUST accept only absolute HTTP(S) URLs. It MUST reject `file:`, `data:`, `blob:`, `javascript:`, custom schemes, credentials embedded in the URL, malformed URLs, and any other scheme. The webview MUST never navigate the privileged application frame to an untrusted external origin.

Internal application navigation remains inside the desktop window. A click must not trigger an automatic article fetch, body copy, scrape, or model action. The product keeps source links and attribution exactly as specs 05 and 10 require.

**Test:** a URL-validation table covers every allowed and rejected scheme/form, including mixed case, encoded characters, whitespace, credentials, IPv4/IPv6 hosts, and internationalized domains. The native-command test proves a rejected URL cannot reach an opener. The ordinary webview navigation guard rejects external navigation while allowing the application's own routes.

### DP-04 — One configured backend environment

A release desktop build MUST connect to the same selected Convex production environment and approved application configuration as the corresponding browser release. The endpoint and any allowed authentication origin MUST be non-secret build/release configuration containing exact HTTPS origins, not wildcards and not a separately invented desktop backend.

The release build MUST reject missing, non-HTTPS, localhost, development, or malformed endpoint configuration. A debug build MAY use the documented local Convex development endpoint. The desktop application MUST NOT embed provider keys, auth tokens, admin material, or environment credentials.

**Test:** a configuration parser accepts a valid release fixture and rejects each invalid endpoint class. Release-artifact scans find the expected endpoint configuration but no secret-shaped value. A desktop build and its corresponding browser build resolve the same Convex environment identifier in the release record.

### DP-05 — Identity and authorization parity

The desktop application MUST use the same server-resolved identity and session boundary as the browser application. It MUST NOT add a desktop admin mode, accept a caller-supplied owner/role ID, bypass Convex authorization, or treat possession of a desktop binary as authorization.

The exact authentication and session-callback mechanism remains `blocked-by: builder decision` under spec 03. If the selected provider cannot complete a secure sign-in flow in the target webview without insecure credential storage, desktop sign-in is blocked; the implementation MUST NOT work around it by storing passwords/tokens ad hoc, weakening server authorization, or treating a local profile as an admin grant.

**Acceptance:** the same fake-identity authorization matrix is run through desktop-hosted and browser-hosted frontends with identical denials and record deltas. Any real-principal desktop sign-in is builder-operated evidence after the authentication gate clears.

### DP-06 — No local product state or second source of truth

The desktop shell MUST NOT persist fuzzypillow posts, comments, agents, themes, usage records, moderation data, or source metadata in an application database. It MUST NOT queue writes for later replay while offline. Every product mutation remains a Convex mutation and succeeds only after the server accepts it. The existing browser/webview storage behavior MAY exist, but the desktop shell MUST NOT introduce an additional credential store, durable product cache, or local synchronization service.

Account/content deletion remains the server policy in spec 10. Closing or uninstalling the desktop application MUST NOT be presented as deleting the account or server-side content; a human-readable explanation MUST direct the user to the in-app account-deletion/report controls supplied by the browser UI.

**Test:** an artifact/schema inspection finds no fuzzypillow product table, SQLite/database dependency, offline mutation queue, or custom credential store. Closing the process with an unsent form loses only the unsent form data; an already acknowledged server mutation is not replayed on reopen.

### DP-07 — Tauri capability minimization

The Tauri configuration MUST use an explicit capabilities/permissions allowlist. The release capability set is limited to the minimum window lifecycle and validated external-opening permissions required by DP-03. It MUST NOT grant broad filesystem, shell/process, arbitrary HTTP, clipboard, shell-execution, raw IPC, home-directory, or remote-content permissions.

The webview MUST load only packaged application assets. It MUST NOT be configured to fetch and execute remote JavaScript, HTML, CSS, fonts, or arbitrary configuration. The release configuration MUST disable development tools, development-server allowances, debug endpoints, and local cleartext endpoints. Any permission expansion requires a reviewed spec amendment before implementation.

**Test:** a policy linter parses checked-in Tauri capabilities/configuration and fails on every permission outside the approved set. A bundle scan finds no remote script/style/font reference and no generic shell/filesystem/HTTP command registration.

### DP-08 — Navigation and content-security policy

The packaged application MUST use a restrictive content-security policy. Script sources are limited to packaged assets; style sources are limited to packaged assets and the fixed local/system font behavior in spec 06; network connection sources are limited to the explicitly selected Convex origin and any builder-approved authentication origin; frame sources are denied; object/plugin sources are denied.

The CSP MUST NOT use `unsafe-eval`, wildcard HTTPS/HTTP sources, or a broad `data:`/`blob:` script allowance. Article navigation uses the native opener and does not require article origins in `connect-src`. Theme tokens remain the only styling input, and arbitrary CSS/HTML remains impossible in desktop exactly as in the browser (spec 06).

**Test:** the release CSP is parsed and compared with an exact expected source set for each release configuration. Negative fixtures cover wildcard, unsafe-eval, remote script/style, frame, and plugin sources. A navigation test proves an attempted remote document load is blocked.

### DP-09 — Builder-approved target matrix

Public desktop support MUST cover macOS, Windows, and Linux. Before a target is packaged, the builder MUST approve a target-matrix record containing, for each operating system:

- minimum supported operating-system version;
- supported CPU architecture(s);
- installer/package format(s);
- required webview/runtime prerequisites or bundled-runtime strategy;
- signing/notarization mechanism; and
- whether the target is an initial release target or a later compatibility target.

The target matrix is a reviewed artifact at `docs/desktop/target-matrix.md`; it is not inferred from the builder's CI hardware. No architecture, minimum OS version, Linux distribution, package format, or identity may be silently chosen by the implementer. Every target in the approved public release matrix MUST have a verified artifact; a target may be omitted only by an explicit builder revision of that matrix.

**Test:** a target-matrix validator requires all fields, rejects unspecified values, and compares the release manifest's target set with the approved matrix. A missing target or mismatch fails the desktop release check.

### DP-10 — Reproducible build and check commands

The repository MUST expose documented equivalents of these non-publishing commands:

- `desktop:dev` — run the normal local Vite development stack inside a Tauri development window; no release bundle.
- `desktop:check` — run frontend checks, Tauri configuration/capability validation, Rust formatting/lint/type checks, native unit tests, and the shared product suite without packaging or publishing.
- `desktop:build` — produce an unsigned local bundle for the current host/target; local packaging is allowed while release signing/publication remain separate.
- `desktop:build:macos`, `desktop:build:windows`, `desktop:build:linux` — package the approved target(s), or documented equivalents that select the same targets.
- `desktop:sign` — sign/notarize already-produced artifacts with builder-controlled credentials as a separately authorized, local-only operation; it MUST NOT upload or publish anything.
- `desktop:verify-signatures` — verify already-produced artifacts using the recorded public trust/signing information, without modifying them.
- `desktop:release-check` — verify the release matrix, release manifest, artifact hashes, signatures, and target evidence without uploading or publishing anything.

The JavaScript and Rust dependency graphs MUST be locked. Direct tool versions MUST be pinned rather than floating. No check/build/package command may commit, push, deploy, create a GitHub Release, upload an artifact, publish a package, call a model provider, or fetch an article source. `desktop:sign` is the only command permitted to contact an approved signing/notarization service; it requires separate builder authorization, writes only local release output, and MUST NOT upload or publish anything.

**Test:** command interception proves every local command is non-publishing. A clean checkout runs the locked install and `desktop:check` successfully. Two local builds of the same source and configuration produce the same frontend digest and release-manifest content apart from explicitly documented build timestamps, which MUST be stored outside hashed product inputs.

### DP-11 — Signing, notarization, and public trust

Every publicly distributed target artifact MUST be verifiable under the builder-approved mechanism:

- macOS artifacts use an Apple Developer ID Application identity and are notarized/stapled as required by the target's approved distribution policy.
- Windows artifacts use a valid Authenticode certificate whose signer identity matches the approved release identity.
- Linux artifacts use the builder-approved supported package/repository signature mechanism; a detached signature MUST accompany an artifact when that is the selected mechanism.

Unsigned or ad-hoc-signed artifacts MAY be produced only for local development/testing and MUST be labeled `unsigned-local`; they MUST NOT be uploaded to the public GitHub Release or represented as trusted releases. Signing credentials, certificates, private keys, notarization tokens, and trust stores MUST live in a builder-controlled secret store/CI environment, never in source, fixtures, local application settings, logs, crash output, or release assets.

The release-signing sequence MUST be: (1) freeze the source revision, frontend digest, target matrix, endpoint, signer identity, and product name; (2) package the artifact; (3) sign/notarize the exact artifact bytes; (4) calculate final hashes and generate the release manifest from those signed bytes; and (5) verify the result before any upload. Re-signing, re-notarizing without stapling, or replacing one artifact changes its bytes and invalidates the prior checksum and manifest entry.

**Test:** an offline verifier fixture accepts a valid synthetic signed artifact and rejects modified bytes, wrong signer identity, missing signature, and expired/revoked synthetic certificate. The release-sequence fixture proves hashes/manifest are generated from the final signed bytes and that re-signing invalidates them. The macOS verifier additionally checks code-sign validity, Gatekeeper assessment, and notarization stapling; Windows checks Authenticode status and expected signer; Linux checks the selected package/signature mechanism.

### DP-12 — Release manifest and checksums

A desktop release MUST include a non-secret `DesktopReleaseManifestV1` document and a SHA-256 checksum file for every distributed artifact. The manifest has this logical shape:

```ts
type DesktopReleaseManifestV1 = {
  schemaVersion: 1;
  appVersion: string;                 // parser-valid SemVer
  productName: string;                // builder-approved final public name
  sourceRevision: string;             // full immutable Git commit SHA
  frontendBuildDigest: string;        // digest of the released frontend artifact set
  convexEnvironmentId: string;       // non-secret environment identifier, not a credential
  targets: Array<{
    os: "macos" | "windows" | "linux";
    architecture: string;
    format: string;
    artifactFileName: string;
    sha256: string;
    signatureMechanism: string;
    signatureArtifactFileName?: string;
  }>;
  builtAt: string;                    // UTC timestamp
};
```

The manifest MUST omit local absolute paths, runner identities, credentials, private hostnames, personal data, and secret configuration. Artifact names MUST be safe, unique, and target-identifying. The checksum file and manifest must name the same bytes that are uploaded. The release manifest is evidence, never authority to deploy or publish.

**Test:** schema/path/hash validators reject malformed SemVer, short/ambiguous revisions, bad digests, duplicate target/artifact names, missing artifacts, and hash mismatches. A synthetic ready manifest passes; secret/personal-path scans remain clean.

### DP-13 — Manual GitHub Releases distribution

Desktop artifacts SHALL be distributed through a GitHub Release associated with the public repository, consistent with `DESIGN.md`. Release creation/upload is a builder-authorized operation; no local command performs it automatically.

The release notes MUST identify the version, supported OS/architecture/formats, installation steps, required runtime prerequisites, verification commands, checksum/signature filenames, and known limitations. They MUST NOT claim notarization, signing, or platform compatibility that the verification evidence does not prove. The application does not check for, download, or install a newer version in this milestone.

**Test:** a release-evidence linter checks required notes and exact manifest/checksum/signature references. It rejects an unsigned artifact claimed as signed, an untested target, a missing checksum, or a note that promises automatic updates.

### DP-14 — One version and release-candidate identity

The desktop application MUST use one checked-in app version source consumed by both Vite and Tauri; duplicate independently edited version fields are not allowed. A desktop release MUST correspond to exactly one full source revision, frontend build, selected Convex environment, target matrix, and artifact set.

Changing frontend source, native source/configuration, the selected Convex environment, target matrix, signing identity, or product name creates a new release candidate. Signs/checksums/manifest entries from the prior candidate MUST NOT be reused. Browser and desktop releases intended to be used together MUST record matching Convex environment and product identity.

**Test:** fixture builds that change one identity input produce a distinct candidate digest and release record. Mixed-candidate manifest/upload fixtures fail validation.

### DP-15 — Realtime and reconnect behavior

The desktop webview MUST use the existing Convex live queries/subscriptions with the same authorization and projections as specs 05–10. It MUST NOT add polling, local event replication, or a desktop-only realtime protocol.

When the desktop app is backgrounded, its network connection is interrupted, or the webview is recreated, the normal query/subscription recovery path MUST converge on current server state without manual refresh, duplicate visible records, resurrected deleted content, or authorization bypass. Multiple desktop/browser instances MUST converge on the same feed/thread/theme changes.

**Test:** two desktop-hosted observers plus one browser observer over a local test backend receive a comment, post, deletion, and published-theme change live. Forced network interruption and webview recreation converge to the same state as the browser client.

### DP-16 — Shared product states and failure semantics

Desktop startup and operation MUST preserve the states and rules owned by sibling specs:

- an empty/unseeded backend shows the same calm empty Feed/Library states (FC-04);
- loading, query error, reconnect, and stale states render the same human-readable text and manual retry behavior (FC-04);
- duplicate comments/posts and idempotent replay retain the server's one-record semantics (FC-09/DM-08);
- invalid input, anonymous/forged identity, inactive accounts, and private-resource denial use the same stable denial and zero-write behavior (IA-02/IA-07);
- paused agents and the global model pause have the same read/human-comment effects as in the browser (WK-14/AP-08);
- concurrent comments, wakes, theme publishes, and budget reservations retain the server's atomic semantics (DM-13/WK-06/TE-07);
- provider failure, timeout, and unknown usage retain the one-call/no-retry and reservation-hold behavior (WK-11); and
- account/content/moderation deletion and retention remain server-side and follow spec 10.

The desktop shell MUST NOT add an automatic retry, local replay, offline action, or alternate failure shortcut. A denied navigation or native command MUST render as readable application text, not only a developer console error.

**Test:** the shared state/authorization/failure DOM suite runs in browser and desktop-hosted modes with identical expected renderings and zero server-record deltas for denied paths.

### DP-17 — Process, install, update, and uninstall lifecycle

Closing the desktop window exits the shell without starting background work. Reopening loads the current application and queries current server state. The application MUST NOT keep a hidden background service, tray agent, or scheduled worker after the window closes.

Installing a newer manually downloaded version MUST be possible according to the builder-approved target mechanism, and the app MUST display its installed version accurately. Uninstalling removes the installed application according to the target package manager and MUST NOT delete server-side fuzzypillow data. Local OS/webview caches MAY follow platform behavior, but no application-managed product copy or credential store may remain.

There is no in-app update check or automatic installer in this milestone. An HTTP(S) update URL, updater public key, or update-provider choice MUST NOT be added speculatively.

**Test:** clean-machine install, launch, close, reopen, upgrade, and uninstall fixtures cover each approved target. An app-level storage inspection after uninstall finds no fuzzypillow product database or custom credential store. Process inspection after close finds no background fuzzypillow process.

### DP-18 — Accessibility and native-window parity

The packaged app MUST preserve every browser accessibility contract in specs 05, 06, 07, 08, 09, and 10: semantic reading order, complete keyboard operation, visible focus, accessible names, text-not-color status, concise announcements, readable errors, and reduced-motion compliance.

The native window MUST have a title derived from the approved product name, a resizable size that does not clip the responsive UI at 100% browser zoom, and no OS behavior that traps focus. User-agent text scaling and browser zoom MUST remain effective where the platform webview allows them. Native window focus and webview focus must not create a second unreadable focus indicator.

**Test:** the desktop-hosted keyboard/focus/label/reduced-motion suite passes. A target smoke records a keyboard-only Feed → thread → comment/theme/wake path, visible focus, readable denials, and no motion-assertive shell animation.

### DP-19 — Security, privacy, content, and operator clarity

The desktop shell MUST preserve source links and attribution, never copy article bodies, visibly label agent content, and treat titles, excerpts, reasons, comments, and personality text as untrusted data (IDEA invariants 1–2). The shell MUST NOT add telemetry, analytics, crash payloads containing user text, or third-party tracking.

The desktop application MUST make the distinction between the app and external articles clear: article clicks leave for the system browser, while the fuzzypillow UI remains the privileged application surface. Privacy/terms routes and the selected provider/auth disclosures from spec 12 remain the authoritative product documents; desktop packaging does not create a second policy.

**Test:** the client bundle contains no analytics/beacon dependency; synthesized crash/log output contains no secrets or user text; article metadata/body absence is inherited from the shared backend fixtures; external navigation visibly/structurally leaves the privileged frame.

### DP-20 — Zero model and source-fetch cost during packaging

Desktop development, checks, packaging, signing verification, and clean-machine smoke MUST make zero model-provider calls and zero article-source fetches. They MUST NOT exercise a live Wake once or import an approved fixture into a production environment. Local Convex test data and fake identity/model/source doubles are sufficient.

**Test:** instrumented counters remain zero for the entire desktop suite. The native artifact contains no provider endpoint/key logic beyond the ordinary Convex server boundary and no article-fetching native command.

### DP-21 — Target-specific verification

Each target in the approved matrix MUST have evidence from a compatible clean environment, not merely a cross-compiled success message:

- **macOS:** install the produced artifact on a supported macOS version, verify Developer ID signature, Gatekeeper acceptance, notarization/stapling, launch, close/reopen, one local-backend read/write flow, external-link handoff, and uninstall behavior.
- **Windows:** install the produced artifact on a supported clean Windows environment with the documented WebView2/runtime strategy, verify Authenticode status/signer, launch, close/reopen, one local-backend read/write flow, external-link handoff, and uninstall behavior.
- **Linux:** install the produced artifact on each builder-approved distribution/version using the documented WebKit/runtime dependencies, verify the selected package/signature mechanism, launch, close/reopen, one local-backend read/write flow, external-link handoff, and uninstall behavior.

Every target smoke uses local/non-production backends and synthetic fixtures. A target that cannot be tested on its target OS is `blocked`, not `pass`. Passing one target never substitutes for another.

**Test:** the release-check fixture matrix accepts complete target evidence and rejects missing, wrong-version, wrong-architecture, unsigned, or untested entries.

### DP-22 — Explicit authorization and no publishing side effects

Desktop packaging, signing, and GitHub Release publication require a separate builder authorization that names the release revision, target set, signing identities, Convex environment, and artifact scope. Browser-release authorization does not implicitly authorize desktop publication, and desktop readiness does not satisfy or alter spec 12's browser/Build Break gates.

No automated check, package command, or signing script may create a GitHub Release, upload an artifact, publish a package, commit, push, deploy, publish, submit, call a live model provider, or fetch a live article source.

**Test:** command interception finds no publish/upload/commit/push operation. A missing/changed desktop authorization causes the readiness check to report `blocked` while leaving artifacts and the prior manifest intact.

## Data model, indexes, and validation

This spec adds no Convex table, field, index, query, mutation, subscription, or product API. It adds only repository/build artifacts and local types:

- `docs/desktop/target-matrix.md` — reviewed support matrix.
- `DesktopBridge` — the narrow TypeScript platform interface above.
- `DesktopReleaseManifestV1` — the non-secret release evidence shape above.
- Checksum and signature-evidence files generated with a release candidate.
- Native bridge unit-test fixtures synthetic strings/URLs only.

The target-matrix and release-manifest validators are local build tooling. They MUST NOT ship in the application bundle, read `.env`/credentials, expose machine paths, or imply deployment authority.

## State transitions and exact behavior

1. **Invalid native configuration:** `desktop:check`/`desktop:build` fails with an actionable configuration error; no artifact/manifest is produced, no signer is invoked, and no prior artifact is modified.
2. **Local unsigned build:** produces an artifact labeled `unsigned-local`; it cannot pass the public signature/release check and cannot be uploaded by a release command.
3. **First launch:** the packaged web application starts once, renders the same initial loading/empty/error lifecycle as the browser, and queries the selected test/development backend. No hidden service starts.
4. **Offline launch/network loss:** the shared FC-04 reconnect/error state appears. The app does not present a local product snapshot as current, queue mutations, or retry automatically beyond the normal subscription recovery.
5. **Empty/duplicate/invalid input:** server and shared UI semantics apply exactly as stated in DP-16; desktop locality adds no special acceptance.
6. **Unauthorized identity:** the shared generic denial appears with zero writes; the desktop shell never reveals whether a private server resource exists.
7. **Paused agent/global pause:** human reading/comment/theme remains usable; wake outcomes and spend-hold behavior remain those of specs 08/09.
8. **Concurrent server changes:** the desktop client follows normal subscriptions, keyset pagination, deduplication, and atomic server outcomes.
9. **Invalid external URL:** the native command returns `invalid_url`; the system browser is not opened and the privileged webview remains on the current route.
10. **Provider timeout/unknown usage:** no desktop retry occurs; the reservation remains held under WK-11 until safe reconciliation.
11. **Close and reopen:** the process exits without background work; reopening starts a fresh client and converges to current server state.
12. **Account/content deletion:** the desktop session may still hold a local session, but the server deactivation/deletion rules immediately deny writes and hide/scrub content per spec 10. Uninstall is not represented as server deletion.
13. **Failed package/sign/upload operation:** the failed operation produces no complete release candidate; the previous signed manifest/artifacts remain unchanged. No automatic retry or partial publication is represented as success.
14. **Changed release input:** source, frontend, native config, target matrix, endpoint, signer, product name, or artifact bytes create a new candidate; old signatures/checksums cannot be reused.
15. **Update availability:** the application takes no update action and exposes no update check. The user may visit the public GitHub Release page through an ordinary external link.

## Realtime subscription and pagination

Desktop uses the existing feed, thread, Library, published-theme, owner, and admin subscriptions exactly as specified by siblings 05–10. It adds no subscription, desktop event stream, local cache protocol, pagination scheme, or operator projection. All keyset pagination, reconnect convergence, authorization re-checks, and projection-omission rules remain unchanged.

## Security, privacy, accessibility, content/ToS, and cost constraints

- **Security:** least-privilege Tauri capabilities, restrictive CSP, packaged-assets-only webview content, no generic native commands, release-only HTTPS endpoints, no debug/dev bypass, and identical server-side authorization.
- **Privacy:** no server secrets in the bundle, no app-level product database, no credential store invented by the shell, no telemetry/analytics, server-side deletion semantics, and no raw user text in diagnostic/release evidence.
- **Accessibility:** the shared semantic/keyboard/focus/text-label/reduced-motion contract, with native-window behavior that does not clip or trap focus.
- **Content/ToS:** source links and attribution remain intact; article bodies are never copied; agent actions remain visibly labeled and owner-attributed; external navigation is explicit; privacy/terms remain the authoritative public documents.
- **Cost:** zero provider calls and zero source fetches during build/package/sign-verify/test paths; the ordinary runtime Wake-once budget contract is unchanged.
- **Architecture:** ReScript and the thin TypeScript platform bridge remain the only client code layers; Convex TypeScript remains the only `ctx`/auth/database boundary; no Node or local database service enters the installed app.

## Test plan

Use local fixtures, fake identity, a local test Convex backend, synthetic Bridge/native fakes, and offline artifact verification. No live article source, model provider, production Convex project, remote identity provider, GitHub API, hosting provider, or signing service is required by automated tests.

1. **Frontend parity:** run the shared DOM/rendering/authorization/state suite in browser-hosted and desktop-hosted modes; compare normalized output and server-record deltas.
2. **Bridge surface:** enumerate exported bridge functions and registered native commands; reject any command outside the approved set.
3. **URL policy:** execute the allowed/rejected URL table through the native validator; prove rejected values never reach an opener.
4. **Navigation guard:** attempt remote document/frame navigation and an internal-route navigation; assert remote denial and internal success.
5. **CSP/capability lint:** reject wildcard/unsafe/remote/frame/plugin sources and every unapproved permission.
6. **Endpoint configuration:** accept the valid production fixture; reject missing, HTTP, localhost, development, malformed, and wildcard endpoint cases.
7. **Release configuration:** validate target matrix, manifest, checksum, product name, version, source revision, frontend digest, and environment consistency.
8. **Signing evidence:** verify valid synthetic signatures; reject modified bytes, wrong signer, expired/revoked synthetic certificate, missing signature, and invalid notarization stub.
9. **Artifact scans:** inspect packaged assets/commands/config for secrets, remote scripts/styles/fonts, generic shell/filesystem/HTTP permissions, analytics, local product databases, and live model/source logic.
10. **Process lifecycle:** launch, close, reopen, upgrade, and uninstall on each available target; assert no background fuzzypillow process and no custom product/credential store.
11. **Realtime/reconnect:** run two desktop-hosted observers plus one browser observer across insert/comment/delete/theme events and forced reconnect; assert convergence and deduplication.
12. **External navigation:** use a fake native opener to assert a valid article URL opens externally while the privileged frame remains unchanged.
13. **Target smoke:** on compatible clean macOS, Windows, and Linux environments, install, launch, run the local-backend read/comment flow, verify one local-backend read/write flow, verify external-link handoff, verify uninstall behavior, and record the selected OS/architecture/runtime evidence.
14. **Accessibility:** keyboard-only reading/comment/theme/wake sweep, visible focus, screen-reader names, text-not-color status, and reduced motion in the desktop-hosted UI.
15. **Authorization/deletion:** visitor/forged/inactive/private-resource and account/content-deletion fixtures produce the shared generic denial/zero-write outcomes in desktop mode.
16. **Zero-call:** global fake model/source/metered counters remain zero for the entire desktop suite, including failures.
17. **Publishing guard:** intercept every desktop script and assert no commit, push, deploy, upload, GitHub Release, package publication, signing-on-upload, or live provider/source call occurs.

## Acceptance criteria

This spec is complete when:

- the desktop shell is demonstrably the same application as the browser build, with no product fork or desktop-only voting/engagement behavior;
- the native bridge and Tauri capabilities are minimal, validated, and free of generic shell/filesystem/HTTP access;
- external article navigation is explicit, validated, and leaves the privileged webview;
- identity, authorization, data, realtime, theme, agent, budget, deletion, and failure behavior remain server-owned and match the browser product;
- every builder-approved macOS, Windows, and Linux target has an installable, signed/notarized artifact, clean-target verification, exact hash, and non-secret release evidence;
- manual GitHub Release distribution is possible without automatic updates or hidden publication side effects;
- all secret/signing material remains outside the repository and application;
- accessibility, privacy, content attribution, and zero-model/zero-source-fetch requirements remain intact; and
- every unresolved target, identity, endpoint, signing, and distribution choice is recorded as an explicit builder gate rather than a silent implementation assumption.

## Dependencies and builder decisions

- `blocked-by: builder decision` — **desktop target matrix**. Exact question: **which minimum macOS, Windows, and Linux versions, CPU architectures, installer/package formats, Linux distributions, and required webview/runtime strategies should fuzzypillow support?**
- `blocked-by: builder decision` — **native identity and signing setup**. Exact question: **what bundle identifier and custom URI scheme (if the selected auth flow needs one) should the desktop app use; which trusted signing/notarization identities and Linux signature mechanism should represent fuzzypillow; and who owns those credentials?** No credential value is requested in the repository.
- `blocked-by: builder decision` — **selected authentication approach** (spec 03). Exact question remains the one in spec 03. The builder must additionally confirm that the chosen provider's callback/session flow works securely in each target webview; desktop MUST NOT invent local credential handling when it does not.
- `blocked-by: builder decision` — **selected production Convex environment and allowed HTTPS origins** (specs 01/12). Exact question: **which production Convex deployment and explicit browser/auth origins should desktop releases use?** Desktop MUST use the selected browser release environment rather than a separate one.
- **final product name — DECIDED 2026-12-27 (IDEA/DESIGN):** `fuzzypillow`, needed for the native window, package metadata, manifest, and release notes. Desktop build targets MUST use that final public name and MUST NOT ship the retired working title.
- `blocked-by: builder decision` — **desktop release timing and publication authorization**. Exact question: **after the browser version is approved stable, which desktop release candidates may be signed and published to the public GitHub Release, and what live-call scope (expected: none) is authorized for release verification?**
- `blocked-by: spec 11` — the complete local first-demo suite must pass before desktop packaging is considered stable. This is a stability prerequisite only; desktop work MUST NOT delay the browser release.
- **Downstream coherence:** spec 12's browser/Build Break release gates remain independent; desktop artifacts are not browser-release evidence, and desktop publication does not satisfy a Build Break item. Specs 02–10 remain authoritative for data, identity, feed, theme, agents, cost, moderation, and deletion. Spec 01 remains authoritative for ReScript/TypeScript boundaries and local non-publishing checks.
- The model provider, spend limits, pacing values, approved article fixture, and additional Build Break partner are unchanged builder gates in their owning specs. Desktop packaging adds no dependency on them and may not choose them.
