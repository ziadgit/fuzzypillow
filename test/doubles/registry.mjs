import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const TEST_DOUBLE_REGISTRY_SENTINEL = "FUZZYPILLOW_TEST_DOUBLE_REGISTRY";

const COUNTER_NAMES = Object.freeze(["modelCalls", "sourceFetches", "meteredRequests"]);
const counters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));
let expectedCounters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));

const clone = (value) => structuredClone(value);
const deepFreeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};
const zeroCounters = () => Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));

export function getCounters() {
  return Object.freeze({ ...counters });
}

export function resetCounters() {
  for (const name of COUNTER_NAMES) counters[name] = 0;
}

export function getExpectedCounters() {
  return Object.freeze({ ...expectedCounters });
}

export function expectCounterCounts(expected) {
  for (const [name, value] of Object.entries(expected ?? {})) {
    if (!COUNTER_NAMES.includes(name) || !Number.isInteger(value) || value < 0) {
      throw new TypeError(`invalid expected counter ${name}`);
    }
    expectedCounters[name] = value;
  }
}

export function clearExpectedCounterCounts() {
  expectedCounters = zeroCounters();
}

export function assertCounterCounts(expected = getExpectedCounters()) {
  const normalized = { ...zeroCounters(), ...expected };
  for (const name of COUNTER_NAMES) {
    if (!Number.isInteger(normalized[name]) || normalized[name] < 0) {
      throw new TypeError(`invalid expected counter ${name}`);
    }
  }
  const actual = getCounters();
  for (const name of COUNTER_NAMES) {
    if (actual[name] !== normalized[name]) {
      throw new Error(
        `counter invariant violated for ${name}: expected ${normalized[name]}, got ${actual[name]}`,
      );
    }
  }
  return actual;
}

const increment = (name, amount) => {
  if (!Number.isInteger(amount) || amount < 1) throw new TypeError("counter amount must be positive");
  counters[name] += amount;
};
export const recordModelCall = (amount = 1) => increment("modelCalls", amount);
export const recordSourceFetch = (amount = 1) => increment("sourceFetches", amount);
export const recordMeteredRequest = (amount = 1) => increment("meteredRequests", amount);

export function createFakeIdentityResolver({
  principals = [],
  failureMode = "none",
} = {}) {
  if (failureMode !== "none" && failureMode !== "resolver_failure") {
    throw new TypeError("identity failureMode must be none or resolver_failure");
  }
  const records = new Map();
  for (const principal of principals) {
    if (!principal.token || records.has(principal.token)) {
      throw new TypeError("fake identity tokens must be present and unique");
    }
    if (!principal.principalId) throw new TypeError("fake identity principalId is required");
    if (!["active", "inactive"].includes(principal.accountState)) {
      throw new TypeError("fake identity accountState must be active or inactive");
    }
    if (
      principal.publicDisplayHandle !== undefined &&
      typeof principal.publicDisplayHandle !== "string"
    ) {
      throw new TypeError("fake identity publicDisplayHandle must be a string");
    }
    records.set(principal.token, {
      principalId: principal.principalId,
      roles: [...(principal.roles ?? [])],
      accountState: principal.accountState,
      revoked: principal.revoked === true,
      publicDisplayHandle: principal.publicDisplayHandle,
    });
  }

  return {
    async resolveIdentity(input = {}) {
      if (failureMode === "resolver_failure") {
        const error = new Error("identity resolver unavailable");
        error.code = "identity_resolver_failed";
        throw error;
      }
      const record = records.get(input.token);
      if (!record || record.revoked) return null;
      return deepFreeze({
        principalId: record.principalId,
        roles: [...record.roles],
        accountState: record.accountState,
        ...(record.publicDisplayHandle === undefined
          ? {}
          : { publicDisplayHandle: record.publicDisplayHandle }),
      });
    },
  };
}

