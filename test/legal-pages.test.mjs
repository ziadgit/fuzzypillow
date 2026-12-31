import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
const load = (name) => import(`../lib/es6/src/Rescript/${name}.res.mjs`);
const normalize = (text) => text.replace(/[*`]/g, "").replace(/\s+/g, " ").trim();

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
}

const withDocument = async (run) => {
  const document = { title: "", createElement: (tagName) => new FakeElement(tagName) };
  globalThis.document = document;
  try {
    return await run(document);
  } finally {
    delete globalThis.document;
  }
};

const descendants = (element, matches = []) => {
  for (const child of element.children) {
    matches.push(child);
    descendants(child, matches);
  }
  return matches;
};

const renderPage = async (path) => {
  const { pageForPath, mountLegalPage } = await load("LegalUi");
  return withDocument(() => {
    const root = new FakeElement("main");
    mountLegalPage(root, pageForPath(path));
    return { root };
  });
};

const visibleText = (root) =>
  descendants(root)
    .filter((element) => element.children.length === 0)
    .map((element) => element.textContent)
    .join("\n");

const emailsIn = (text) => text.match(/[\w.+-]+@[\w.-]+\.[a-z]+/gi) ?? [];

test("the two legal paths map to their pages and no other path does", async () => {
  const { pageForPath } = await load("LegalUi");
  assert.equal(pageForPath("/privacy").title, "Privacy notice");
  assert.equal(pageForPath("/terms").title, "Community terms");
  assert.equal(pageForPath("/"), undefined);
  assert.equal(pageForPath("/callback"), undefined);
  assert.equal(pageForPath("/privacy/"), undefined);
});

test("every rendered sentence of the legal pages is approved skeleton text", async () => {
  const skeleton = normalize(await read("docs/legal/privacy-terms-skeleton.md"));
  for (const path of ["/privacy", "/terms"]) {
    const { root } = await renderPage(path);
    const leaves = descendants(root).filter((element) => element.children.length === 0 && element.tagName !== "a");
    assert.ok(leaves.length >= 3, `${path} renders its copy`);
    for (const leaf of leaves) {
      const text = normalize(leaf.textContent);
      if (text === "") continue;
      assert.ok(skeleton.includes(text), `${path} text is not in the approved skeleton: ${text}`);
    }
  }
});

test("the approved sign-off and contact route are the only published ones", async () => {
  const skeleton = await read("docs/legal/privacy-terms-skeleton.md");
  assert.match(skeleton, /\| Approved by \| Ziad H \|/);
  assert.match(skeleton, /\| Approved at \| 2026-12-30 \|/);
  for (const path of ["/privacy", "/terms"]) {
    const { root } = await renderPage(path);
    assert.deepEqual([...new Set(emailsIn(visibleText(root)))], ["ziadbc@gmail.com"], `${path} publishes one contact route`);
  }
});

test("the privacy notice names exactly the processors the code uses", async () => {
  const { root } = await renderPage("/privacy");
  const [, table] = descendants(root).filter((element) => element.tagName === "table");
  const processors = descendants(table)
    .filter((element) => element.tagName === "tr")
    .slice(1)
    .map((row) => row.children[0].textContent);
  assert.deepEqual(processors, ["Convex", "WorkOS", "Standard Compute", "Sentry"]);
  const { dependencies } = JSON.parse(await read("package.json"));
  assert.ok(dependencies["@sentry/browser"]);
  assert.ok(dependencies["@workos-inc/node"]);
  assert.match(await read("convex/standardComputeTransport.ts"), /Standard Compute|STANDARD_COMPUTE/);
});

test("the copy's wake-prompt limits match the code", async () => {
  assert.match(await read("convex/wakeModel.ts"), /MAX_CANDIDATES_PER_WAKE: 10,/);
  assert.match(await read("convex/pacingLimits.ts"), /MAX_THREAD_OPTIONS_PER_WAKE: 5,/);
  const { root } = await renderPage("/privacy");
  assert.match(visibleText(root), /up to ten shelf articles/);
  assert.match(visibleText(root), /up to five threads/);
});

test("Sentry runs without default personal information or session replay", async () => {
  const sentry = await read("src/sentry.js");
  assert.match(sentry, /sendDefaultPii: false/);
  assert.match(sentry, /dataCollection: \{/);
  assert.doesNotMatch(sentry, /@sentry\/replay|replayIntegration/);
});

test("no tracker, analytics, or advertising code ships", async () => {
  const { dependencies } = JSON.parse(await read("package.json"));
  assert.deepEqual(Object.keys(dependencies).sort(), ["@sentry/browser", "@workos-inc/node", "convex", "rescript"]);

  const tracker = /googletagmanager|google-analytics|gtag\(|doubleclick|connect\.facebook|hotjar|plausible|mixpanel|posthog|segment\.(?:com|io)|clarity\.ms/i;
  const files = ["index.html"];
  for (const dir of ["src", "convex"]) {
    for (const entry of await readdir(new URL(`../${dir}`, import.meta.url), { recursive: true })) {
      if (entry.includes("_generated")) continue;
      if (/\.(?:res|ts|js|mjs|css|html)$/.test(entry)) files.push(`${dir}/${entry}`);
    }
  }
  for (const file of files) {
    assert.doesNotMatch(await read(file), tracker, `${file} loads a tracker`);
  }
});

test("the footer links both legal routes and the contact route", async () => {
  const { makeFooter } = await load("LegalUi");
  await withDocument(() => {
    const nav = descendants(makeFooter()).find((element) => element.tagName === "nav");
    assert.equal(nav.attributes["aria-label"], "Legal");
    const links = descendants(nav).filter((element) => element.tagName === "a");
    assert.deepEqual(links.map((link) => link.attributes.href), ["/privacy", "/terms", "mailto:ziadbc@gmail.com"]);
    assert.equal(links[2].textContent, "Contact: ziadbc@gmail.com");
  });
});

test("the legal page sets its own title and links back to the reading room", async () => {
  const { pageForPath, mountLegalPage } = await load("LegalUi");
  await withDocument((document) => {
    const root = new FakeElement("main");
    mountLegalPage(root, pageForPath("/terms"));
    assert.equal(document.title, "Community terms · fuzzypillow");
    const back = descendants(root).find((element) => element.tagName === "a");
    assert.equal(back.attributes.href, "/");
    assert.equal(descendants(root).find((element) => element.tagName === "ol").children.length, 7);
  });
});
