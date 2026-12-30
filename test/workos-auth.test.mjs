import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  ensureBootstrapAdminGrant,
  requireAdmin,
  requireReader,
} from "../.artifacts/convex/identity.mjs";
import {
  createWorkOsAuthConfig,
} from "../.artifacts/convex/workosAuthConfig.mjs";
import {
  deriveWorkOsPublicHandle,
  createWorkOsIdentityResolver,
  workOsAccountStateReader,
} from "../.artifacts/convex/workosIdentity.mjs";
import {
  createWorkOsGateway,
  createWorkOsPkce,
  createWorkOsSignupUrl,
  deleteWorkOsAccount,
  exchangeWorkOsCode,
  readWorkOsConfig,
  refreshWorkOsSession,
  workOsUserExists,
} from "../.artifacts/convex/workosProvider.mjs";
import {
  isWorkOsClientId,
  isWorkOsIssuer,
  isWorkOsUserId,
} from "../.artifacts/convex/workosProtocol.mjs";
import * as workosAuth from "../.artifacts/convex/workosAuth.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import { createFakeWorkOsGateway } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const clientId = "client_recorded_vector";
const subjectId = "user_01recordedreader";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const config = {
  apiKey: "recorded-key-vector",
  clientId,
};
const pkce = "a".repeat(43);
const workOsIdentity = { issuer, subject: subjectId };

const identityContext = (ctx, identity = workOsIdentity) => ({
  db: ctx.db,
  auth: {
    getUserIdentity: async () =>
      identity === null
        ? null
        : {
            ...identity,
            tokenIdentifier: `${identity.issuer}|${identity.subject}`,
          },
  },
});

test("pins a fail-closed WorkOS custom-JWT provider contract", () => {
  assert.equal(isWorkOsClientId(clientId), true);
  assert.equal(isWorkOsClientId("not-a-client"), false);
  assert.equal(isWorkOsUserId(subjectId), true);
  assert.equal(isWorkOsIssuer(issuer, clientId), true);
  assert.equal(
    isWorkOsIssuer(
      "https://api.workos.com/user_management/client_other",
      clientId,
    ),
    false,
  );
  assert.equal(
    isWorkOsIssuer("https://api.workos.com.evil.example", clientId),
    false,
  );

  const authConfig = createWorkOsAuthConfig(clientId);
  assert.deepEqual(authConfig.providers, [
    {
      type: "customJwt",
      issuer: "https://api.workos.com/",
      algorithm: "RS256",
      jwks: `https://api.workos.com/sso/jwks/${clientId}`,
      applicationID: clientId,
    },
    {
      type: "customJwt",
      issuer,
      algorithm: "RS256",
      jwks: `https://api.workos.com/sso/jwks/${clientId}`,
    },
  ]);
  assert.throws(() => createWorkOsAuthConfig(undefined), /must be configured/);
  assert.throws(
    () => readWorkOsConfig({ WORKOS_CLIENT_ID: clientId }),
    /configuration is missing/,
  );
});

test("creates one bounded PKCE verifier, challenge, and state without a provider call", async () => {
  const pkce = await createWorkOsPkce();
  assert.match(pkce.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pkce.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pkce.state, /^[A-Za-z0-9_-]{43}$/);
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(pkce.codeVerifier),
    ),
  );
  const expectedChallenge = Buffer.from(digest)
    .toString("base64url");
  assert.equal(pkce.codeChallenge, expectedChallenge);
  const second = await createWorkOsPkce();
  assert.notEqual(second.codeVerifier, pkce.codeVerifier);
  assert.notEqual(second.state, pkce.state);
});