export function createFakeWorkOsGateway({
  subjectId = "user_01fixture",
  failureMode = "none",
} = {}) {
  if (!["none", "request_failure", "not_found"].includes(failureMode)) {
    throw new TypeError("WorkOS gateway failureMode is invalid");
  }
  if (!/^user_[A-Za-z0-9_-]{1,120}$/.test(subjectId)) {
    throw new TypeError("WorkOS gateway subjectId is invalid");
  }
  const requests = [];
  const failIfRequested = () => {
    if (failureMode === "request_failure") {
      throw new Error("synthetic WorkOS request failure");
    }
  };
  const notFound = () => {
    const error = new Error("synthetic WorkOS user not found");
    error.status = 404;
    return error;
  };
  return {
    get requests() {
      return clone(requests);
    },
    async getUser(userId) {
      requests.push({ method: "get_user", userId });
      failIfRequested();
      if (failureMode === "not_found" || userId !== subjectId) throw notFound();
      return { id: subjectId };
    },
    async deleteUser(userId) {
      requests.push({ method: "delete_user", userId });
      failIfRequested();
      if (failureMode === "not_found" || userId !== subjectId) throw notFound();
    },
    getAuthorizationUrl(input) {
      requests.push({ method: "authorization_url", input: { ...input } });
      failIfRequested();
      return "https://authkit.fixture.invalid/authorize";
    },
    async authenticateWithCode(input) {
      requests.push({ method: "authenticate_code", input: { ...input } });
      failIfRequested();
      return {
        user: { id: subjectId },
        accessToken: "fixture_access_token",
        refreshToken: "fixture_refresh_token",
      };
    },
    async authenticateWithRefreshToken(input) {
      requests.push({ method: "refresh_token", input: { ...input } });
      failIfRequested();
      return {
        user: { id: subjectId },
        accessToken: "fixture_access_token",
        refreshToken: "fixture_refresh_token",
      };
    },
  };
}

const providerOutcome = (outcome) => {
  if (!outcome || !["ok", "definitive_failure", "unknown"].includes(outcome.kind)) {
    throw new TypeError("fake provider outcome kind is invalid");
  }
  if (outcome.kind === "ok") {
    if (typeof outcome.rawOutput !== "string") {
      throw new TypeError("fake provider ok outcome requires rawOutput");
    }
    if (
      !outcome.usage ||
      !Number.isInteger(outcome.usage.inputTokens) ||
      !Number.isInteger(outcome.usage.outputTokens) ||
      outcome.usage.inputTokens < 0 ||
      outcome.usage.outputTokens < 0
    ) {
      throw new TypeError("fake provider ok outcome requires scripted token usage");
    }
  }
  if (outcome.kind === "definitive_failure" && !outcome.evidenceClass) {
    throw new TypeError("fake provider definitive failure requires evidenceClass");
  }
  if (outcome.kind === "unknown" && !outcome.stage) {
    throw new TypeError("fake provider unknown outcome requires stage");
  }
  return deepFreeze(clone(outcome));
};

export function createScriptedModelProvider({ script = [], outputCap, timeoutMs } = {}) {
  let attempts = 0;
  let scriptIndex = 0;
  const requests = [];
  return {
    get attempts() {
      return attempts;
    },
    get requests() {
      return clone(requests);
    },
    async generateOnce(request = {}) {
      if ("secret" in request || "apiKey" in request) {
        throw new TypeError("model provider secrets must not enter the double");
      }
      const cap = request.maxOutputTokens ?? outputCap;
      const timeout = request.timeoutMs ?? timeoutMs;
      if (!Number.isInteger(cap) || cap < 1 || !Number.isInteger(timeout) || timeout < 1) {
        throw new TypeError("fake provider output cap and timeout are required");
      }
      attempts += 1;
      recordModelCall();
      requests.push({ outputCap: cap, timeoutMs: timeout });
      const scripted = script[scriptIndex] ?? { kind: "unknown", stage: "missing_usage" };
      scriptIndex += 1;
      return providerOutcome(scripted);
    },
  };
}

export function createFakeClock(initialTime) {
  const parse = (value) => {
    const millis = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(millis)) throw new TypeError("fake clock time is invalid");
    return millis;
  };
  let current = parse(initialTime);
  return {
    now: () => current,
    nowIso: () => new Date(current).toISOString(),
    set(value) {
      current = parse(value);
      return current;
    },
    advance(milliseconds) {
      if (!Number.isInteger(milliseconds)) throw new TypeError("clock advance must be integer milliseconds");
      current += milliseconds;
      return current;
    },
  };
}

