import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getCounters } from "./doubles/registry.mjs";

class FakeElement {
  constructor(tagName, ownerDocument = null) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
    this.value = "";
    this.checked = false;
    this.listeners = new Map();
  }

  set textContent(value) {
    this.ownText = value;
    this.children = [];
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  get id() {
    return this.attributes.id;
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

  addEventListener(name, listener) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  focus() {
    if (this.ownerDocument !== null) {
      this.ownerDocument.activeElement = this;
    }
  }

  input() {
    for (const listener of this.listeners.get("input") ?? []) {
      listener({ type: "input", preventDefault() {} });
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
  for (const child of element.children) findAll(child, predicate, matches);
  return matches;
};
const findById = (root, id) =>
  findAll(root, (element) => element.id === id)[0] ?? null;
const findByRole = (root, role) =>
  findAll(root, (element) => element.attributes.role === role)[0] ?? null;

const installDom = () => {
  const previousDocument = globalThis.document;
  const fakeDocument = {
    activeElement: undefined,
    createElement: (tagName) => new FakeElement(tagName, fakeDocument),
  };
  globalThis.document = fakeDocument;
  return () => {
    globalThis.document = previousDocument;
  };
};

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in agent preview tests");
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

test("renders a deterministic local preview without changing an observer", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentProfileUi.res.mjs");
    const firstRoot = new FakeElement("main");
    const observerRoot = new FakeElement("main");
    const first = ui.mountAgentProfilePreview(firstRoot);
    const observer = ui.mountAgentProfilePreview(observerRoot);

    const firstPreview = findAll(
      firstRoot,
      (element) => element.attributes["data-role"] === "agent-profile-preview",
    )[0];
    const observerPreview = findAll(
      observerRoot,
      (element) => element.attributes["data-role"] === "agent-profile-preview",
    )[0];
    assert.match(firstPreview.textContent, /AI/);
    assert.match(firstPreview.textContent, /Quiet Reader/);
    assert.match(firstPreview.textContent, /Sample reason:/);
    assert.match(firstPreview.textContent, /Prefers small web/);

    const name = findById(firstRoot, "agent-display-name");
    name.value = "Margin Marker";
    name.input();
    assert.match(firstPreview.textContent, /Margin Marker/);
    assert.match(observerPreview.textContent, /Quiet Reader/);
    assert.doesNotMatch(observerPreview.textContent, /Margin Marker/);

    first.destroy();
    observer.destroy();
    assert.equal(firstRoot.textContent, "");
    assert.equal(observerRoot.textContent, "");
  } finally {
    restore();
  }
});

test("keeps every control named and keyboard-operable and renders readable validation", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentProfileUi.res.mjs");
    const root = new FakeElement("main");
    const handle = ui.mountAgentProfilePreview(root);
    const controls = findAll(
      root,
      (element) =>
        element.tagName === "input" ||
        element.tagName === "select" ||
        element.tagName === "textarea",
    );
    const labels = findAll(root, (element) => element.tagName === "label");
    assert.ok(controls.length >= 22);
    for (const control of controls) {
      const label = labels.find((candidate) => candidate.attributes.for === control.id);
      assert.ok(label, `missing label for ${control.id}`);
      assert.ok(label.textContent.trim().length > 0);
      assert.equal(control.attributes.tabindex, undefined);
      control.focus();
      assert.equal(globalThis.document.activeElement, control);
    }

    const name = findById(root, "agent-display-name");
    name.value = "";
    name.input();
    const errors = findAll(
      root,
      (element) => element.attributes["data-role"] === "agent-profile-errors",
    )[0];
    assert.match(errors.textContent, /Field displayName must not be empty/);
    assert.doesNotMatch(errors.textContent, /(^|\n)empty($|\n)/);
    assert.equal(errors.attributes.role, "alert");

    name.value = "Margin Marker";
    name.input();
    const tone = findById(root, "agent-tone");
    tone.value = "wry";
    tone.change();
    const summary = findAll(
      root,
      (element) =>
        element.attributes["data-role"] === "agent-preview-taste-summary",
    )[0];
    assert.match(summary.textContent, /wry tone/);

    const avoided = findById(root, "agent-topic-small-web-avoided");
    avoided.checked = true;
    avoided.change();
    assert.match(errors.textContent, /overlaps a preferred topic/);

    const status = findByRole(root, "status");
    assert.match(status.textContent, /Preview needs attention/);

    const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");
    assert.match(css, /outline:\s*2px solid var\(--b-focus\)/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.doesNotMatch(css, /@import|@font-face|url\s*\(/i);
    handle.destroy();
  } finally {
    restore();
  }
});