test("uses the scripted WorkOS gateway for open signup, session, and closure", async () => {
  const gateway = createFakeWorkOsGateway({ subjectId });
  const authorizationUrl = createWorkOsSignupUrl(gateway, config, {
    redirectUri: "http://localhost:5173/callback",
    codeChallenge: pkce,
    state: "recorded_state_value",
  });
  assert.equal(authorizationUrl, "https://authkit.fixture.invalid/authorize");
  assert.deepEqual(gateway.requests[0], {
    method: "authorization_url",
    input: {
      redirectUri: "http://localhost:5173/callback",
      codeChallenge: pkce,
      state: "recorded_state_value",
    },
  });

  for (const invalid of [
    {
      redirectUri: "https://example.com/callback#fragment",
      codeChallenge: pkce,
      state: "recorded_state_value",
    },
    {
      redirectUri: "http://localhost:5173/callback",
      codeChallenge: "short",
      state: "recorded_state_value",
    },
    {
      redirectUri: "http://localhost:5173/callback",
      codeChallenge: pkce,
      state: "short",
    },
  ]) {
    assert.throws(() => createWorkOsSignupUrl(gateway, config, invalid));
  }

  const session = await exchangeWorkOsCode(gateway, config, {
    code: "recorded_code",
    codeVerifier: pkce,
  });
  assert.equal(session.subjectId, subjectId);
  assert.equal(session.accessToken, "fixture_access_token");
  const refreshed = await refreshWorkOsSession(gateway, config, "fixture_refresh_token");
  assert.equal(refreshed.subjectId, subjectId);
  assert.equal(await workOsUserExists(gateway, subjectId), true);
  assert.equal(await workOsUserExists(gateway, "user_01missing"), false);

  assert.deepEqual(await deleteWorkOsAccount(gateway, subjectId), {
    status: "completed",
  });
  const missing = createFakeWorkOsGateway({
    subjectId,
    failureMode: "not_found",
  });
  assert.deepEqual(await deleteWorkOsAccount(missing, subjectId), {
    status: "already_closed",
  });
  const failed = createFakeWorkOsGateway({
    subjectId,
    failureMode: "request_failure",
  });
  assert.deepEqual(await deleteWorkOsAccount(failed, subjectId), {
    status: "failed",
  });
  await assert.rejects(
    () =>
      exchangeWorkOsCode(failed, config, {
        code: "recorded_code",
        codeVerifier: pkce,
      }),
    (error) =>
      error.code === "workos_request_invalid" &&
      !error.message.includes("synthetic"),
  );
});

