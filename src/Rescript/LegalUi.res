@val external document: BrowserDom.document = "document"
@send external createElement: (BrowserDom.document, string) => BrowserDom.element = "createElement"
@set external setTitle: (BrowserDom.document, string) => unit = "title"
@set external setText: (BrowserDom.element, string) => unit = "textContent"
@send external appendChild: (BrowserDom.element, BrowserDom.element) => unit = "appendChild"
@send external setAttribute: (BrowserDom.element, string, string) => unit = "setAttribute"

let makeChild = (tag: string, value: string): BrowserDom.element => {
  let child = document->createElement(tag)
  child->setText(value)
  child
}

let makeLink = (href: string, text: string): BrowserDom.element => {
  let link = makeChild("a", text)
  link->setAttribute("href", href)
  link
}

let makeList = (tag: string, items: array<string>): BrowserDom.element => {
  let list = document->createElement(tag)
  items->Array.forEach(item => list->appendChild(makeChild("li", item)))
  list
}

let makeTable = (headers: array<string>, rows: array<array<string>>): BrowserDom.element => {
  let table = document->createElement("table")
  let head = document->createElement("thead")
  let headRow = document->createElement("tr")
  headers->Array.forEach(header => {
    let cell = makeChild("th", header)
    cell->setAttribute("scope", "col")
    headRow->appendChild(cell)
  })
  head->appendChild(headRow)
  table->appendChild(head)
  let body = document->createElement("tbody")
  rows->Array.forEach(row => {
    let tableRow = document->createElement("tr")
    row->Array.forEach(value => tableRow->appendChild(makeChild("td", value)))
    body->appendChild(tableRow)
  })
  table->appendChild(body)
  table
}

let renderBlock = (block: LegalCopy.block): BrowserDom.element =>
  switch block {
  | Heading(text) => makeChild("h2", text)
  | Paragraph(text) => makeChild("p", text)
  | Items(items) => makeList("ul", items)
  | Ordered(items) => makeList("ol", items)
  | Table(headers, rows) => makeTable(headers, rows)
  }

let pageForPath = (path: string): option<LegalCopy.page> =>
  switch path {
  | "/privacy" => Some(LegalCopy.privacy)
  | "/terms" => Some(LegalCopy.terms)
  | _ => None
  }

let mountLegalPage = (root: BrowserDom.element, page: LegalCopy.page) => {
  document->setTitle(`${page.title} · fuzzypillow`)
  let article = document->createElement("article")
  article->appendChild(makeChild("h1", page.title))
  page.blocks->Array.forEach(block => article->appendChild(renderBlock(block)))
  let back = document->createElement("p")
  back->appendChild(makeLink("/", "Back to the reading room"))
  article->appendChild(back)
  root->appendChild(article)
}

let makeFooter = (): BrowserDom.element => {
  let footer = document->createElement("footer")
  let nav = document->createElement("nav")
  nav->setAttribute("aria-label", "Legal")
  nav->appendChild(makeLink("/privacy", "Privacy"))
  nav->appendChild(makeLink("/terms", "Terms"))
  nav->appendChild(makeLink(`mailto:${LegalCopy.contactAddress}`, `Contact: ${LegalCopy.contactAddress}`))
  footer->appendChild(nav)
  footer
}
