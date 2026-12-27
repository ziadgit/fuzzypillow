# 01 — Stack and project foundation

## Purpose and user-visible outcome

Establish the smallest local, browser-first project foundation for fuzzypillow: a ReScript browser UI build, a thin TypeScript Convex boundary, a repeatable local verification path, and evidence that compiled ReScript can be imported by a Convex TypeScript function. This is a developer-facing foundation; it does not yet implement the reading-room features or contact any deployed service.

## Scope

- ReScript and Vite browser application foundation.
- Convex TypeScript function directory and local type/bundle verification.
- A deliberately small ReScript-to-Convex import proof.
- Reproducible package/build/test scripts and generated-output policy.
- Local-only verification; no deployment or Convex production configuration.

## Explicit non-goals

- Implementing product tables, feed, comments, theme editor, import, agents, authentication, or public APIs. Those are specified in their own documents.
- Choosing or configuring authentication/admin bootstrap, a model provider, provider secrets/pricing/spend cap, article sources, the additional Build Break partner, hosting, or numerical pacing values.
- Connecting to live Convex, article sources, model providers, or other production services.
- Tauri, desktop packaging, a separate HTTP service, or a Node server in the shipped browser application.
- Committing, pushing, deploying, publishing, or submitting the project.

## Architecture and repository layout

The implementation MUST keep the source boundary legible and one-directional:

```text
src/                 Browser UI and ReScript product/domain modules
src/Rescript/         ReScript source modules (or the repository's consistent ReScript casing)
convex/               Thin TypeScript Convex functions and schema, added by later specs
rescript.json         ReScript compiler configuration
vite.config.*         Browser build configuration
package.json          Declared scripts and toolchain metadata
```

The implementation MAY adjust directory casing to match the selected ReScript tooling, but MUST document the final mapping and keep generated JavaScript out of hand-maintained source directories. ReScript owns UI and pure/domain logic. Convex TypeScript owns Convex `ctx`, database, argument-validation, authorization, and external-call boundaries. Convex functions MUST NOT grow into a second product-logic layer; pure logic belongs in ReScript where practical. ReScript output may be consumed by browser code and by the narrow Convex proof, but Convex-generated code and `ctx` objects MUST NOT be passed into ReScript.

Use one declared package manager and check in its lockfile. Record the supported Node runtime range in package metadata and the exact local runtime in a version file when required by the chosen toolchain. Do not silently mix package managers or lockfiles. Tool versions MUST be reproducible from the manifest and lockfile; do not use floating dependency versions for direct dependencies.

## Requirements

### SF-01 — Browser-first ReScript build

The project MUST compile ReScript source and serve/build a browser UI through Vite. The production artifact MUST be static browser output; starting or using the app MUST NOT require a Node application server at runtime.

**Acceptance:** the documented clean-checkout commands install locked dependencies, compile ReScript, start the local browser development server, and produce a static production build. The built entry point loads in a browser without starting a backend server process.

### SF-02 — Thin Convex TypeScript boundary

Convex entry points MUST remain TypeScript modules and be the only layer that handles Convex `ctx`, argument validation, database operations, and server authorization. Shared pure logic can be imported from compiled ReScript modules. This foundation MUST NOT add unauthenticated write mutations as placeholders; the ReScript import proof is read-only and deterministic.

**Acceptance:** local Convex type and bundle checks pass for the proof function, and inspection shows the proof does not expose a write mutation, secret, or production endpoint.

### SF-03 — Compiled ReScript import proof

Add one minimal pure ReScript module with a deterministic exported function and one thin Convex TypeScript function that imports and invokes the compiled output. Keep the function behavior trivial and side-effect-free. The proof MUST use the actual generated module output and configured compiler/bundler path—not a handwritten JavaScript substitute, ambient declaration alone, or a mocked import.

**Acceptance:** the ReScript compiler emits the module; the Convex local type/bundle check resolves and bundles that emitted module; a local test or deterministic invocation verifies the expected output. No deployment or live Convex call is used. Document the import path and the exact command that proves it.

### SF-04 — Explicit build and check commands

Expose named package scripts for at least:

- `dev` — local Vite browser development server;
- `build:rescript` — ReScript compilation;
- `build` — compile ReScript and produce the Vite production build;
- `check:rescript` — ReScript type/build check without serving;
- `check:convex` — local Convex TypeScript type/bundle check, including the import proof;
- `test` — local deterministic tests;
- `check` — run all applicable local checks without deployment.

The final script names MAY follow tool constraints, but the project MUST provide documented equivalents and CI/local use MUST call the same underlying checks. A clean-checkout verification MUST run from the lockfile and MUST fail on a ReScript compile error, TypeScript error, failed import proof, or failed test.

**Acceptance:** README or a project developer guide documents prerequisites, install, dev, build, test, check, and Convex local-check commands. Running the aggregate check does not contact a live article source, model provider, deployed Convex project, or hosting provider.

### SF-05 — Generated output and secrets policy