export function createFakeTickDriver({ clock, handler } = {}) {
  if (!clock || typeof clock.now !== "function" || typeof handler !== "function") {
    throw new TypeError("fake tick driver requires a clock and handler");
  }
  const results = new Map();
  let sequence = 0;
  const mintKey = (scope) => {
    if (!scope) throw new TypeError("tick scope is required");
    sequence += 1;
    return `tick:${scope}:${sequence}`;
  };
  const execute = async (key) => {
    if (results.has(key)) return { ...results.get(key), replayed: true };
    const fresh = deepFreeze({ outcome: await handler({ key, now: clock.now() }), replayed: false });
    results.set(key, fresh);
    return fresh;
  };
  return {
    mintKey,
    async run(scope) {
      return execute(mintKey(scope));
    },
    async replay(key) {
      if (!results.has(key)) throw new Error("unknown tick key");
      return { ...results.get(key), replayed: true };
    },
  };
}

const diffRecords = (before, after, keyName) => {
  const beforeByKey = new Map(before.map((record) => [record[keyName], record]));
  const afterByKey = new Map(after.map((record) => [record[keyName], record]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [key, record] of afterByKey) {
    if (!beforeByKey.has(key)) added.push(clone(record));
    else if (!isDeepStrictEqual(beforeByKey.get(key), record)) {
      changed.push({ key, before: clone(beforeByKey.get(key)), after: clone(record) });
    }
  }
  for (const [key, record] of beforeByKey) {
    if (!afterByKey.has(key)) removed.push(clone(record));
  }
  return { added, removed, changed };
};

export function createLedgerSpy({ usageAccounts = [], usageReservations = [] } = {}) {
  let accounts = clone(usageAccounts);
  let reservations = clone(usageReservations);
  const diffAccounts = (next) => {
    if (!Array.isArray(next)) throw new TypeError("usage accounts must be an array");
    return diffRecords(accounts, next, "accountId");
  };
  const diffReservations = (next) => {
    if (!Array.isArray(next)) throw new TypeError("usage reservations must be an array");
    return diffRecords(reservations, next, "reservationId");
  };
  return {
    snapshot: () => ({ usageAccounts: clone(accounts), usageReservations: clone(reservations) }),
    diffUsageAccounts: diffAccounts,
    diffUsageReservations: diffReservations,
    observeUsageAccounts(next) {
      const delta = diffAccounts(next);
      accounts = clone(next);
      return delta;
    },
    observeUsageReservations(next) {
      const delta = diffReservations(next);
      reservations = clone(next);
      return delta;
    },
  };
}

export function createDisplayHandle(principalId) {
  if (!principalId) throw new TypeError("principalId is required for a display handle");
  const digest = createHash("sha256")
    .update(`fuzzypillow-fake-display-handle\0${principalId}`)
    .digest("hex")
    .slice(0, 12);
  return `reader_${digest}`;
}

export function createInjectedPolicy(kind, values) {
  if (!["abuse", "pacing", "action_cap", "model"].includes(kind)) {
    throw new TypeError("injected policy kind is invalid");
  }
  if (!values || typeof values !== "object" || Array.isArray(values) || !Object.keys(values).length) {
    throw new TypeError("injected policy values are required");
  }
  return deepFreeze({ kind, source: "injected_test_fixture", values: clone(values) });
}

const RESERVED_DOMAINS = new Set(["example.com", "example.net", "example.org"]);
const reservedDomain = (hostname) =>
  [...RESERVED_DOMAINS].some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));

export function createSyntheticArticleFixture(overrides = {}) {
  const fixture = {
    sourceName: "Synthetic Fixture",
    url: "https://example.com/fuzzypillow/synthetic-article",
    title: "Synthetic article fixture",
    domain: "example.com",
    publishedAt: "2026-01-01T00:00:00.000Z",
    language: "en",
    ...overrides,
  };
  if ("body" in fixture || "content" in fixture) {
    throw new TypeError("synthetic fixtures must not contain article bodies");
  }
  const url = new URL(fixture.url);
  if (url.protocol !== "https:" || !reservedDomain(url.hostname)) {
    throw new TypeError("synthetic fixture must use a reserved-domain HTTPS URL");
  }
  if (fixture.domain !== url.hostname) throw new TypeError("synthetic fixture domain must match its URL");
  if (!fixture.title || /[\r\n]/.test(fixture.title)) {
    throw new TypeError("synthetic fixture title must be a single non-empty line");
  }
  if (Number.isNaN(Date.parse(fixture.publishedAt))) {
    throw new TypeError("synthetic fixture publishedAt is invalid");
  }
  return deepFreeze(fixture);
}
