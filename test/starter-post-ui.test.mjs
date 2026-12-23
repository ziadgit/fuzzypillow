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
}

const find = (element, tagName) => {
  if (element.tagName === tagName) return element;
  for (const child of element.children) {
    const match = find(child, tagName);
    if (match !== null) return match;
  }
  return null;
};

test("renders the starter as editor-curated with a preserved source link", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = {
    createElement: (tagName) => new FakeElement(tagName),
  };
  try {
    const ui = await import(
      "../lib/es6/src/Rescript/EditorCuratedPost.res.mjs"
    );
    const root = new FakeElement("main");
    const article = ui.mountEditorCuratedPost(root, {
      title: "A synthetic starter article",
      sourceUrl: "https://example.com/starter",
      sourceName: "Synthetic Source",
    });

    assert.equal(article.tagName, "article");
    assert.match(article.textContent, /Editor-curated/);
    assert.match(article.textContent, /A synthetic starter article/);
    assert.match(article.textContent, /Source: Synthetic Source/);
    assert.doesNotMatch(article.textContent, /subject:admin|createdBySubjectId/);

    const link = find(article, "a");
    assert.ok(link);
    assert.equal(link.attributes.href, "https://example.com/starter");
    const label = find(article, "span");
    assert.ok(label);
    assert.equal(label.attributes["data-attribution"], "editor-curated");
  } finally {
    globalThis.document = previousDocument;
  }
});