test("matches recorded WorkOS SDK request vectors without network access", async () => {
  const requests = [];
  const fetchFn = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.method === "GET") {
      return new Response(
        JSON.stringify({
          object: "user",
          id: subjectId,
          email: "fixture@example.test",
          email_verified: true,
          first_name: "Fixture",
          last_name: "Reader",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (request.method === "POST") {
      return new Response(
        JSON.stringify({
          user: {
            object: "user",
            id: subjectId,
            email: "fixture@example.test",
            email_verified: true,
            first_name: "Fixture",
            last_name: "Reader",
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          },
          access_token: "recorded_access_token",
          refresh_token: "recorded_refresh_token",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 204 });
  };
  const gateway = createWorkOsGateway(config, fetchFn);
  const signupUrl = new URL(
    gateway.getAuthorizationUrl({
      redirectUri: "http://localhost:5173/callback",
      codeChallenge: pkce,
      state: "recorded_state_value",
    }),
  );
  assert.equal(signupUrl.searchParams.get("provider"), "authkit");
  assert.equal(signupUrl.searchParams.has("connection_id"), false);
  assert.equal(signupUrl.href.includes("google"), false);
  assert.equal(signupUrl.searchParams.get("screen_hint"), "sign-in");
  assert.equal(signupUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(signupUrl.searchParams.get("code_challenge"), pkce);
  assert.equal(signupUrl.searchParams.get("state"), "recorded_state_value");

  assert.equal((await gateway.getUser(subjectId)).id, subjectId);
  const authenticated = await gateway.authenticateWithCode({
    clientId,
    code: "recorded_code",
    codeVerifier: pkce,
  });
  assert.equal(authenticated.user.id, subjectId);
  await gateway.deleteUser(subjectId);

  assert.equal(requests.length, 3);
  assert.equal(
    requests[0].url,
    `https://api.workos.com/user_management/users/${subjectId}`,
  );
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].headers.get("authorization"), "Bearer recorded-key-vector");
  assert.equal(
    requests[1].url,
    "https://api.workos.com/user_management/authenticate",
  );
  const body = JSON.parse(await requests[1].text());
  assert.equal(body.grant_type, "authorization_code");
  assert.equal(body.client_id, clientId);
  assert.equal(body.code, "recorded_code");
  assert.equal(body.code_verifier, pkce);
  assert.equal(requests[2].method, "DELETE");
  assert.equal(
    requests[2].url,
    `https://api.workos.com/user_management/users/${subjectId}`,
  );
});

test("reads another principal's account state without a session or a request", async () => {
  assert.equal(await workOsAccountStateReader({}, subjectId), "active");
  for (const invalid of ["", "subject:owner", `${subjectId} `]) {
    assert.equal(await workOsAccountStateReader({}, invalid), "inactive");
  }
});

test("derives stable bounded handles only from accepted WorkOS identities", async () => {
  const resolver = createWorkOsIdentityResolver(clientId);
  const resolved = await resolver(identityContext({}, workOsIdentity));
  assert.equal(resolved.subjectId, subjectId);
  assert.match(resolved.publicDisplayHandle, /^reader_[0-9a-f]{16}$/);
  assert.equal(
    resolved.publicDisplayHandle,
    await deriveWorkOsPublicHandle(subjectId),
  );
  assert.notEqual(
    resolved.publicDisplayHandle,
    await deriveWorkOsPublicHandle("user_01anotherreader"),
  );
  assert.ok(!resolved.publicDisplayHandle.includes(subjectId));

  assert.equal(
    await resolver(
      identityContext({}, {
        issuer: "https://api.workos.com.evil.example",
        subject: subjectId,
      }),
    ),
    null,
  );
  assert.equal(
    await resolver(
      identityContext({}, { issuer, subject: "not-a-workos-user" }),
    ),
    null,
  );
  assert.equal(await resolver(identityContext({}, null)), null);
});

test("enforces WorkOS-backed server authorization and singular bootstrap", async () => {
  const previousClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  try {
    const t = makeTest();
    const adminSubject = "user_01administrator";
    const roleId = await t.mutation(async (ctx) =>
      ctx.db.insert("principalRoles", {
        subjectId: adminSubject,
        role: "admin",
        state: "active",
        grantSource: "bootstrap",
        createdAt: 1,
      }),
    );

    assert.deepEqual(
      await t.run((ctx) =>
        requireAdmin(
          identityContext(ctx, { issuer, subject: adminSubject }),
          createWorkOsIdentityResolver(clientId),
        ),
      ),
      {
        allowed: true,
        subjectId: adminSubject,
        publicDisplayHandle: await deriveWorkOsPublicHandle(adminSubject),
      },
    );
    assert.deepEqual(
      await t.run((ctx) =>
        requireAdmin(
          identityContext(ctx, { issuer, subject: subjectId }),
          createWorkOsIdentityResolver(clientId),
        ),
      ),
      { allowed: false, code: "denied" },
    );
    assert.deepEqual(
      await t.run((ctx) =>
        requireReader(
          identityContext(ctx, { issuer, subject: subjectId }),
          createWorkOsIdentityResolver(clientId),
        ),
      ),
      {
        allowed: true,
        subjectId: subjectId,
        publicDisplayHandle: await deriveWorkOsPublicHandle(subjectId),
      },
    );

    const closed = makeTest();
    await closed.mutation((ctx) =>
      ctx.db.insert("accountClosures", {
        subjectId,
        state: "closure_requested",
        identityClosure: "pending",
        progress: { stage: "not_started", processed: 0 },
        requestedAt: 1,
        updatedAt: 1,
      }),
    );
    assert.deepEqual(
      await closed.run((ctx) =>
        requireReader(
          identityContext(ctx, { issuer, subject: subjectId }),
          createWorkOsIdentityResolver(clientId),
        ),
      ),
      { allowed: false, code: "denied" },
    );

    await t.mutation((ctx) =>
      ctx.db.patch("principalRoles", roleId, {
        state: "revoked",
        revokedAt: 2,
        revokedBy: adminSubject,
      }),
    );
    assert.deepEqual(
      await t.run((ctx) =>
        requireAdmin(
          identityContext(ctx, { issuer, subject: adminSubject }),
          createWorkOsIdentityResolver(clientId),
        ),
      ),
      { allowed: false, code: "denied" },
    );

    const bootstrap = makeTest();
    assert.equal(
      await bootstrap.run((ctx) => workosAuth.bootstrapStatus._handler(ctx, {})),
      "available",
    );
    const first = await bootstrap.mutation((ctx) =>
      ensureBootstrapAdminGrant(ctx, subjectId, 1),
    );
    const second = await bootstrap.mutation((ctx) =>
      ensureBootstrapAdminGrant(ctx, subjectId, 2),
    );
    assert.equal(first.allowed, true);
    assert.equal(second.grantId, first.grantId);
    assert.deepEqual(
      await bootstrap.run((ctx) => ctx.db.query("principalRoles").take(10)),
      [await bootstrap.run((ctx) => ctx.db.get("principalRoles", first.grantId))],
    );
    assert.equal(
      await bootstrap.run((ctx) => workosAuth.bootstrapStatus._handler(ctx, {})),
      "taken",
    );
  } finally {
    if (previousClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
    else process.env.WORKOS_CLIENT_ID = previousClientId;
  }
});

test("publishes only the WorkOS-backed comment boundary and server-derived handle", async () => {
  const previousClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  try {
    const t = makeTest();
    const { postId } = await t.mutation(async (ctx) => {
      await ctx.db.insert("abusePolicy", {
        singletonKey: "abuse",
        maxAgentsPerOwner: 5,
        maxCommentsPerWindow: 30,
        commentWindowMs: 3_600_000,
        maxReportsPerWindow: 10,
        reportWindowMs: 86_400_000,
        maxSuggestionsPerWindow: 5,
        suggestionWindowMs: 86_400_000,
        updatedAt: 1,
        updatedBy: subjectId,
      });
      const articleId = await insertOrderedCandidateArticle(ctx, {
        articlePublicId: "0123456789abcdef",
        canonicalUrl: "https://example.com/posts/workos",
        sourceUrl: "https://example.com/posts/workos",
        title: "A WorkOS comment fixture",
        domain: "example.com",
        sourceName: "Synthetic Source",
        status: "active",
        approvedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      });
      const insertedPostId = await insertOrderedPost(ctx, {
        articleId,
        kind: "editor_curated",
        createdBySubjectId: "user_01administrator",
        label: "Editor-curated",
        createdAt: 1,
        updatedAt: 1,
      });
      return { postId: insertedPostId };
    });

    const created = await t.mutation((ctx) =>
      workosAuth.createHumanComment._handler(
        identityContext(ctx, { issuer, subject: subjectId }),
        { postId, body: "A server-owned WorkOS comment." },
      ),
    );
    assert.equal(created.ok, true);
    const stored = await t.run((ctx) => ctx.db.get("comments", created.commentId));
    assert.equal(stored.authorSubjectId, subjectId);
    assert.equal(
      stored.authorDisplayHandle,
      await deriveWorkOsPublicHandle(subjectId),
    );
    assert.ok(!stored.authorDisplayHandle.includes(subjectId));

    const denied = await t.mutation((ctx) =>
      workosAuth.createHumanComment._handler(
        identityContext(ctx, null),
        { postId, body: "This must not be written." },
      ),
    );
    assert.deepEqual(denied, { ok: false, code: "unauthenticated" });
    const forged = await t.mutation((ctx) =>
      workosAuth.createHumanComment._handler(
        identityContext(ctx, { issuer, subject: subjectId }),
        {
          postId,
          body: "This must not be written either.",
          subjectId: "user_01attacker",
        },
      ),
    );
    assert.deepEqual(forged, { ok: false, code: "body_invalid" });
    assert.deepEqual(
      await t.run((ctx) => ctx.db.query("comments").take(10)),
      [stored],
    );

    assert.equal(workosAuth.bootstrapFirstWorkOsAdmin.isInternal, true);
    assert.equal(workosAuth.deleteWorkOsAccountForClosure.isInternal, true);
    assert.equal(workosAuth.grantWorkOsAdminInternal.isInternal, true);
    assert.equal(workosAuth.createHumanComment.isPublic, true);
    assert.equal(workosAuth.createWorkOsSignInAction.isPublic, true);
    assert.equal(workosAuth.exchangeWorkOsSessionAction.isPublic, true);
    assert.equal(workosAuth.refreshWorkOsSessionAction.isPublic, true);
  } finally {
    if (previousClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
    else process.env.WORKOS_CLIENT_ID = previousClientId;
  }
});

test("denies unauthorized admin and closure operations before provider calls", async () => {
  let mutationCalls = 0;
  const actionContext = {
    runQuery: async () => false,
    runMutation: async () => {
      mutationCalls += 1;
      return { allowed: false, code: "denied" };
    },
  };
  assert.deepEqual(
    await workosAuth.grantWorkOsAdmin._handler(actionContext, { subjectId }),
    { allowed: false, code: "denied" },
  );
  assert.deepEqual(
    await workosAuth.replaceWorkOsAdmin._handler(actionContext, {
      oldSubjectId: subjectId,
      newSubjectId: "user_01replacement",
    }),
    { allowed: false, code: "denied" },
  );
  assert.deepEqual(
    await workosAuth.bootstrapFirstWorkOsAdmin._handler(
      { runQuery: async () => "taken" },
      { subjectId },
    ),
    { allowed: false, code: "denied" },
  );
  assert.deepEqual(
    await workosAuth.deleteWorkOsAccountForClosure._handler(
      { ...actionContext, runQuery: async () => null },
      { subjectId, closureId: "local-closure-fixture" },
    ),
    null,
  );
  assert.equal(mutationCalls, 0);

  const t = makeTest();
  const closureId = await t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );
  assert.deepEqual(
    await t.run((ctx) =>
      workosAuth.workOsClosureTarget._handler(ctx, {
        closureId,
        subjectId,
      }),
    ),
    { state: "closure_requested", identityClosure: "pending" },
  );
  assert.deepEqual(
    await t.run((ctx) =>
      workosAuth.workOsClosureTarget._handler(ctx, {
        closureId,
        subjectId: "user_01different",
      }),
    ),
    null,
  );
  assert.deepEqual(
    await t.mutation((ctx) =>
      workosAuth.revokeWorkOsAdmin._handler(identityContext(ctx, null), {
        subjectId,
      }),
    ),
    { allowed: false, code: "unauthenticated" },
  );

  for (const name of [
    "bootstrapFirstWorkOsAdmin",
    "deleteWorkOsAccountForClosure",
    "grantWorkOsAdminInternal",
    "replaceWorkOsAdminInternal",
    "isWorkOsAdmin",
    "bootstrapStatus",
    "workOsClosureTarget",
    "recordWorkOsClosureInternal",
  ]) {
    assert.equal(workosAuth[name].isInternal, true, name);
  }
  assert.equal(workosAuth.grantWorkOsAdmin.isPublic, true);
  assert.equal(workosAuth.replaceWorkOsAdmin.isPublic, true);
  assert.equal(workosAuth.revokeWorkOsAdmin.isPublic, true);
});

test("keeps WorkOS secrets and server modules out of the browser boundary", async () => {
  const browserBundle = await readFile(
    new URL("../dist/assets/index.js", import.meta.url),
    "utf8",
  ).catch(async () => {
    const files = await import("node:fs/promises").then(({ readdir }) =>
      readdir(new URL("../dist/assets/", import.meta.url)),
    );
    const entry = files.find((file) => file.endsWith(".js"));
    return readFile(new URL(`../dist/assets/${entry}`, import.meta.url), "utf8");
  });
  assert.ok(!browserBundle.includes("WORKOS_API_KEY"));
  assert.ok(!browserBundle.includes("WORKOS_CLIENT_ID"));
  assert.ok(!browserBundle.includes("@workos-inc/node"));
  const allowedReferences = new Set([
    "workosAuth:createHumanComment",
    "workosAuth:createWorkOsSignInAction",
    "workosAuth:exchangeWorkOsSessionAction",
    "workosAuth:grantWorkOsAdmin",
    "workosAuth:refreshWorkOsSessionAction",
    "workosAuth:revokeWorkOsAdmin",
  ]);
  const referenced = new Set(browserBundle.match(/workosAuth:[A-Za-z0-9_]+/g) ?? []);
  for (const reference of allowedReferences) {
    assert.ok(referenced.has(reference), `missing ${reference}`);
  }
  for (const reference of referenced) {
    assert.ok(allowedReferences.has(reference), `unexpected ${reference}`);
  }
  assert.ok(!browserBundle.includes("authorSubjectId"));
  const browserSource = await readFile(
    new URL("../src/Rescript/ConvexReadingRoomSource.res", import.meta.url),
    "utf8",
  );
  assert.ok(!browserSource.includes("setAdminAuth"));
  assert.ok(!browserSource.includes("authorSubjectId"));
  assert.ok(!browserSource.includes("subjectId"));
});
