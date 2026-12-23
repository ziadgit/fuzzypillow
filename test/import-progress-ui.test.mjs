import assert from "node:assert/strict";
import test from "node:test";

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
  }

  set textContent(value) {
    this.ownText = value;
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
}

const progress = {
  state: "running",
  counts: {
    totalRecords: 50,
    processedRecords: 20,
    insertedRecords: 18,
    updatedRecords: 1,
    rejectedRecords: 1,
  },
  cursor: "offset:20",
  sourceManifestDigest: "a".repeat(64),
  errorCode: "database",
  errorSummary: "Synthetic progress error.",
  createdAt: 1,
  updatedAt: 2,
};

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
};

test("renders and clears only the authorized progress projection", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = {
    createElement: (tagName) => new FakeElement(tagName),
  };
  try {
    const ui = await import(
      "../lib/es6/src/Rescript/ImportProgress.res.mjs"
    );
    const root = new FakeElement("main");
    const mounted = ui.mountImportProgress(root);
    assert.equal(mounted.section.attributes.hidden, "");

    const outcomes = [ui.readOk(progress), ui.readDenied()];
    let invalidate = () => {};
    const source = {
      read: async () => outcomes.shift() ?? ui.readDenied(),
      subscribe: (listener) => {
        invalidate = listener;
        return () => {
          invalidate = () => {};
        };
      },
    };
    const unsubscribe = ui.subscribeToImportProgress(source, mounted);
    await flush();

    assert.equal(mounted.section.attributes.hidden, undefined);
    assert.match(mounted.status.textContent, /running/);
    assert.match(mounted.summary.textContent, /20\/50/);
    assert.match(mounted.summary.textContent, /18 inserted/);
    assert.match(mounted.error.textContent, /database/);
    assert.match(mounted.digest.textContent, /a{64}/);
    assert.doesNotMatch(root.textContent, /batchId|batchKey|sourceManifest/);

    invalidate();
    await flush();
    assert.equal(mounted.section.attributes.hidden, "");
    assert.equal(mounted.summary.textContent, "");
    assert.equal(mounted.error.textContent, "");
    assert.equal(mounted.digest.textContent, "");

    unsubscribe();
  } finally {
    globalThis.document = previousDocument;
  }
});

test("ignores stale asynchronous frames and frames after unsubscribe", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = {
    createElement: (tagName) => new FakeElement(tagName),
  };
  try {
    const ui = await import(
      "../lib/es6/src/Rescript/ImportProgress.res.mjs"
    );
    const root = new FakeElement("main");
    const mounted = ui.mountImportProgress(root);
    const resolvers = [];
    let invalidate = () => {};
    const source = {
      read: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
      subscribe: (listener) => {
        invalidate = listener;
        return () => {};
      },
    };
    const unsubscribe = ui.subscribeToImportProgress(source, mounted);
    assert.equal(resolvers.length, 1);

    invalidate();
    assert.equal(resolvers.length, 2);
    resolvers[1](ui.readOk({ ...progress, state: "newest" }));
    await flush();
    assert.match(mounted.status.textContent, /newest/);

    resolvers[0](ui.readOk({ ...progress, state: "stale" }));
    await flush();
    assert.match(mounted.status.textContent, /newest/);
    assert.doesNotMatch(mounted.status.textContent, /stale/);

    unsubscribe();
    assert.equal(mounted.section.attributes.hidden, "");
    invalidate();
    assert.equal(resolvers.length, 2);
  } finally {
    globalThis.document = previousDocument;
  }
});
