import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertCounterCounts,
  clearExpectedCounterCounts,
  createDisplayHandle,
  createFakeClock,
  createFakeIdentityResolver,
  createFakeWorkOsGateway,
  createFakeTickDriver,
  createInjectedPolicy,
  createLedgerSpy,
  createScriptedModelProvider,
  createSyntheticArticleFixture,
  expectCounterCounts,
  getCounters,
  recordMeteredRequest,
  recordModelCall,
  recordSourceFetch,
  resetCounters,
} from "./index.mjs";

describe("D-ID fake identity", () => {
  it("resolves configured principals while ignoring forged identity fields", async () => {
    const resolver = createFakeIdentityResolver({
      principals: [
        { token: "reader-token", principalId: "reader-1", roles: ["reader"], accountState: "active", publicDisplayHandle: "reader_opaque" },
        { token: "inactive-token", principalId: "reader-2", roles: [], accountState: "inactive" },
        { token: "revoked-token", principalId: "reader-3", roles: ["reader"], accountState: "active", revoked: true },
      ],
    });
    const resolved = await resolver.resolveIdentity({
      token: "reader-token",
      principalId: "forged-admin",
      roles: ["admin"],
    });
    assert.deepEqual(resolved, { principalId: "reader-1", roles: ["reader"], accountState: "active", publicDisplayHandle: "reader_opaque" });
    assert.equal((await resolver.resolveIdentity({ token: "inactive-token" })).accountState, "inactive");
    assert.equal(await resolver.resolveIdentity({ token: "revoked-token" }), null);
    assert.equal(await resolver.resolveIdentity({ token: "missing-token" }), null);
  });

  it("fails with one opaque resolver error", async () => {
    const resolver = createFakeIdentityResolver({ failureMode: "resolver_failure" });
    await assert.rejects(
      () => resolver.resolveIdentity({ token: "sensitive-token" }),
      (error) => error.code === "identity_resolver_failed" && !error.message.includes("sensitive-token"),
    );
  });
});

describe("D-WORKOS fake gateway", () => {
  it("scripts identity calls without network access or secrets", async () => {
    const gateway = createFakeWorkOsGateway({ subjectId: "user_01fixture" });
    assert.deepEqual(await gateway.getUser("user_01fixture"), {
      id: "user_01fixture",
    });
    assert.deepEqual(
      await gateway.authenticateWithCode({
        code: "fixture-code",
        codeVerifier: "a".repeat(43),
      }),
      {
        user: { id: "user_01fixture" },
        accessToken: "fixture_access_token",
        refreshToken: "fixture_refresh_token",
      },
    );
    assert.equal(gateway.requests.length, 2);
    assert.throws(
      () => createFakeWorkOsGateway({ failureMode: "unknown" }),
      /failureMode is invalid/,
    );
  });
});

describe("D-PROV scripted model provider", () => {
  it("returns scripted outcomes and records the bounded invocation", async () => {
    expectCounterCounts({ modelCalls: 3 });
    const provider = createScriptedModelProvider({
      outputCap: 32,
      timeoutMs: 250,
      script: [
        { kind: "ok", rawOutput: "pass", usage: { inputTokens: 4, outputTokens: 1 } },
        { kind: "definitive_failure", evidenceClass: "invalid_output" },
        { kind: "unknown", stage: "missing_usage" },
      ],
    });
    assert.deepEqual((await provider.generateOnce({ prompt: "synthetic" })).kind, "ok");
    assert.deepEqual((await provider.generateOnce({ prompt: "synthetic" })).kind, "definitive_failure");
    assert.deepEqual((await provider.generateOnce({ prompt: "synthetic" })).kind, "unknown");
    assert.equal(provider.attempts, 3);
    assert.deepEqual(provider.requests[0], { outputCap: 32, timeoutMs: 250 });
  });

  it("rejects secrets without making an attempt", async () => {
    const provider = createScriptedModelProvider({ outputCap: 8, timeoutMs: 10 });
    await assert.rejects(
      () => provider.generateOnce({ prompt: "synthetic", secret: "not-a-real-secret" }),
      /secrets must not enter/,
    );
    assert.equal(provider.attempts, 0);
    assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
  });
});

