import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import * as importBrowser from "../.artifacts/convex/importBrowser.mjs";
import * as importOperator from "../.artifacts/convex/importOperator.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { makeConvexImportProgressSource } from "../lib/es6/src/Rescript/ImportProgressSource.res.mjs";
import { mountReadingRoom } from "../lib/es6/src/Rescript/ReadingRoomUi.res.mjs";
import { prepareFixtureImport } from "../scripts/import-runner.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "importBrowser.js": async () => importBrowser,
  "importOperator.js": async () => importOperator,
};
const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const revokedAdmin = "user_01recordedrevoked";
const reader = "user_01recordedreader";
const batchKey = "fixture-v1-fa85f9168be2";
const { sourceManifest, records } = await prepareFixtureImport(
  await readFile(new URL("../fixtures/approved-50-v1.json", import.meta.url)),
);
const claimArgs = { batchKey, fixtureVersion: 1, totalRecords: 50, sourceManifest };

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
    this.writes = 0;
    this.style = { setProperty() {} };
  }

  set textContent(value) {
    this.ownText = value;
    this.writes += 1;
    this.children = [];
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  addEventListener() {}

  contains(other) {
    return other === this || this.children.some((child) => child.contains(other));
  }
}

const find = (element, predicate) => {
  if (predicate(element)) return element;
  for (const child of element.children) {
    const found = find(child, predicate);
    if (found !== undefined) return found;
  }
  return undefined;
};

const as = (t, subject) =>
  subject === null ? t : t.withIdentity({ issuer, subject });
const latest = (caller, args = {}) =>
  caller.query(makeFunctionReference("importBrowser:latestImport"), args);
const operate = (t, name, args) =>
  as(t, admin).mutation(makeFunctionReference(`importOperator:${name}Internal`), args);
const chunk = (t, start, end) =>
  operate(t, "chunk", {
    batchKey,
    cursor: start === 0 ? null : `offset:${start}`,
    records: records.slice(start, end),
  });

const setup = async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    for (const subjectId of [admin, revokedAdmin]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: subjectId === admin ? "active" : "revoked",
        grantSource: "admin_action",
        grantedBy: admin,
        ...(subjectId === admin ? {} : { revokedAt: 2, revokedBy: admin }),
        createdAt: 1,
      });
    }
  });
  return t;
};
const revoke = (t) =>
  t.run(async (ctx) => {
    const grants = await ctx.db.query("principalRoles").take(10);
    await ctx.db.patch(
      "principalRoles",
      grants.find((grant) => grant.subjectId === admin)._id,
      { state: "revoked", revokedAt: 3, revokedBy: admin },
    );
  });

/** The reading room as `subject` sees it, over the real published query. */
const open = async (t, subject) => {
  const body = new FakeElement("body");
  globalThis.document = {
    activeElement: body,
    createElement: (tagName) => new FakeElement(tagName),
    getElementById: () => null,
  };
  let auth = subject === null ? "SignedOut" : "SignedIn";
  let caller = as(t, subject);
  const authListeners = new Set();
  const live = new Set();
  const opened = [];
  const subscribeAuth = (listener) => {
    authListeners.add(listener);
    listener(auth);
    return () => authListeners.delete(listener);
  };
  const idle = () => () => {};
  const root = body.appendChild(new FakeElement("main"));
  const handle = mountReadingRoom(
    root,
    {
      subscribeFeed: idle,
      subscribeLibrary: idle,
      subscribeThread: idle,
      subscribePublishedTheme: idle,
      subscribeStatus: idle,
      submitComment: async () => ({ ok: false }),
      subscribeAuth,
      initializeAuth: async () => {},
      signIn: async () => {},
      signOut() {},
      close() {},
    },
    ...Array(mountReadingRoom.length - 7).fill(undefined),
    makeConvexImportProgressSource(
      {
        onUpdate(query, args, onValue, onError) {
          assert.equal(getFunctionName(query), "importBrowser:latestImport");
          assert.deepEqual(args, {});
          const entry = { onValue, onError };
          live.add(entry);
          opened.push(entry);
          return () => live.delete(entry);
        },
      },
      subscribeAuth,
    ),
  );
  const section = find(
    root,
    (element) => element.attributes["aria-labelledby"] === "import-progress-heading",
  );
  const line = (name) =>
    find(section, (element) => element.attributes["data-role"] === `import-progress-${name}`);
  const view = {
    handle,
    live,
    opened,
    section,
    line,
    text: (name) => line(name).textContent,
    isHidden: () => section.attributes.hidden !== undefined,
    setAuth: (next) => {
      auth = next;
      caller = as(t, next === "SignedIn" ? subject : null);
      for (const listener of [...authListeners]) listener(next);
    },
    sync: async () => {
      for (const entry of [...live]) {
        const outcome = await latest(caller).then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
        if ("value" in outcome) entry.onValue(outcome.value);
        else entry.onError(outcome.error);
      }
    },
    assertCleared: (message) => {
      assert.equal(view.isHidden(), true, message);
      assert.equal(section.textContent, "Import progress (admin)", message);
    },
  };
  await view.sync();
  return view;
};

