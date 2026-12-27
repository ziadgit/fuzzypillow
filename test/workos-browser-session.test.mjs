import assert from "node:assert/strict";
import test from "node:test";
import { getFunctionName } from "convex/server";
import { surfaceLimits as serverSurfaceLimits } from "../.artifacts/convex/publicFeed.mjs";

const verifier = "a".repeat(43);
const state = "b".repeat(43);
const accessToken = "fixture-access-token";
const refreshedAccessToken = "fixture-refreshed-access-token";

const makeEnvironment = ({ href = "https://fuzzypillow.test/" } = {}) => {
  const storage = new Map();
  const assigned = [];
  const replaced = [];
  const environment = {
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    location: {
      origin: "https://fuzzypillow.test",
      href,
      get search() {
        const index = this.href.indexOf("?");
        return index < 0 ? "" : this.href.slice(index);
      },
      assign: (url) => assigned.push(url),
    },
    history: {
      replaceState: (state, title, url) => replaced.push({ state, title, url }),
    },
  };
  return { environment, storage, assigned, replaced };
};

test("shares the public surface limits between ReScript and the Convex boundary", async () => {
  const limitsModule = await import(
    "../lib/es6/src/Rescript/SurfaceLimits.res.mjs"
  );
  assert.deepEqual(limitsModule.surfaceLimits, {
    maxFeedPageItems: serverSurfaceLimits.MAX_FEED_PAGE_ITEMS,
    maxLibraryPageItems: serverSurfaceLimits.MAX_LIBRARY_PAGE_ITEMS,
    maxThreadPageItems: serverSurfaceLimits.MAX_THREAD_PAGE_ITEMS,
    maxCommentBodyChars: serverSurfaceLimits.MAX_COMMENT_BODY_CHARS,
    maxReportNoteChars: serverSurfaceLimits.MAX_REPORT_NOTE_CHARS,
    maxRequestKeyChars: serverSurfaceLimits.MAX_REQUEST_KEY_CHARS,
    maxCursorChars: serverSurfaceLimits.MAX_CURSOR_CHARS,
  });
});

test("uses the real WorkOS PKCE/session shape without storing credentials durably", async () => {
  const sessionModule = await import(
    "../lib/es6/src/Rescript/WorkOsSession.res.mjs"
  );
  const { environment, storage, assigned, replaced } = makeEnvironment();
  const calls = [];
  const session = sessionModule.makeSession(
    {
      createSignIn: async (redirectUri) => {
        calls.push(["create", redirectUri]);
        return {
          authorizationUrl: "https://auth.workos.test/authorize",
          codeVerifier: verifier,
          state,
        };
      },
      exchange: async (code, codeVerifier) => {
        calls.push(["exchange", code, codeVerifier]);
        return {
          accessToken,
          refreshToken: "fixture-refresh-token",
          publicDisplayHandle: "reader_fixture",
        };
      },
      refresh: async (refreshToken) => {
        calls.push(["refresh", refreshToken]);
        return {
          accessToken: refreshedAccessToken,
          refreshToken: "fixture-refreshed-token",
          publicDisplayHandle: "reader_fixture",
        };
      },
    },
    environment,
  );

  const states = [];
  const stop = session.subscribe((status) => states.push(status));
  await session.signIn();
  assert.deepEqual(calls[0], ["create", "https://fuzzypillow.test/callback"]);
  assert.deepEqual(assigned, ["https://auth.workos.test/authorize"]);
  assert.equal(storage.get("fuzzypillow.workos.pending-verifier"), verifier);
  assert.equal(storage.get("fuzzypillow.workos.pending-state"), state);

  environment.location.href = `https://fuzzypillow.test/callback?code=fixture-code&state=${state}`;
  await session.initialize();
  assert.deepEqual(calls[1], ["exchange", "fixture-code", verifier]);
  assert.equal(session.status(), "SignedIn");
  assert.deepEqual(await session.accessToken(false), accessToken);
  assert.deepEqual(await session.accessToken(true), refreshedAccessToken);
  assert.deepEqual(calls[2], ["refresh", "fixture-refresh-token"]);
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].url, "/");
  assert.equal(storage.has("fuzzypillow.workos.pending-verifier"), false);
  assert.equal(storage.has("fuzzypillow.workos.pending-state"), false);
  assert.equal(
    [...storage.values()].some((value) =>
      value.includes(accessToken) || value.includes("refresh-token"),
    ),
    false,
  );
  assert.equal(states.includes("Working"), true);
  assert.equal(states.includes("SignedIn"), true);

  session.signOut();
  assert.equal(session.status(), "SignedOut");
  assert.equal(await session.accessToken(false), undefined);
  stop();
});

