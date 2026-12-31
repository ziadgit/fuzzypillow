import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName } from "convex/server";
import { getCounters } from "./doubles/registry.mjs";

class FakeElement {
  constructor(tagName, ownerDocument = null) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
    this.value = "";
    this.listeners = new Map();
    this.properties = {};
    this.style = {
      setProperty: (name, value) => {
        this.properties[name] = value;
      },
    };
  }

  set textContent(value) {
    const focused = this.ownerDocument?.activeElement;
    if (focused && this.children.some((child) => findAll(child, (each) => each === focused).length)) {
      this.ownerDocument.activeElement = null;
    }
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

  contains(element) {
    return element === this || this.children.some((child) => child.contains(element));
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
    // A browser moves focus off a control that becomes disabled.
    if (name === "disabled" && this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
    if (name === "id" && this.ownerDocument !== null) {
      this.ownerDocument._register(value, this);
    }
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  get id() {
    return this.attributes.id;
  }

  focus() {
    if (this.ownerDocument !== null) {
      this.ownerDocument.activeElement = this;
    }
  }

  addEventListener(name, listener) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  click() {
    for (const listener of this.listeners.get("click") ?? []) {
      listener({ type: "click", preventDefault() {} });
    }
  }

  change() {
    for (const listener of this.listeners.get("change") ?? []) {
      listener({ type: "change", preventDefault() {} });
    }
  }
}

const findAll = (element, predicate, matches = []) => {
  if (predicate(element)) matches.push(element);
  for (const child of element.children) {
    findAll(child, predicate, matches);
  }
  return matches;
};

const findByAttribute = (root, name, value) =>
  findAll(root, (element) => element.attributes[name] === value)[0] ?? null;

const findById = (root, id) => findByAttribute(root, "id", id);

const findByText = (root, text) =>
  findAll(root, (element) => element.textContent === text)[0] ?? null;

const installDom = () => {
  const previousDocument = globalThis.document;
  const elements = new Map();
  const fakeDocument = {
    activeElement: undefined,
    createElement: (tagName) => new FakeElement(tagName, fakeDocument),
    getElementById: (id) => elements.get(id) ?? null,
    _register: (id, element) => elements.set(id, element),
  };
  globalThis.document = fakeDocument;
  return () => {
    globalThis.document = previousDocument;
  };
};

const createReadingServer = () => {
  const themeSubscribers = new Set();
  const authSubscribers = new Set();
  const statusSubscribers = new Set();
  let authStatus = "SignedIn";
  let closeCount = 0;
  const source = () => ({
    subscribeFeed: () => () => {},
    subscribeLibrary: () => () => {},
    subscribeThread: () => () => {},
    subscribePublishedTheme: (onFrame) => {
      themeSubscribers.add(onFrame);
      return () => themeSubscribers.delete(onFrame);
    },
    submitComment: async () => ({ ok: false, code: "network_error" }),
    subscribeStatus: (onStatus) => {
      statusSubscribers.add(onStatus);
      return () => statusSubscribers.delete(onStatus);
    },
    subscribeAuth: (onStatus) => {
      authSubscribers.add(onStatus);
      onStatus(authStatus);
      return () => authSubscribers.delete(onStatus);
    },
    initializeAuth: async () => {},
    signIn: async () => {
      authStatus = "Working";
      for (const subscriber of authSubscribers) subscriber(authStatus);
    },
    signOut: () => {
      authStatus = "SignedOut";
      for (const subscriber of authSubscribers) subscriber(authStatus);
    },
    close: () => {
      closeCount += 1;
    },
  });
  return {
    source,
    publishTheme: (frame) => {
      for (const subscriber of themeSubscribers) subscriber(frame);
    },
    setAuthStatus: (status) => {
      authStatus = status;
      for (const subscriber of authSubscribers) subscriber(status);
    },
    get closeCount() {
      return closeCount;
    },
  };
};

const createAdminServer = ({ draftFrame, history = [], draftError } = {}) => {
  const calls = {
    save: [],
    discard: 0,
    publish: 0,
    revert: [],
  };
  let saveResult = {
    ok: true,
    value: { draftUpdatedAt: 1, warnings: [] },
  };
  let deferNextSave = false;
  let resolveDeferredSave = null;
  let publishResult = {
    ok: true,
    value: { versionNumber: 1, publishedAt: 1 },
  };
  let revertResult = {
    ok: true,
    value: { versionNumber: 2, revertedFromVersionId: "themeVersions|old" },
  };
  const draftSubscribers = new Set();
  const source = {
    subscribeDraft: (onDraft, onError) => {
      const entry = { onDraft, onError };
      draftSubscribers.add(entry);
      if (draftError !== undefined) onError(draftError);
      else if (draftFrame !== undefined) onDraft(draftFrame);
      return () => {
        draftSubscribers.delete(entry);
      };
    },
    listHistory: async () => ({
      ok: true,
      value: { items: history, nextCursor: null },
    }),
    saveDraft: (tokens) => {
      calls.save.push(tokens);
      if (deferNextSave) {
        deferNextSave = false;
        return new Promise((resolve) => {
          resolveDeferredSave = () => resolve(saveResult);
        });
      }
      return Promise.resolve(saveResult);
    },
    discardDraft: async () => {
      calls.discard += 1;
      return { ok: true, value: { state: "discarded" } };
    },
    publishDraft: async () => {
      calls.publish += 1;
      return publishResult;
    },
    revertVersion: async (versionNumber) => {
      calls.revert.push(versionNumber);
      return revertResult;
    },
  };
  return {
    source,
    calls,
    setSaveResult: (result) => {
      saveResult = result;
    },
    deferSave: () => {
      deferNextSave = true;
    },
    resolveSave: () => {
      resolveDeferredSave?.();
      resolveDeferredSave = null;
    },
    setPublishResult: (result) => {
      publishResult = result;
    },
    setRevertResult: (result) => {
      revertResult = result;
    },
    failDraft: (failure) => {
      for (const subscriber of draftSubscribers) subscriber.onError(failure);
    },
  };
};

const preset = () => ({
  schemaVersion: 1,
  palette: {
    background: "#F5EFE3",
    surface: "#FCF8EE",
    ink: "#191512",
    inkMuted: "#4E463A",
    accent: "#9C2F1D",
    accentInk: "#F5EFE3",
    rule: "#3A342B",
    focus: "#1C4B9B",
  },
  typography: {
    heading: "geometric",
    body: "sans",
    scaleRatio: 1.25,
    baseFontSizePx: 16,
  },
  spacing: { scale: "normal", measure: "normal" },
  border: { weightPx: 2 },
  density: "comfortable",
  accents: { geometry: "circle" },
});

const flushPromises = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in theme editor tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("composes the public and admin theme sources over one authenticated client", async () => {
  const appSources = await import(
    "../lib/es6/src/Rescript/ConvexAppSource.res.mjs"
  );
  const updates = [];
  const client = {
    onUpdate(reference) {
      updates.push(getFunctionName(reference));
      return () => {};
    },
    setAuth() {},
    subscribeToConnectionState() {
      return () => {};
    },
    close: async () => {},
  };
  const sources = appSources.makeConvexAppSource(client, client);
  const stopPublic = sources.readingRoom.subscribePublishedTheme(() => {}, () => {});
  const stopAdmin = sources.adminTheme.subscribeDraft(() => {}, () => {});
  assert.deepEqual(updates, [
    "themes:publishedTheme",
    "adminThemes:adminThemeDraft",
  ]);
  stopPublic();
  stopAdmin();
});

test("keeps the working-copy preview local and renders every representative surface", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    const admin = createAdminServer();
    const root = new FakeElement("main");
    const observerRoot = new FakeElement("main");
    const handle = ui.mountReadingRoom(root, reading.source(), admin.source);
    const observerHandle = ui.mountReadingRoom(observerRoot, reading.source());
    await flushPromises();
    const publishedTokens = preset();
    publishedTokens.palette.background = "#FFFFFF";
    publishedTokens.palette.surface = "#FFFFFF";
    reading.publishTheme({
      state: "published",
      versionNumber: 1,
      tokens: publishedTokens,
      publishedAt: 1,
    });

    const preview = findByAttribute(root, "data-theme-preview", "true");
    assert.ok(preview);
    const warningPanel = findByAttribute(root, "data-role", "theme-contrast-warnings");
    assert.match(warningPanel.textContent, /AAA information target is 7:1/);
    assert.equal(Object.keys(preview.properties).length, 21);
    assert.equal(root.properties["--b-background"], "#FFFFFF");
    assert.equal(observerRoot.properties["--b-background"], "#FFFFFF");

    const background = findById(root, "theme-background");
    assert.ok(background);
    background.value = "#EEEAE0";
    background.change();

    assert.equal(preview.properties["--b-background"], "#EEEAE0");
    assert.equal(root.properties["--b-background"], "#FFFFFF");
    assert.equal(observerRoot.properties["--b-background"], "#FFFFFF");
    assert.equal(admin.calls.save.length, 0);
    assert.equal(admin.calls.publish, 0);
    assert.match(
      findAll(root, (element) => element.attributes.role === "status").find(
        (element) => element.textContent === "Preview updated.",
      ).textContent,
      /Preview updated/,
    );

    admin.deferSave();
    findByText(root, "Save draft").click();
    await flushPromises();
    const surface = findById(root, "theme-surface");
    surface.value = "#EEEEEE";
    surface.change();
    admin.resolveSave();
    await flushPromises();
    assert.equal(admin.calls.save[0].palette.background, "#EEEAE0");
    assert.equal(admin.calls.save[0].palette.surface, "#FFFFFF");
    assert.equal(admin.calls.save[0].schemaVersion, 1);
    assert.deepEqual(Object.keys(admin.calls.save[0]).sort(), [
      "accents",
      "border",
      "density",
      "palette",
      "schemaVersion",
      "spacing",
      "typography",
    ]);
    assert.equal(findByText(root, "Publish saved draft").attributes.disabled, "");
    findByText(root, "Discard saved draft").click();
    await flushPromises();
    assert.equal(admin.calls.discard, 1);
    assert.equal(preview.properties["--b-background"], "#FFFFFF");
    assert.equal(findByText(root, "Publish saved draft").attributes.disabled, "");

    for (const role of [
      "preview-heading",
      "preview-feed-item",
      "preview-source-link",
      "preview-source-name",
      "preview-domain",
      "preview-label",
      "preview-reason",
      "preview-comment-count",
      "preview-library-row",
      "preview-accent-control",
      "preview-focus-sample",
      "preview-rule-separator",
      "preview-geometry-accent",
    ]) {
      assert.ok(findByAttribute(root, "data-role", role), role);
    }
    const feed = findByAttribute(root, "data-role", "preview-feed-item");
    assert.match(feed.textContent, /A quiet tool worth reading/);
    assert.match(feed.textContent, /Sample Notes/);
    assert.match(feed.textContent, /sample\.invalid/);
    assert.match(feed.textContent, /AI agent/);
    assert.match(feed.textContent, /restrained reason/);
    assert.match(feed.textContent, /2 comments/);
    const geometry = findByAttribute(root, "data-role", "preview-geometry-accent");
    assert.equal(geometry.attributes["aria-hidden"], "true");

    handle.destroy();
    observerHandle.destroy();
    assert.equal(reading.closeCount, 2);
  } finally {
    restore();
  }
});

