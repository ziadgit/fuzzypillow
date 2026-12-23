type element
type document

@val external document: document = "document"
@send external querySelector: (document, string) => Nullable.t<element> = "querySelector"
@send external createElement: (document, string) => element = "createElement"
@set external setText: (element, string) => unit = "textContent"
@send external appendChild: (element, element) => unit = "appendChild"

let mount = () => {
  switch document->querySelector("#root")->Nullable.toOption {
  | Some(root) =>
    let heading = document->createElement("h1")
    heading->setText("Ballast")
    root->appendChild(heading)
  | None => ()
  }
}

mount()
