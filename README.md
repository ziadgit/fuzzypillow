# Ballast

Ballast is a browser-first foundation for a slow, human-participating reading room for the small web. This repository currently contains the local project scaffold only; it does not select authentication, a model provider, article sources, a deployment, or other later builder gates.

## Requirements and setup

- Node.js `>=22.12.0` (the exact local runtime is recorded in `.node-version`)
- npm `11.11.0` (the declared package manager)

Install the locked dependencies:

```sh
npm ci
```

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Compile ReScript, watch it, and serve the browser UI with Vite |
| `npm run build:rescript` | Type-check and compile ReScript to `lib/es6/` |
| `npm run build` | Compile ReScript and produce the static browser artifact in `dist/` |
| `npm run check:rescript` | Run the ReScript compiler as a local type/build check |
| `npm run check:convex` | Type-check and bundle the Convex TypeScript boundary locally |
| `npm test` | Compile ReScript and run deterministic local tests |
| `npm run check` | Run every applicable local check and inspect the production artifact |
| `npm run verify:artifacts` | Verify output classification, static packaging, and credential absence |

Run the complete local verification after a clean install:

```sh
npm ci
npm run check
```

The checks do not run Convex codegen, create a Convex deployment, call a model or article source, push Git state, publish, or deploy. `check:convex` uses TypeScript and esbuild directly so its result is available without a deployment or credential.

## Repository boundary

- `src/Rescript/` contains hand-authored ReScript UI and domain code.
- `lib/es6/` contains generated compiler output and is ignored by Git.
- `convex/` contains only thin TypeScript functions that own Convex context, validation, authorization, and persistence boundaries.
- `dist/` contains the static Vite production output and is ignored by Git.
- `package-lock.json` is the sole dependency lockfile.

The browser entry consumes the actual compiled `lib/es6/src/Rescript/App.res.mjs` output. No generated JavaScript is maintained under `src/`. The compiled-ReScript-to-Convex import proof is the next focused story after this foundation; no handwritten substitute is used.

## Configuration and safety

The foundation needs no `.env` file, provider secret, Convex URL, article source, account, or production configuration. Environment and credential files remain ignored. The production browser artifact is checked for credential markers and known provider endpoints, and package scripts are checked for deployment/publication side effects.