test("exposes named keyboard controls, readable contrast feedback, and reduced motion", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    const admin = createAdminServer();
    const root = new FakeElement("main");
    const handle = ui.mountReadingRoom(root, reading.source(), admin.source);
    await flushPromises();

    const panel = findById(root, "theme-editor-panel");
    assert.ok(panel);
    const labels = findAll(panel, (element) => element.tagName === "label");
    const editorControls = findAll(
      panel,
      (element) => element.tagName === "input" || element.tagName === "select",
    );
    for (const control of editorControls) {
      const label = labels.find((candidate) => candidate.attributes.for === control.id);
      assert.ok(label, `missing label for ${control.id}`);
      assert.ok(label.textContent.trim().length > 0);
      assert.equal(control.attributes.tabindex, undefined);
      control.focus();
      assert.equal(globalThis.document.activeElement, control);
    }
    const editorButtons = findAll(panel, (element) => element.tagName === "button");
    for (const button of editorButtons) {
      assert.ok(button.textContent.trim().length > 0);
      assert.ok(["button", "submit"].includes(button.attributes.type));
      button.focus();
      assert.equal(globalThis.document.activeElement, button);
    }
    assert.ok(editorControls.length >= 17);
    assert.ok(editorButtons.length >= 8);

    const focusSample = findByAttribute(panel, "data-role", "preview-focus-sample");
    focusSample.focus();
    assert.equal(globalThis.document.activeElement, focusSample);

    const background = findById(root, "theme-background");
    background.value = "#FFFFFF";
    background.change();
    const ink = findById(root, "theme-ink");
    ink.value = "#777777";
    ink.change();
    const errors = findByAttribute(root, "data-role", "theme-errors");
    assert.match(errors.textContent, /ink\/background/);
    assert.match(errors.textContent, /\d+\.\d+:1/);
    assert.match(errors.textContent, /minimum is 4\.5:1/);

    background.value = "url(https://example.invalid/font.woff2)";
    background.change();
    const preview = findByAttribute(root, "data-theme-preview", "true");
    assert.equal(preview.properties["--b-background"], "#F5EFE3");
    assert.match(errors.textContent, /Token palette\.background/);
    assert.match(errors.textContent, /six-digit hex color/);

    admin.setSaveResult({
      ok: false,
      failure: {
        kind: "TokensInvalid",
        code: "tokens_invalid",
        message: "The theme tokens are invalid.",
        details: {
          issues: [{ path: "palette.accent", code: "bad_color" }],
        },
      },
    });
    findByText(root, "Save draft").click();
    await flushPromises();
    assert.match(errors.textContent, /Token palette\.accent/);
    assert.match(errors.textContent, /six-digit hex color/);
    assert.doesNotMatch(errors.textContent, /^bad_color$/m);

    const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.match(css, /outline:\s*2px solid var\(--b-focus\)/);
    assert.doesNotMatch(css, /transition:\s*(?!none)/i);
    assert.doesNotMatch(css, /@import|@font-face|url\s*\(/i);

    handle.destroy();
  } finally {
    restore();
  }
});

