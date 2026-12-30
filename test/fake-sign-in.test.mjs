import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { build } from "esbuild";
import { resolveConfig } from "vite";
import schema from "../.artifacts/convex/schema.mjs";
import {
  createLocalSignInStandIn,
  fakeSignInClient,
  fakeSignInPeople,
  stageFakeWakeProject,
} from "./doubles/index.mjs";
import { rehearsalAppOptions } from "./doubles/rehearsal-app.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const [admin, reader] = fakeSignInPeople.map(({ id }) => id);
const APP = "http://localhost:5183";
const LOCAL = "http://127.0.0.1:3210";
const HOSTED = "https://happy-otter-123.convex.cloud";
const REAL_KEY = "sk_" + "builder_000";
const networkFetch = globalThis.fetch;

let standIn;
let signIn;
let staged;
let auth;
let sessions;
let originalFetch;
let originalEnv;
let fetched;
let clock = Date.now();

const send = (request, url, { method = "GET", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const sent = request(url, { method, headers, rejectUnauthorized: false }, (response) => {
      let text = "";
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode, location: response.headers.location, text }),
      );
    });
    sent.on("error", reject);
    sent.end(body);
  });
const visit = (url, options) => send(httpsRequest, url, options);
const callApi = (route, { headers, body, ...options } = {}) =>
  send(httpRequest, signIn.apiOrigin + route, {
    ...options,
    headers: {
      authorization: `Bearer ${fakeSignInClient.apiKey}`,
      "content-type": "application/json",
      ...headers,
    },
    body: body && JSON.stringify(body),
  });

const backend = () =>
  convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      "workosAuth.js": async () => auth,
    },
  });
const action = (t, name, args) =>
  t.action(makeFunctionReference(`workosAuth:${name}`), args);

/** One browser profile, running the app's own session over the staged actions. */
const openProfile = (t) => {
  const storage = new Map();
  const profile = { address: `${APP}/`, storage };
  profile.session = sessions.makeSession(
    {
      createSignIn: (redirectUri) =>
        action(t, "createWorkOsSignInAction", { redirectUri }),
      exchange: (code, codeVerifier) =>
        action(t, "exchangeWorkOsSessionAction", { code, codeVerifier }),
      refresh: (refreshToken) =>
        action(t, "refreshWorkOsSessionAction", { refreshToken }),
    },
    {
      storage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
      location: {
        origin: APP,
        get href() {
          return profile.address;
        },
        get search() {
          return new URL(profile.address).search;
        },
        assign: (url) => (profile.address = url),
      },
      history: { replaceState: (_state, _title, url) => (profile.address = APP + url) },
    },
  );
  return profile;
};
const choose = async (profile, label) => {
  await profile.session.signIn();
  assert.ok(profile.address.startsWith(`${signIn.pageOrigin}/`), profile.address);
  const page = await visit(profile.address);
  assert.equal(page.status, 200);
  const href = new RegExp(`href="([^"]+)">${label}<`).exec(page.text)[1];
  const chosen = await visit(signIn.pageOrigin + href.replaceAll("&#38;", "&"));
  assert.equal(chosen.status, 302);
  return chosen.location;
};
const signInAs = async (profile, label) => {
  profile.address = await choose(profile, label);
  await profile.session.initialize();
  assert.equal(profile.session.status(), "SignedIn");
  assert.equal(profile.address, `${APP}/`);
  return profile.session.accessToken(false);
};
/** Checks a token as Convex does, against the staged public key. */
const claimsOf = (accessToken) => {
  const [header, claims, signature] = accessToken.split(".");
  const { kid } = JSON.parse(Buffer.from(header, "base64url"));
  const key = signIn.jwks.keys.find((candidate) => candidate.kid === kid);
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      createPublicKey({ key, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    ),
  );
  return JSON.parse(Buffer.from(claims, "base64url"));
};
const authorizeUrl = (changes = {}) => {
  const query = new URLSearchParams({
    client_id: fakeSignInClient.clientId,
    response_type: "code",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    redirect_uri: `${APP}/callback`,
    state: "s".repeat(43),
    ...changes,
  });
  return `${signIn.pageOrigin}/user_management/authorize?${query}`;
};

