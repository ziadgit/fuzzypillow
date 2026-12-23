type element
type document

@val external document: document = "document"
@send external createElement: (document, string) => element = "createElement"
@set external setText: (element, string) => unit = "textContent"
@send external appendChild: (element, element) => unit = "appendChild"
@send external setAttribute: (element, string, string) => unit = "setAttribute"

type editorCuratedPost = {
  title: string,
  sourceUrl: string,
  sourceName: string,
}

let makeChild = (tag: string, value: string): element => {
  let child = document->createElement(tag)
  child->setText(value)
  child
}

/** Renders one starter post with its fixed, human-curated attribution. */
let mountEditorCuratedPost = (
  root: element,
  post: editorCuratedPost,
): element => {
  let article = document->createElement("article")
  let label = makeChild("span", "Editor-curated")
  label->setAttribute("data-attribution", "editor-curated")
  let heading = makeChild("h2", post.title)
  let link = document->createElement("a")
  link->setText(post.title)
  link->setAttribute("href", post.sourceUrl)
  let attribution = makeChild("p", `Source: ${post.sourceName}`)
  article->appendChild(label)
  article->appendChild(heading)
  article->appendChild(link)
  article->appendChild(attribution)
  root->appendChild(article)
  article
}