test("renders history state and sends publish/revert updates to two live observers", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    const publishedTokens = preset();
    publishedTokens.palette.background = "#FFFFFF";
    publishedTokens.palette.surface = "#FFFFFF";
    const oldTokens = preset();
    const revertedTokens = preset();
    revertedTokens.palette.background = "#EEEAE0";
    revertedTokens.palette.surface = "#EEEAE0";
    const history = [
      {
        versionNumber: 2,
        publishedAt: 2,
        tokens: publishedTokens,
        isCurrent: true,
      },
      {
        versionNumber: 1,
        publishedAt: 1,
        tokens: revertedTokens,
        isCurrent: false,
      },
    ];
    const admin = createAdminServer({
      draftFrame: {
        state: "saved",
        draftTokens: oldTokens,
        draftUpdatedAt: 1,
        draftUpdatedByHandle: "reader_fixture",
      },
      history,
    });
    const firstRoot = new FakeElement("main");
    const secondRoot = new FakeElement("main");
    const firstHandle = ui.mountReadingRoom(
      firstRoot,
      reading.source(),
      admin.source,
    );
    const secondHandle = ui.mountReadingRoom(secondRoot, reading.source());
    await flushPromises();

    const historyList = findByAttribute(firstRoot, "data-role", "theme-history");
    assert.match(historyList.textContent, /Version 2 \(current\)/);
    assert.match(historyList.textContent, /Version 1/);
    const currentRow = findByAttribute(historyList, "data-version-number", "2");
    const currentButton = findAll(
      currentRow,
      (element) => element.attributes["data-role"] === "revert-theme-version",
    )[0];
    assert.equal(currentButton.attributes.disabled, "");

    const publish = findByText(firstRoot, "Publish saved draft");
    assert.equal(publish.attributes.disabled, undefined);
    publish.click();
    await flushPromises();
    assert.equal(admin.calls.publish, 1);
    reading.publishTheme({
      state: "published",
      versionNumber: 3,
      tokens: oldTokens,
      publishedAt: 3,
    });
    assert.equal(firstRoot.properties["--b-background"], "#F5EFE3");
    assert.equal(secondRoot.properties["--b-background"], "#F5EFE3");

    const oldRow = findByAttribute(historyList, "data-version-number", "1");
    const revert = findAll(
      oldRow,
      (element) => element.attributes["data-role"] === "revert-theme-version",
    )[0];
    revert.click();
    await flushPromises();
    assert.deepEqual(admin.calls.revert, [1]);
    reading.publishTheme({
      state: "published",
      versionNumber: 4,
      tokens: revertedTokens,
      publishedAt: 4,
    });
    assert.equal(firstRoot.properties["--b-background"], "#EEEAE0");
    assert.equal(secondRoot.properties["--b-background"], "#EEEAE0");

    firstHandle.destroy();
    secondHandle.destroy();
    assert.equal(reading.closeCount, 2);
  } finally {
    restore();
  }
});