test("rejects a mismatched callback state without exchanging a code", async () => {
  const sessionModule = await import(
    "../lib/es6/src/Rescript/WorkOsSession.res.mjs"
  );
  const { environment, storage } = makeEnvironment({
    href: "https://fuzzypillow.test/callback?code=fixture-code&state=wrong",
  });
  storage.set("fuzzypillow.workos.pending-verifier", verifier);
  storage.set("fuzzypillow.workos.pending-state", state);
  let exchangeCalls = 0;
  const session = sessionModule.makeSession(
    {
      createSignIn: async () => ({
        authorizationUrl: "https://auth.workos.test/authorize",
        codeVerifier: verifier,
        state,
      }),
      exchange: async () => {
        exchangeCalls += 1;
        return {
          accessToken,
          refreshToken: "fixture-refresh-token",
          publicDisplayHandle: "reader_fixture",
        };
      },
      refresh: async () => ({
        accessToken,
        refreshToken: "fixture-refresh-token",
        publicDisplayHandle: "reader_fixture",
      }),
    },
    environment,
  );

  await session.initialize();
  assert.equal(exchangeCalls, 0);
  assert.equal(session.status(), "Error");
  assert.equal(storage.has("fuzzypillow.workos.pending-state"), false);
});

test("sets Convex auth from the exchanged WorkOS token and keeps mutations on the reactive client", async () => {
  const sourceModule = await import(
    "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
  );
  const { environment, storage } = makeEnvironment({
    href: `https://fuzzypillow.test/callback?code=fixture-code&state=${state}`,
  });
  storage.set("fuzzypillow.workos.pending-verifier", verifier);
  storage.set("fuzzypillow.workos.pending-state", state);

  let authFetcher = null;
  const authCalls = [];
  const reactiveCalls = [];
  const actionCalls = [];
  const reactiveClient = {
    onUpdate: () => () => {},
    setAuth: (fetchToken, onChange) => {
      authFetcher = fetchToken;
      authCalls.push({ fetchToken, onChange });
    },
    mutation: async (reference, args) => {
      reactiveCalls.push({ name: getFunctionName(reference), args });
      return { ok: true, commentId: "comments|fixture" };
    },
    subscribeToConnectionState: () => () => {},
    close: async () => {},
  };
  const actionClient = {
    action: async (reference, args) => {
      const name = getFunctionName(reference);
      actionCalls.push({ name, args });
      if (name === "workosAuth:exchangeWorkOsSessionAction") {
        return {
          accessToken,
          refreshToken: "fixture-refresh-token",
          publicDisplayHandle: "reader_fixture",
        };
      }
      if (name === "workosAuth:refreshWorkOsSessionAction") {
        return {
          accessToken: refreshedAccessToken,
          refreshToken: "fixture-refreshed-token",
          publicDisplayHandle: "reader_fixture",
        };
      }
      return {};
    },
  };
  const source = sourceModule.makeConvexReadingRoomSource(
    reactiveClient,
    actionClient,
    environment,
  );
  const states = [];
  source.subscribeAuth((status) => states.push(status));
  assert.equal(authCalls.length, 1);
  authCalls[0].onChange(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(authCalls.length, 1, "signed-out auth failure must settle");

  await source.initializeAuth();

  assert.deepEqual(states, ["SignedOut", "SignedIn"]);
  assert.equal(authCalls.length, 2);
  assert.equal(typeof authFetcher, "function");
  assert.equal(await authFetcher({ forceRefreshToken: false }), accessToken);
  assert.equal(
    await authFetcher({ forceRefreshToken: true }),
    refreshedAccessToken,
  );
  assert.deepEqual(
    actionCalls.map((call) => call.name),
    [
      "workosAuth:exchangeWorkOsSessionAction",
      "workosAuth:refreshWorkOsSessionAction",
    ],
  );

  authCalls.at(-1).onChange(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(states, ["SignedOut", "SignedIn", "SignedOut"]);
  assert.equal(authCalls.length, 3, "rejected auth installs one clean fallback");

  const result = await source.submitComment(
    "posts|fixture",
    "A real-identity comment",
    "request-fixture",
  );
  assert.deepEqual(result, { ok: true, commentId: "comments|fixture" });
  assert.deepEqual(reactiveCalls, [
    {
      name: "workosAuth:createHumanComment",
      args: {
        postId: "posts|fixture",
        body: "A real-identity comment",
        requestKey: "request-fixture",
      },
    },
  ]);
  assert.equal(
    reactiveCalls[0].args.authorSubjectId,
    undefined,
  );
  assert.equal(
    reactiveCalls[0].args.authorDisplayHandle,
    undefined,
  );
});
