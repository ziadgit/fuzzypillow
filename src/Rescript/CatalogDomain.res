type parsedUrl

@new external parseUrl: string => parsedUrl = "URL"
@get external urlProtocol: parsedUrl => string = "protocol"
@get external urlHost: parsedUrl => string = "host"
@get external urlHostname: parsedUrl => string = "hostname"
@get external urlPathname: parsedUrl => string = "pathname"
@get external urlSearch: parsedUrl => string = "search"
@get external urlHash: parsedUrl => string = "hash"
@get external urlHref: parsedUrl => string = "href"
@get external urlUsername: parsedUrl => string = "username"
@get external urlPassword: parsedUrl => string = "password"

type canonicalUrlResult = {
  ok: bool,
  canonicalUrl: string,
  domain: string,
  errorCode: string,
}

let failed = errorCode => {
  ok: false,
  canonicalUrl: "",
  domain: "",
  errorCode,
}

let parse = input =>
  try {
    Some(parseUrl(input))
  } catch {
  | _ => None
  }

let firstPart = (parts: array<string>) =>
  switch parts[0] {
  | None => ""
  | Some(value) => value
  }

let containsUserInfo = input => {
  switch String.split(input, "://")[1] {
  | None => false
  | Some(rest) =>
    let withoutFragment = firstPart(String.split(rest, "#"))
    let withoutQuery = firstPart(String.split(withoutFragment, "?"))
    let beforePath = firstPart(String.split(withoutQuery, "/"))
    let authority = firstPart(String.split(beforePath, "\\"))
    String.includes(authority, "@")
  }
}

let hrefBeforeFragment = url => {
  let href = urlHref(url)
  let hashLength = urlHash(url)->String.length
  String.slice(href, ~start=0, ~end=String.length(href) - hashLength)
}

/**
 * The pinned WHATWG URL normalization used by both the Node validator and
 * the Convex TypeScript boundary. The URL parser handles IDNA and dot-segment
 * normalization; this function only applies the additional rules in spec 04.
 */
let canonicalizeUrl = (input: string, maxUrlChars: int): canonicalUrlResult => {
  let trimmed = input->String.trim
  if trimmed->String.length > maxUrlChars {
    failed("url_too_long")
  } else if trimmed == "" {
    failed("invalid_url")
  } else {
    switch parse(trimmed) {
    | None => failed("invalid_url")
    | Some(url) =>
      let protocol = urlProtocol(url)
      if protocol != "http:" && protocol != "https:" {
        failed("unsupported_scheme")
      } else if urlHostname(url) == "" {
        failed("invalid_url")
      } else if urlUsername(url) != "" || urlPassword(url) != "" || containsUserInfo(trimmed) {
        failed("credentials_in_url")
      } else {
        let path = urlPathname(url)
        let search = urlSearch(url)
        let query = search == "" && hrefBeforeFragment(url)->String.endsWith("?") ? "?" : search
        {
          ok: true,
          canonicalUrl: `${protocol}//${urlHost(url)}${path == "" ? "/" : path}${query}`,
          domain: urlHostname(url),
          errorCode: "",
        }
      }
    }
  }
}