test("defers admin reads until signed in and clears privileged state on sign-out or denial", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    reading.setAuthStatus("SignedOut");
    const savedTokens = preset();
    savedTokens.palette.background = "#EEEAE0";
    const history = [
      { versionNumber: 1, publishedAt: 1, tokens: preset(), isCurrent: true },
    ];
    const admin = createAdminServer({
      draftFrame: {
        state: "saved",
        draftTokens: savedTokens,
        draftUpdatedAt: 1,
        draftUpdatedByHandle: "reader_fixture",
      },
      history,
    });
    let historyReads = 0;
    let draftSubscriptions = 0;
    const source = {
      ...admin.source,
      subscribeDraft: (...args) => {
        draftSubscriptions += 1;
        return admin.source.subscribeDraft(...args);
      },
      listHistory: (...args) => {
        historyReads += 1;
        return admin.source.listHistory(...args);
      },
    };
    const root = new FakeElement("main");
    const handle = ui.mountReadingRoom(root, reading.source(), source);
    await flushPromises();
    assert.equal(historyReads, 0);
    assert.equal(draftSubscriptions, 0);
    assert.equal(findByText(root, "Publish saved draft").attributes.disabled, "");

    reading.setAuthStatus("SignedIn");
    await flushPromises();
    assert.equal(historyReads, 1);
    assert.equal(draftSubscriptions, 1);
    assert.equal(findByText(root, "Discard saved draft").attributes.disabled, undefined);
    assert.match(
      findByAttribute(root, "data-role", "theme-history").textContent,
      /Version 1 \(current\)/,
    );
    const preview = findByAttribute(root, "data-theme-preview", "true");
    assert.equal(preview.properties["--b-background"], "#EEEAE0");

    reading.setAuthStatus("SignedOut");
    await flushPromises();
    assert.equal(findByText(root, "Discard saved draft").attributes.disabled, "");
    assert.equal(findByText(root, "Publish saved draft").attributes.disabled, "");
    assert.equal(findByAttribute(root, "data-role", "theme-history").textContent, "");
    assert.equal(preview.properties["--b-background"], "#F5EFE3");

    reading.setAuthStatus("SignedIn");
    await flushPromises();
    admin.failDraft({
      kind: "Denied",
      code: "denied",
      message: "Administrator access is required.",
    });
    assert.equal(findByText(root, "Discard saved draft").attributes.disabled, "");
    assert.equal(findByAttribute(root, "data-role", "theme-history").textContent, "");
    assert.match(
      findByAttribute(root, "data-role", "theme-errors").textContent,
      /Administrator access is required/,
    );
    const retry = findByText(root, "Retry administrator access");
    assert.equal(retry.attributes.hidden, undefined);
    reading.setAuthStatus("SignedOut");
    await flushPromises();
    assert.equal(retry.attributes.hidden, "");
    reading.setAuthStatus("SignedIn");
    await flushPromises();
    admin.failDraft({
      kind: "Denied",
      code: "denied",
      message: "Administrator access is required.",
    });
    assert.equal(retry.attributes.hidden, undefined);
    retry.click();
    await flushPromises();
    assert.equal(retry.attributes.hidden, "");
    assert.match(
      findByAttribute(root, "data-role", "theme-history").textContent,
      /Version 1 \(current\)/,
    );
    assert.equal(preview.properties["--b-background"], "#EEEAE0");
    handle.destroy();
  } finally {
    restore();
  }
});