let originalFetch;
let originalClientId;
let originalDocument;
let networkCalls;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalDocument = globalThis.document;
  originalClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network access is forbidden in import-progress tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.document = originalDocument;
  if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = originalClientId;
  assert.equal(networkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("shows an admin each step of an import live", async () => {
  const t = await setup();
  const view = await open(t, admin);
  assert.equal(view.isHidden(), false);
  assert.equal(view.text("status"), "Nothing has been imported yet.");

  await operate(t, "claim", claimArgs);
  await view.sync();
  assert.equal(
    view.text("status"),
    "Import running. 0 of 50 records processed: 0 added, 0 already on the shelf, 0 rejected.",
  );
  await chunk(t, 0, 10);
  await view.sync();
  assert.match(view.text("status"), /^Import running\. 10 of 50 .* 10 added/);

  for (let start = 10; start < 50; start += 10) await chunk(t, start, start + 10);
  await view.sync();
  const completed =
    "Import completed. 50 of 50 records processed: 50 added, 0 already on the shelf, 0 rejected.";
  assert.equal(view.text("status"), completed);
  assert.match(view.text("updated"), /^Last change: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  assert.match(view.text("digest"), /[0-9a-f]{64}$/);
  assert.equal(view.text("error"), "");

  // Repeating the import changes nothing, so nothing is announced again.
  const { writes } = view.line("status");
  await operate(t, "claim", claimArgs);
  await view.sync();
  assert.equal(view.text("status"), completed);
  assert.equal(view.line("status").writes, writes);
});

test("shows a failure and its reason, then the resumed import", async () => {
  const t = await setup();
  const view = await open(t, admin);
  await operate(t, "claim", claimArgs);
  await chunk(t, 0, 10);
  await operate(t, "markFailed", {
    batchKey,
    errorCode: "database",
    errorSummary: "Synthetic <b>failure</b>.",
  });
  await view.sync();
  assert.match(view.text("status"), /^Import failed\. 10 of 50/);
  assert.equal(view.text("error"), "Reason: database. Synthetic <b>failure</b>.");
  assert.equal(view.line("error").children.length, 0);

  await operate(t, "resume", claimArgs);
  await view.sync();
  assert.match(view.text("status"), /^Import running\. 10 of 50/);
  assert.equal(view.text("error"), "");
});

test("follows the import that changed last, in whatever state", async () => {
  const t = await setup();
  await operate(t, "claim", claimArgs);
  await t.run(async (ctx) => {
    const [batch] = await ctx.db.query("importBatches").take(1);
    const { _id, _creationTime, ...fields } = batch;
    await ctx.db.patch("importBatches", _id, { updatedAt: 30, processedRecords: 3 });
    for (const [index, state] of ["pending", "completed", "failed", "cancelled"].entries()) {
      await ctx.db.insert("importBatches", {
        ...fields,
        batchKey: `fixture-v1-00000000000${index}`,
        state,
        updatedAt: 20 + index,
      });
    }
  });
  const view = await open(t, admin);
  assert.match(view.text("status"), /^Import running\. 3 of 50/);
  for (const [index, state] of ["pending", "completed", "failed", "cancelled"].entries()) {
    await t.run(async (ctx) => {
      const batches = await ctx.db.query("importBatches").take(10);
      const batch = batches.find((row) => row.state === state);
      await ctx.db.patch("importBatches", batch._id, { updatedAt: 40 + index });
    });
    assert.equal((await latest(as(t, admin))).state, state);
  }
});

test("sends only the allowed fields", async () => {
  const t = await setup();
  await operate(t, "claim", claimArgs);
  await chunk(t, 0, 10);
  const running = await latest(as(t, admin));
  const allowed = ["counts", "createdAt", "cursor", "sourceManifestDigest", "state", "updatedAt"];
  assert.deepEqual(Object.keys(running).sort(), allowed);
  await operate(t, "markFailed", { batchKey, errorCode: "database", errorSummary: "Stopped." });
  const failed = await latest(as(t, admin));
  assert.deepEqual(Object.keys(failed).sort(), [...allowed, "errorCode", "errorSummary"].sort());
  for (const frame of [running, failed]) {
    const text = JSON.stringify(frame);
    for (const hidden of [batchKey, "batchId", "Note", records[0].title, sourceManifest[0].sourceName]) {
      assert.equal(text.includes(hidden), false, hidden);
    }
  }
});

test("gives everyone else the same denial and no import surface", async () => {
  const t = await setup();
  const denials = [];
  const tryAll = async () => {
    for (const subject of [null, reader, revokedAdmin]) {
      await assert.rejects(latest(as(t, subject)), (error) => {
        denials.push(JSON.stringify(error.data));
        return true;
      });
      const view = await open(t, subject);
      view.assertCleared(String(subject));
      view.handle.destroy();
    }
  };
  await tryAll();
  await operate(t, "claim", claimArgs);
  await tryAll();
  assert.equal(denials.length, 6);
  assert.equal(new Set(denials).size, 1);
  assert.equal(JSON.parse(denials[0]).code, "denied");
});

test("clears on sign-out, lost access, and destroy, and ignores late frames", async () => {
  for (const end of ["sign-out", "revocation", "destroy"]) {
    const t = await setup();
    await operate(t, "claim", claimArgs);
    const view = await open(t, admin);
    const frame = await latest(as(t, admin));
    assert.equal(view.isHidden(), false, end);
    if (end === "sign-out") {
      view.setAuth("SignedOut");
    } else if (end === "revocation") {
      await revoke(t);
      await view.sync();
    } else {
      view.handle.destroy();
    }
    view.assertCleared(end);
    if (end === "revocation") {
      await view.sync();
    } else {
      assert.equal(view.live.size, 0, end);
      view.opened[0].onValue(frame);
      view.opened[0].onError(new Error("late"));
    }
    view.assertCleared(end);
    if (end === "sign-out") {
      view.setAuth("SignedIn");
      await view.sync();
      assert.match(view.text("status"), /^Import running/);
    }
  }
});

test("keeps the last figures but says so when a refresh fails", async () => {
  const t = await setup();
  const view = await open(t, admin);
  await operate(t, "claim", claimArgs);
  await view.sync();
  const status = view.text("status");
  view.opened[0].onError(new Error("server error"));
  assert.equal(view.text("status"), status);
  assert.match(view.text("notice"), /could not be refreshed/);
  await view.sync();
  assert.equal(view.text("notice"), "");
});

test("labels the section and announces only its short lines", async () => {
  const t = await setup();
  const view = await open(t, admin);
  const heading = find(view.section, (element) => element.tagName === "h2");
  assert.equal(heading.attributes.id, "import-progress-heading");
  assert.equal(view.section.attributes["aria-live"], undefined);
  for (const name of ["status", "error", "notice"]) {
    assert.equal(view.line(name).attributes.role, "status", name);
    assert.equal(view.line(name).attributes["aria-live"], "polite", name);
  }
  for (const name of ["updated", "digest"]) {
    assert.equal(view.line(name).attributes["aria-live"], undefined, name);
  }
});