describe("D-SIGNIN local sign-in stand-in", () => {
  before(async () => {
    sessions = await import("../lib/es6/src/Rescript/WorkOsSession.res.mjs");
    standIn = createLocalSignInStandIn({ now: () => clock });
    signIn = await standIn.listen({ page: 0, api: 0 });
    const directory = await mkdtemp(path.join(root, ".artifacts/fake-wake-test-"));
    staged = { directory };
    staged = await stageFakeWakeProject({ directory, signIn });
    await build({
      entryPoints: ["workosAuth", "auth.config"].map((name) =>
        path.join(directory, `convex/${name}.ts`),
      ),
      bundle: true,
      platform: "neutral",
      conditions: ["convex"],
      mainFields: ["module", "main"],
      format: "esm",
      outdir: path.join(directory, "bundle"),
      outExtension: { ".js": ".mjs" },
      logLevel: "silent",
    });
    auth = await import(
      pathToFileURL(path.join(directory, "bundle/workosAuth.mjs")).href
    );
  });
  after(async () => {
    await standIn?.close();
    if (staged) await rm(staged.directory, { recursive: true, force: true });
  });
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnv = { ...process.env };
    process.env.CONVEX_CLOUD_URL = LOCAL;
    // The staged copy must never use a real setting that happens to be present.
    process.env.WORKOS_API_KEY = REAL_KEY;
    process.env.WORKOS_CLIENT_ID = "client_builder";
    fetched = [];
    globalThis.fetch = (url, init) => {
      fetched.push({ url: String(url), init });
      return networkFetch(url, init);
    };
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const name of Object.keys(process.env)) {
      if (!(name in originalEnv)) delete process.env[name];
    }
    Object.assign(process.env, originalEnv);
    for (const { url, init } of fetched) {
      assert.equal(new URL(url).origin, signIn.apiOrigin);
      assert.equal(JSON.stringify(init).includes(REAL_KEY), false);
    }
  });

  it("two people sign in and refresh through the app's own session", async () => {
    const t = backend();
    const profiles = [openProfile(t), openProfile(t)];
    const tokens = [
      await signInAs(profiles[0], "Rehearsal admin"),
      await signInAs(profiles[1], "Rehearsal reader"),
    ];
    for (const [index, subject] of [admin, reader].entries()) {
      const claims = claimsOf(tokens[index]);
      assert.equal(claims.sub, subject);
      assert.equal(claims.iss, "https://api.workos.com/");
      assert.equal(claims.aud, fakeSignInClient.clientId);
      assert.ok(claims.exp > claims.iat);

      const refreshed = await profiles[index].session.accessToken(true);
      assert.notEqual(refreshed, tokens[index]);
      assert.equal(claimsOf(refreshed).sub, subject);
      assert.notEqual(await profiles[index].session.accessToken(true), refreshed);
      assert.equal(profiles[index].storage.size, 0);
    }
    assert.equal(fetched.length, 6);
  });

  it("a wrong state, a reused code, and a stale code sign nobody in", async () => {
    const t = backend();
    const profile = openProfile(t);
    const callback = new URL(await choose(profile, "Rehearsal admin"));
    const code = callback.searchParams.get("code");
    callback.searchParams.set("state", "wrong");
    profile.address = callback.href;
    await profile.session.initialize();
    assert.equal(profile.session.status(), "Error");
    assert.deepEqual(fetched, []);

    const exchange = (value, codeVerifier) =>
      action(t, "exchangeWorkOsSessionAction", { code: value, codeVerifier });
    // Another browser's verifier fails, and the attempt uses the code up.
    await assert.rejects(exchange(code, "b".repeat(43)), /authentication failed/);

    const start = async () => {
      const { codeVerifier, authorizationUrl } = await action(
        t,
        "createWorkOsSignInAction",
        { redirectUri: `${APP}/callback` },
      );
      const { location } = await visit(`${authorizationUrl}&person=${reader}`);
      return [new URL(location).searchParams.get("code"), codeVerifier];
    };
    const used = await start();
    const { refreshToken } = await exchange(...used);
    await assert.rejects(exchange(...used), /authentication failed/);
    const stale = await start();
    clock += 5 * 60 * 1000;
    await assert.rejects(exchange(...stale), /authentication failed/);

    const refresh = () => action(t, "refreshWorkOsSessionAction", { refreshToken });
    await refresh();
    await assert.rejects(refresh(), /refresh failed/);
  });

  it("only an invented person can become the first admin", async () => {
    const t = backend();
    const bootstrap = (subjectId) =>
      action(t, "bootstrapFirstWorkOsAdmin", { subjectId });
    assert.deepEqual(await bootstrap("user_nobody"), { allowed: false, code: "denied" });
    assert.equal((await bootstrap(admin)).state, "inserted");
    const as = t.withIdentity({ issuer: "https://api.workos.com/", subject: admin });
    assert.equal(
      (await action(as, "grantWorkOsAdmin", { subjectId: "user_nobody" })).allowed,
      false,
    );
    assert.equal((await action(as, "grantWorkOsAdmin", { subjectId: reader })).allowed, true);
  });

  it("a deleted person cannot sign in or refresh", async () => {
    const other = createLocalSignInStandIn();
    const main = signIn;
    try {
      signIn = await other.listen({ page: 0, api: 0 });
      const route = `/user_management/users/${reader}`;
      assert.equal((await callApi(route)).status, 200);
      assert.equal((await callApi(route, { method: "DELETE" })).status, 204);
      assert.equal((await callApi(route)).status, 404);
      assert.equal((await visit(authorizeUrl({ person: reader }))).status, 404);
      assert.notDeepEqual(signIn.jwks, main.jwks);
    } finally {
      await other.close();
      signIn = main;
    }
  });

  it("the page and API refuse anything but the staged app's own requests", async () => {
    for (const [status, url, options] of [
      [200, authorizeUrl()],
      [403, authorizeUrl(), { headers: { host: "rebound.example.com" } }],
      [405, authorizeUrl(), { method: "POST" }],
      [404, `${signIn.pageOrigin}/`],
      [404, authorizeUrl({ person: "user_nobody" })],
      [400, authorizeUrl({ client_id: "client_builder" })],
      [400, authorizeUrl({ code_challenge_method: "plain" })],
      [400, authorizeUrl({ state: "" })],
      [400, authorizeUrl({ redirect_uri: "https://example.com/callback" })],
      [400, authorizeUrl({ redirect_uri: "http://localhost@example.com/callback" })],
      [400, authorizeUrl({ redirect_uri: `${APP}/elsewhere` })],
    ]) {
      const answer = await visit(url, options);
      assert.equal(answer.status, status, url);
      assert.equal(answer.location, undefined);
    }
    const hostile = await visit(authorizeUrl({ state: '"><script>' }));
    assert.equal(hostile.text.includes("<script>"), false);

    const body = {
      grant_type: "refresh_token",
      refresh_token: "unknown",
      client_id: fakeSignInClient.clientId,
      client_secret: fakeSignInClient.apiKey,
    };
    const login = "/user_management/authenticate";
    for (const [status, route, options] of [
      [400, login, { method: "POST", body }],
      [400, login, { method: "POST", body: { ...body, grant_type: "password" } }],
      [401, login, { method: "POST", body: { ...body, client_secret: REAL_KEY } }],
      [401, login, { method: "POST" }],
      [401, login, { headers: { authorization: `Bearer ${REAL_KEY}` } }],
      [403, login, { headers: { origin: APP } }],
      [403, login, { headers: { host: "rebound.example.com" } }],
      [405, login, {}],
      [404, "/elsewhere", {}],
    ]) {
      assert.equal((await callApi(route, options)).status, status, route);
    }
  });

  it("a hosted or unidentified deployment gets no sign-in and no trusted key", async () => {
    const configFile = pathToFileURL(
      path.join(staged.directory, "bundle/auth.config.mjs"),
    ).href;
    const { default: config } = await import(`${configFile}?local`);
    assert.equal(config.providers.length, 2);
    for (const { jwks } of config.providers) {
      const document = Buffer.from(jwks.split("base64,")[1], "base64");
      assert.deepEqual(JSON.parse(document), signIn.jwks);
    }
    const t = backend();
    for (const url of [undefined, HOSTED, "http://localhost@example.com"]) {
      if (url === undefined) delete process.env.CONVEX_CLOUD_URL;
      else process.env.CONVEX_CLOUD_URL = url;
      await assert.rejects(import(`${configFile}?${url}`), /must be configured/);
      for (const [name, args] of [
        ["createWorkOsSignInAction", { redirectUri: `${APP}/callback` }],
        ["exchangeWorkOsSessionAction", { code: "code", codeVerifier: "a".repeat(43) }],
        ["refreshWorkOsSessionAction", { refreshToken: "token" }],
      ]) {
        await assert.rejects(action(t, name, args), /configuration is missing/);
      }
      assert.equal(
        (await action(t, "bootstrapFirstWorkOsAdmin", { subjectId: admin })).allowed,
        false,
      );
    }
    assert.deepEqual(fetched, []);
  });

  it("the staged copy type-checks, holds no private key, and is the only copy", async () => {
    const checked = spawnSync(
      path.join(root, "node_modules/.bin/tsc"),
      ["--noEmit", "-p", path.join(staged.directory, "convex/tsconfig.json")],
      { encoding: "utf8" },
    );
    assert.equal(checked.status, 0, checked.stdout);
    for (const key of signIn.jwks.keys) {
      assert.deepEqual(Object.keys(key).sort(), ["alg", "e", "kid", "kty", "n", "use"]);
    }
    for (const name of await readdir(path.join(staged.directory, "convex"))) {
      if (!/^(?:fakeWake|auth\.config|workosRuntime)/.test(name)) continue;
      const text = await readFile(path.join(staged.directory, "convex", name), "utf8");
      assert.doesNotMatch(text, /PRIVATE KEY|"d":/, name);
    }
    for (const directory of ["convex", "src", "src/Rescript", ".artifacts/convex"]) {
      for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const text = await readFile(path.join(root, directory, entry.name), "utf8");
        assert.doesNotMatch(text, /fake-?sign-?in|client_local_rehearsal/i, entry.name);
      }
    }
  });

  it("the app is served without the builder's environment and with Sentry off", async () => {
    process.env.VITE_SENTRY_DSN = "https://key@sentry.example.com/1";
    process.env.VERCEL_GIT_COMMIT_SHA = "abc";
    const options = rehearsalAppOptions(LOCAL);
    const { env, envDir, server } = await resolveConfig(options, "serve");
    // `false` is what stops Vite reading `.env.local` in the repository root.
    assert.equal(envDir, false);
    assert.deepEqual(
      Object.entries(env).filter(([name]) => name.startsWith("VITE_")),
      [["VITE_CONVEX_URL", LOCAL]],
    );
    assert.equal(server.host, "localhost");
    assert.ok(server.watch.ignored.includes("**/.artifacts/**"));
    for (const url of [HOSTED, "http://127.0.0.1.example.com:1", "http://localhost@example.com:1"]) {
      assert.throws(() => rehearsalAppOptions(url, {}), /on this machine/);
    }
  });
});