test("says it is loading only until the first draft and history answer", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ThemeEditorUi.res.mjs");
    const loading = "Signed in. Loading the admin theme editor.";
    const signedOut = "Sign in with email to administer the theme.";
    const denied = {
      kind: "Denied",
      code: "denied",
      message: "Administrator access is required.",
    };
    const offline = {
      kind: "NetworkError",
      code: "network_error",
      message: "The theme request could not be completed.",
    };
    const loadedHistory = { ok: true, value: { items: [], nextCursor: null } };
    const emptyDraft = ({ onDraft }) => onDraft({ state: "empty" });
    const cases = [
      { name: "loaded", draft: emptyDraft, history: loadedHistory },
      {
        name: "history denied",
        history: { ok: false, failure: denied },
        message: /Administrator access is required/,
      },
      {
        name: "draft denied",
        draft: ({ onError }) => onError(denied),
        message: /Administrator access is required/,
      },
      {
        name: "history failed",
        draft: emptyDraft,
        history: { ok: false, failure: offline },
        message: /The theme request could not be completed/,
      },
      {
        name: "draft failed",
        draft: ({ onError }) => onError(offline),
        history: loadedHistory,
        message: /The theme request could not be completed/,
      },
    ];
    for (const { name, draft, history, message } of cases) {
      const reading = createReadingServer();
      reading.setAuthStatus("SignedOut");
      const drafts = [];
      const histories = [];
      const source = {
        ...createAdminServer().source,
        subscribeDraft: (onDraft, onError) => {
          drafts.push({ onDraft, onError });
          return () => {};
        },
        listHistory: () => new Promise((resolve) => histories.push(resolve)),
      };
      const root = new FakeElement("main");
      const handle = ui.mountThemeEditor(root, reading.source(), source);
      const status = findByText(root, signedOut);
      const texts = [];
      Object.defineProperty(status, "textContent", {
        get: () => status.ownText,
        set: (value) => {
          status.ownText = value;
          texts.push(value);
        },
      });

      reading.setAuthStatus("SignedIn");
      reading.setAuthStatus("SignedIn");
      await flushPromises();
      assert.deepEqual(texts, [loading], name);
      if (draft && history) {
        draft(drafts.at(-1));
        assert.deepEqual(texts, [loading], name);
        histories.at(-1)(history);
      } else if (draft) {
        draft(drafts.at(-1));
      } else {
        histories.at(-1)(history);
      }
      await flushPromises();
      assert.deepEqual(texts, [loading, "Signed in."], name);
      if (message) {
        assert.match(
          findByAttribute(root, "data-role", "theme-errors").textContent,
          message,
          name,
        );
      }
      emptyDraft(drafts.at(-1));
      reading.setAuthStatus("SignedIn");
      await flushPromises();
      assert.deepEqual(texts, [loading, "Signed in."], name);

      reading.setAuthStatus("SignedOut");
      assert.equal(status.textContent, signedOut);
      reading.setAuthStatus("SignedIn");
      assert.equal(status.textContent, loading);
      reading.setAuthStatus("SignedOut");
      emptyDraft(drafts.at(-1));
      histories.at(-1)(loadedHistory);
      await flushPromises();
      assert.equal(status.textContent, signedOut);
      handle.destroy();
    }
  } finally {
    restore();
  }
});