describe("D-CLOCK fake clock", () => {
  it("sets and advances time without sleeping", () => {
    const clock = createFakeClock("2026-01-01T00:00:00.000Z");
    assert.equal(clock.nowIso(), "2026-01-01T00:00:00.000Z");
    assert.equal(clock.advance(90_000), Date.parse("2026-01-01T00:01:30.000Z"));
    clock.set("2026-01-02T00:00:00.000Z");
    assert.equal(clock.nowIso(), "2026-01-02T00:00:00.000Z");
  });
});

describe("D-CNT instrumented counters", () => {
  it("counts only registered double activity and resets deterministically", () => {
    expectCounterCounts({ modelCalls: 1, sourceFetches: 3, meteredRequests: 3 });
    recordModelCall();
    recordSourceFetch();
    recordSourceFetch(2);
    recordMeteredRequest(3);
    assert.deepEqual(getCounters(), { modelCalls: 1, sourceFetches: 3, meteredRequests: 3 });
    assertCounterCounts();
    resetCounters();
    clearExpectedCounterCounts();
    assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
  });
});

describe("D-TICK fake tick driver", () => {
  it("mints keys and replays a tick without running its handler again", async () => {
    const clock = createFakeClock(100);
    let calls = 0;
    const driver = createFakeTickDriver({
      clock,
      handler: ({ key, now }) => {
        calls += 1;
        return { key, now };
      },
    });
    const first = await driver.run("scheduler");
    assert.equal(first.replayed, false);
    const replay = await driver.replay(first.outcome.key);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.outcome, first.outcome);
    assert.equal(calls, 1);
  });
});

describe("D-LEDGER ledger spy", () => {
  it("observes exact account and reservation deltas without changing the ledger", () => {
    const initialAccounts = [{ accountId: "global", committed: 3 }];
    const initialReservations = [{ reservationId: "r1", reserved: 2 }];
    const spy = createLedgerSpy({
      usageAccounts: initialAccounts,
      usageReservations: initialReservations,
    });
    const accounts = [{ accountId: "global", committed: 5 }];
    const reservations = [{ reservationId: "r1", reserved: 2 }, { reservationId: "r2", reserved: 1 }];
    const accountDelta = spy.observeUsageAccounts(accounts);
    const reservationDelta = spy.observeUsageReservations(reservations);
    assert.deepEqual(accountDelta.changed, [{ key: "global", before: initialAccounts[0], after: accounts[0] }]);
    assert.equal(reservationDelta.added.length, 1);
    assert.equal(reservationDelta.added[0].reservationId, "r2");
    assert.deepEqual(initialAccounts, [{ accountId: "global", committed: 3 }]);
  });
});

describe("D-HANDLE opaque display handles", () => {
  it("is stable and does not expose the principal identifier", () => {
    const handle = createDisplayHandle("principal-sensitive-id");
    assert.equal(handle, createDisplayHandle("principal-sensitive-id"));
    assert.match(handle, /^reader_[0-9a-f]{12}$/);
    assert.ok(!handle.includes("principal-sensitive-id"));
  });
});

describe("D-POL injected policy", () => {
  it("requires explicitly injected values and records their test-only source", () => {
    const policy = createInjectedPolicy("action_cap", { dailyActions: 4 });
    assert.equal(policy.source, "injected_test_fixture");
    assert.equal(policy.values.dailyActions, 4);
    assert.throws(() => createInjectedPolicy("action_cap", {}), /values are required/);
  });
});

describe("D-FIX synthetic fixtures", () => {
  it("uses reserved domains and refuses article bodies", () => {
    const fixture = createSyntheticArticleFixture();
    assert.equal(fixture.domain, "example.com");
    assert.throws(() => createSyntheticArticleFixture({ url: "https://not-reserved.test/a" }), /reserved-domain/);
    assert.throws(() => createSyntheticArticleFixture({ body: "full article" }), /article bodies/);
  });
});