Compiler output, Vite build output, local Convex state, caches, and local environment files MUST be classified explicitly as generated/local and excluded from version control where appropriate. Hand-authored ReScript, TypeScript, configuration, tests, and lockfiles MUST remain reviewable. Secret values MUST NOT be committed, embedded in browser bundles, printed by build/test commands, or included in fixtures.

Do not read or require `.env`, `.env.local`, credentials, or deployment secrets for this foundation. If later local configuration is needed, provide a checked-in example containing placeholders only and keep actual values ignored; this foundation itself MUST run without provider or deployment secrets.

**Acceptance:** ignore rules cover generated/local artifacts without hiding source or lockfiles; a clean build regenerates required output; repository inspection and browser artifact inspection find no credentials or server secret values.

### SF-06 — No deployment side effects

All foundation commands MUST be local and non-publishing. Convex configuration MUST support local checks without selecting a production deployment. No script named `build`, `check`, `test`, or `dev` may deploy, push, publish, seed a remote database, or call a live provider.

**Acceptance:** documented and executed checks run without deployment credentials or production configuration and make no remote write or publication.

### SF-07 — Preserve later builder gates

Tooling and example configuration MUST leave unresolved choices unresolved. In particular, it MUST NOT select an auth provider/bootstrap method, model provider or budget, source fixture, extra Build Break partner, hosting provider, final product name, or numeric agent pacing defaults. Future feature specs own the corresponding gates.

**Acceptance:** configuration and docs contain no implied selection for those choices; later gated specs can add the required integrations without replacing the architecture boundary.

## TypeScript/ReScript boundary contract

The proof is not a public product API. Its shape SHOULD be equivalent to:

```ts
// Convex TypeScript boundary: illustrative signature, not a public endpoint contract.
export const rescriptImportProof = query({
  args: {},
  handler: async (_ctx) => compiledRescriptModule.proofValue(),
});
```

The ReScript module MUST export a pure deterministic value/function with no access to browser globals, filesystem, network, credentials, or Convex context. The proof query MUST perform no database read/write and return only the deterministic result needed by the local verification. Adapt syntax to the selected Convex/ReScript versions while preserving these properties.

## Failure and local development behavior

- Missing or incompatible runtime/toolchain: the documented setup command MUST fail with an actionable version/prerequisite message; it MUST NOT silently fetch a different toolchain or deploy.
- ReScript compilation failure: stop before Vite production build and Convex bundling; surface the compiler error.
- Missing generated module: Convex proof check MUST fail clearly rather than falling back to a stub or stale checked-in output.
- Convex type/bundle failure: aggregate `check` MUST return non-zero and identify the failing check.
- Test failure: aggregate `check` MUST return non-zero. No automatic provider call or retry is permitted.
- Network unavailable: local tests and the pure import proof MUST remain runnable without network access after dependencies have been installed; dependency installation itself may use the package registry.
- No live Convex deployment/project configured: local verification MUST still pass. A missing deployment MUST NOT be treated as a failed prerequisite or trigger automatic provisioning.

## Security, privacy, accessibility, and cost constraints

- No credentials or article content are needed for this foundation. Tests use synthetic deterministic values only.
- The proof function has no arbitrary tools or network access and does not ingest user-controlled text.
- The browser bundle contains no server-only secret or deployment credential.
- No model call, live source fetch, remote database write, or metered provider call occurs in build/test/dev checks.
- UI accessibility and theme behavior are owned by the relevant feature specs; this foundation MUST not add a theme mechanism that bypasses validated tokens or reduced-motion constraints.

## Test plan

Use local tools and deterministic fixtures only; no live API/model/source calls.

1. Clean-checkout test: install using the declared lockfile and run the documented aggregate checks.
2. ReScript test: compile the proof module and confirm the expected generated output exists.
3. Convex bridge test: bundle/type-check the Convex function importing the generated ReScript module and assert its deterministic result through a local invocation/test.
4. Negative build test: deliberately break the proof import in an isolated test fixture or test branch and verify the check fails rather than using a fallback. Do not leave the project broken.
5. Artifact test: verify the browser build is static and contains no test secret or server-only environment value.
6. Side-effect test: run `test` and `check` with no live deployment configuration and confirm they do not attempt deployment, provider calls, or article-source requests.

## Acceptance criteria

This spec is complete when a clean local setup can build and test the browser-first ReScript/Vite project, Convex TypeScript remains a thin boundary, the compiled ReScript-to-Convex import proof passes using generated output, generated files and secrets are handled explicitly, and all checks are local/non-publishing. No product feature or unresolved builder decision is implemented by this foundation.

## Dependencies and builder decisions

- No builder decision is required to specify or verify this local foundation.
- Authentication/bootstrap, provider and spend limit, source approval, additional Build Break partner, hosting, product name, and numerical pacing remain `blocked-by: builder decision` for the later specs and stories that depend on them.
- No live Convex project or deployment is a prerequisite for this spec.