test("applies history current state and its version floor atomically", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    const historyTokens = preset();
    historyTokens.palette.background = "#EEEAE0";
    historyTokens.palette.surface = "#EEEAE0";
    const admin = createAdminServer({
      history: [
        {
          versionNumber: 4,
          publishedAt: 4,
          tokens: historyTokens,
          isCurrent: true,
        },
      ],
    });
    const root = new FakeElement("main");
    const handle = ui.mountReadingRoom(root, reading.source(), admin.source);
    await flushPromises();
    const preview = findByAttribute(root, "data-theme-preview", "true");
    assert.equal(preview.properties["--b-background"], "#EEEAE0");
    assert.equal(findById(root, "theme-background").value, "#EEEAE0");
    const older = preset();
    older.palette.background = "#FFFFFF";
    older.palette.surface = "#FFFFFF";
    reading.publishTheme({
      state: "published",
      versionNumber: 5,
      tokens: { schemaVersion: 2 },
      publishedAt: 5,
    });
    assert.equal(preview.properties["--b-background"], "#F5EFE3");
    reading.publishTheme({
      state: "published",
      versionNumber: 3,
      tokens: older,
      publishedAt: 3,
    });
    assert.equal(preview.properties["--b-background"], "#F5EFE3");
    handle.destroy();
  } finally {
    restore();
  }
});

test("ignores stale public frames and falls back to the preset for invalid frames in the editor", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    const admin = createAdminServer();
    const root = new FakeElement("main");
    const handle = ui.mountReadingRoom(root, reading.source(), admin.source);
    await flushPromises();
    const preview = findByAttribute(root, "data-theme-preview", "true");
    const newer = preset();
    newer.palette.background = "#FFFFFF";
    newer.palette.surface = "#FFFFFF";
    const older = preset();
    older.palette.background = "#EEEAE0";
    older.palette.surface = "#EEEAE0";
    reading.publishTheme({ state: "published", versionNumber: 2, tokens: newer, publishedAt: 2 });
    assert.equal(preview.properties["--b-background"], "#FFFFFF");
    reading.publishTheme({ state: "published", versionNumber: 1, tokens: older, publishedAt: 1 });
    assert.equal(preview.properties["--b-background"], "#FFFFFF");
    reading.publishTheme({
      state: "published",
      versionNumber: 3,
      tokens: { schemaVersion: 2 },
      publishedAt: 3,
    });
    assert.equal(preview.properties["--b-background"], "#F5EFE3");
    reading.publishTheme({
      state: "published",
      versionNumber: 2,
      tokens: older,
      publishedAt: 2,
    });
    assert.equal(preview.properties["--b-background"], "#F5EFE3");
    handle.destroy();
  } finally {
    restore();
  }
});

test("disables every revert control while an action is pending and sends one revert", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    const history = [
      { versionNumber: 3, publishedAt: 3, tokens: preset(), isCurrent: true },
      { versionNumber: 2, publishedAt: 2, tokens: preset(), isCurrent: false },
      { versionNumber: 1, publishedAt: 1, tokens: preset(), isCurrent: false },
    ];
    const admin = createAdminServer({ history });
    let release;
    admin.source.revertVersion = (versionNumber) => {
      admin.calls.revert.push(versionNumber);
      return new Promise((resolve) => {
        release = () =>
          resolve({
            ok: true,
            value: { versionNumber: 4, revertedFromVersionId: "themeVersions|two" },
          });
      });
    };
    const root = new FakeElement("main");
    const handle = ui.mountReadingRoom(root, reading.source(), admin.source);
    await flushPromises();
    const reverts = findAll(
      root,
      (element) => element.attributes["data-role"] === "revert-theme-version",
    );
    const enabled = reverts.filter((button) => button.attributes.disabled === undefined);
    assert.equal(enabled.length, 2);
    enabled[0].click();
    enabled[0].click();
    enabled[1].click();
    assert.deepEqual(admin.calls.revert, [2]);
    assert.ok(reverts.every((button) => button.attributes.disabled === ""));
    release();
    await flushPromises();
    handle.destroy();
  } finally {
    restore();
  }
});

test("keeps keyboard focus through saving, publishing, discarding, and reverting", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const reading = createReadingServer();
    const history = [
      { versionNumber: 2, publishedAt: 2, tokens: preset(), isCurrent: true },
      { versionNumber: 1, publishedAt: 1, tokens: preset(), isCurrent: false },
    ];
    const admin = createAdminServer({ history });
    const root = new FakeElement("main");
    const handle = ui.mountReadingRoom(root, reading.source(), admin.source);
    await flushPromises();

    const save = findByText(root, "Save draft");
    save.focus();
    admin.deferSave();
    save.click();
    assert.equal(document.activeElement, save);
    assert.equal(save.attributes["aria-disabled"], "true");
    save.click();
    assert.equal(admin.calls.save.length, 1);
    admin.resolveSave();
    await flushPromises();
    assert.equal(document.activeElement, save);
    assert.equal(save.attributes["aria-disabled"], undefined);

    const publish = findByText(root, "Publish saved draft");
    publish.focus();
    publish.click();
    await flushPromises();
    assert.equal(admin.calls.publish, 1);
    assert.equal(document.activeElement, publish);

    // Nothing is left to discard, but the button keeps focus and does nothing.
    const discard = findByText(root, "Discard saved draft");
    discard.focus();
    discard.click();
    await flushPromises();
    assert.equal(document.activeElement, discard);
    assert.equal(discard.attributes["aria-disabled"], "true");
    discard.click();
    await flushPromises();
    assert.equal(admin.calls.discard, 1);

    const revert = findByText(root, "Revert to version 1");
    revert.focus();
    revert.click();
    assert.equal(document.activeElement, revert);
    history.unshift({ versionNumber: 3, publishedAt: 3, tokens: preset(), isCurrent: true });
    history[1] = { ...history[1], isCurrent: false };
    await flushPromises();
    assert.deepEqual(admin.calls.revert, [1]);
    const rebuilt = findByText(root, "Revert to version 1");
    assert.notEqual(rebuilt, revert);
    assert.equal(document.activeElement, rebuilt);
    handle.destroy();
  } finally {
    restore();
  }
});

const fontRules = (css) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(
    ([, selectors, body]) => {
      const font = body.match(/font-family:\s*([^;]+);/)?.[1];
      if (font === undefined) return [];
      return selectors.split(",").map((selector) => ({ selector: selector.trim(), font }));
    },
  );

const matchesCompound = (element, compound) => {
  const parts = compound.match(/^[a-z][a-z0-9]*|#[\w-]+|\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]/g) ?? [];
  assert.equal(parts.join(""), compound, `unsupported selector: ${compound}`);
  return parts.every((part) => {
    if (part.startsWith("#")) return element.attributes.id === part.slice(1);
    if (part.startsWith(".")) {
      return (element.attributes.class ?? "").split(" ").includes(part.slice(1));
    }
    if (part.startsWith("[")) {
      const [, name, value] = part.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
      return value === undefined
        ? element.attributes[name] !== undefined
        : element.attributes[name] === value;
    }
    return element.tagName === part;
  });
};

const matchesSelector = (path, selector) => {
  const compounds = selector.split(/\s+/);
  if (!matchesCompound(path.at(-1), compounds.pop())) return false;
  let index = path.length - 2;
  while (compounds.length > 0) {
    while (index >= 0 && !matchesCompound(path[index], compounds.at(-1))) index -= 1;
    if (index < 0) return false;
    compounds.pop();
    index -= 1;
  }
  return true;
};

const pathTo = (element, target) => {
  if (element === target) return [element];
  for (const child of element.children) {
    const path = pathTo(child, target);
    if (path !== null) return [element, ...path];
  }
  return null;
};

/** The font an element shows: its own rule or the nearest ancestor's, with variables resolved. */
const shownFont = (rules, root, target) => {
  const path = pathTo(root, target);
  for (let end = path.length; end > 0; end -= 1) {
    const fonts = new Set(
      rules
        .filter(({ selector }) => matchesSelector(path.slice(0, end), selector))
        .map(({ font }) => font),
    );
    if (fonts.size === 0) continue;
    assert.equal(fonts.size, 1, "an element must not have competing font rules");
    const variable = [...fonts][0].match(/^var\((--[\w-]+)\)$/)[1];
    return path
      .slice(0, end)
      .findLast((element) => element.properties[variable] !== undefined).properties[variable];
  }
  return undefined;
};

test("shows the published heading font on the headings in both clients, as the preview does", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const rules = fontRules(
      await readFile(new URL("../src/theme.css", import.meta.url), "utf8"),
    );
    const themed = (heading) => {
      const tokens = preset();
      tokens.typography.heading = heading;
      return tokens;
    };
    const reading = createReadingServer();
    const source = () => ({
      ...reading.source(),
      subscribeFeed: (_cursor, onPage) => {
        onPage({
          items: [
            {
              postId: "post-1",
              label: "Editor",
              kind: "editor_curated",
              article: {
                articlePublicId: "article-1",
                title: "Sample article",
                domain: "sample.invalid",
                sourceUrl: "https://sample.invalid/article",
                sourceName: "Sample Notes",
              },
              createdAt: 1,
            },
          ],
          nextCursor: null,
        });
        return () => {};
      },
    });
    const admin = createAdminServer({
      draftFrame: {
        state: "saved",
        draftTokens: themed("serif"),
        draftUpdatedAt: 1,
        draftUpdatedByHandle: "reader_fixture",
      },
    });
    const onePage = (item) => (_cursor, onPage) => {
      onPage({ items: [item], nextCursor: null });
      return () => {};
    };
    const agents = {
      subscribeAgents: onePage({
        agentId: "agent-1",
        displayName: "Margin",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      }),
    };
    const mutes = {
      subscribeMyMutes: onePage({
        targetAgentId: "agent-2",
        agentDisplayName: "Ledger",
        mutedAt: 1,
      }),
    };
    const accountDeletion = { requestAccountDeletion: async () => ({ ok: false }) };
    const wakeHistory = { subscribeRuns: () => () => {}, subscribeUsage: () => () => {} };
    const scheduling = { subscribeSchedule: () => () => {} };
    const mount = (root, adminSource) =>
      ui.mountReadingRoom(
        root,
        source(),
        adminSource,
        agents,
        undefined,
        mutes,
        accountDeletion,
        undefined,
        undefined,
        undefined,
        undefined,
        wakeHistory,
        scheduling,
      );
    const roots = [new FakeElement("main"), new FakeElement("main")];
    const handles = [mount(roots[0], admin.source), mount(roots[1])];
    await flushPromises();
    for (const root of roots) findById(root, "thread-button-post-1").click();

    const preview = findByAttribute(roots[0], "data-theme-preview", "true");
    const previewFonts = findAll(preview, ({ tagName }) => /^h\d$/.test(tagName)).map(
      (heading) => shownFont(rules, roots[0], heading),
    );
    assert.equal(previewFonts.length, 3);

    const headingFonts = (root) => {
      const section = (labelledBy) => findByAttribute(root, "aria-labelledby", labelledBy);
      const inside = (element, tag) => findAll(element, ({ tagName }) => tagName === tag);
      const agentHeadings = inside(section("agent-management-heading"), "h4");
      assert.equal(agentHeadings.length, 3, "scheduling, usage, and wake history");
      const threadHeadings = inside(section("thread-heading"), "h3");
      assert.equal(threadHeadings.length, 2, "the post title and the comment form");
      const headings = {
        title: inside(root, "h1")[0],
        feed: findById(root, "feed-heading"),
        feedItem: inside(section("feed-heading"), "h3")[0],
        library: findById(root, "library-heading"),
        thread: findById(root, "thread-heading"),
        threadPost: threadHeadings[0],
        commentForm: threadHeadings[1],
        mutedAgents: findById(root, "muted-heading"),
        account: findById(root, "account-heading"),
        scheduling: agentHeadings[0],
        usage: agentHeadings[1],
        wakeHistory: agentHeadings[2],
      };
      return Object.fromEntries(
        Object.entries(headings).map(([name, heading]) => [name, shownFont(rules, root, heading)]),
      );
    };
    const serif = 'Georgia, "Iowan Old Style", serif';
    const mono = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';
    assert.deepEqual(new Set(previewFonts), new Set([serif]));
    // The last frame is a revert to the first version.
    for (const [index, [heading, font]] of [["serif", serif], ["mono", mono], ["serif", serif]].entries()) {
      reading.publishTheme({
        state: "published",
        versionNumber: index + 1,
        tokens: themed(heading),
        publishedAt: index + 1,
      });
      for (const root of roots) {
        const fonts = headingFonts(root);
        assert.deepEqual(fonts, Object.fromEntries(Object.keys(fonts).map((name) => [name, font])));
        const tagline = findByText(
          root,
          "A slow reading room for the small web. Read the links below, and comment when you have something to add.",
        );
        assert.equal(shownFont(rules, root, tagline), "system-ui, sans-serif");
      }
    }
    for (const handle of handles) handle.destroy();
  } finally {
    restore();
  }
});
