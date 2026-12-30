// D-SIGNIN: a loopback stand-in for the WorkOS sign-in page and API, for browser
// rehearsals and their tests. Its people are invented and it clears no `auth` gate.
import { spawnSync } from "node:child_process";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";

const LOOPBACK = "127.0.0.1";
const MAX_REQUEST_BYTES = 64 * 1024;
const TOKEN_SECONDS = 300;
const CODE_MS = 5 * 60 * 1000;
const AUTHORIZE_PATH = "/user_management/authorize";

export const FAKE_SIGN_IN_PAGE_PORT = 47812;
export const FAKE_SIGN_IN_API_PORT = 47813;

/** Invented values. The staged functions use them instead of any real setting. */
export const fakeSignInClient = Object.freeze({
  clientId: "client_local_rehearsal",
  apiKey: "invented-for-local-rehearsal",
});

export const fakeSignInPeople = Object.freeze([
  Object.freeze({ id: "user_rehearsal_admin", label: "Rehearsal admin" }),
  Object.freeze({ id: "user_rehearsal_reader", label: "Rehearsal reader" }),
]);

const token = () => randomBytes(32).toString("base64url");
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const escapeHtml = (text) =>
  text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);

/** The browser session accepts only `https://`, so the page needs a certificate. */
const createCertificate = () => {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  });
  const made = spawnSync(
    "openssl",
    [
      ...["req", "-x509", "-new", "-sha256", "-days", "7", "-key", "/dev/stdin"],
      ...["-subj", "/CN=fuzzypillow local rehearsal"],
      ...["-addext", `subjectAltName=IP:${LOOPBACK}`],
    ],
    { input: key, encoding: "utf8" },
  );
  if (made.status !== 0) {
    throw new Error("openssl could not make the rehearsal sign-in certificate");
  }
  return { key, cert: made.stdout };
};

const readJson = async (request) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
};

const isLocalCallback = (value) => {
  if (!URL.canParse(value ?? "")) return false;
  const url = new URL(value);
  return (
    url.protocol === "http:" &&
    ["localhost", LOOPBACK].includes(url.hostname) &&
    url.pathname === "/callback" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
};

const listenOn = async (server, port) => {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LOOPBACK, resolve);
  });
  return server.address().port;
};

const stop = (server) =>
  new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });

export function createLocalSignInStandIn({ now = Date.now } = {}) {
  const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyId = token();
  const jwks = {
    keys: [
      {
        ...createPublicKey(signing.privateKey).export({ format: "jwk" }),
        kid: keyId,
        alg: "RS256",
        use: "sig",
      },
    ],
  };
  const people = new Map(fakeSignInPeople.map((person) => [person.id, person]));
  const codes = new Map();
  const refreshTokens = new Map();
  let pagePort;
  let apiPort;

  const issueSession = (subject) => {
    const issuedAt = Math.floor(now() / 1000);
    const unsigned = [
      { alg: "RS256", typ: "JWT", kid: keyId },
      {
        iss: "https://api.workos.com/",
        aud: fakeSignInClient.clientId,
        sub: subject,
        iat: issuedAt,
        exp: issuedAt + TOKEN_SECONDS,
        jti: token(),
      },
    ]
      .map(encode)
      .join(".");
    const signature = sign("sha256", Buffer.from(unsigned), signing.privateKey);
    const refreshToken = token();
    refreshTokens.set(refreshToken, subject);
    return {
      user: { object: "user", id: subject },
      access_token: `${unsigned}.${signature.toString("base64url")}`,
      refresh_token: refreshToken,
    };
  };

  const redeem = (body) => {
    if (body.grant_type === "authorization_code") {
      const issued = codes.get(body.code);
      codes.delete(body.code);
      const challenge = createHash("sha256")
        .update(String(body.code_verifier))
        .digest("base64url");
      return issued && issued.expiresAt > now() && issued.challenge === challenge
        ? issued.subject
        : undefined;
    }
    if (body.grant_type === "refresh_token") {
      const subject = refreshTokens.get(body.refresh_token);
      refreshTokens.delete(body.refresh_token);
      return subject;
    }
    return undefined;
  };

  const answerApi = async (request) => {
    if (request.headers.host !== `${LOOPBACK}:${apiPort}`) return [403];
    // Only the staged functions call this; a web page must not be able to.
    if (request.headers.origin !== undefined) return [403];
    if (request.headers.authorization !== `Bearer ${fakeSignInClient.apiKey}`) {
      return [401];
    }
    if (request.url === "/user_management/authenticate") {
      if (request.method !== "POST") return [405];
      const body = await readJson(request);
      if (
        body?.client_id !== fakeSignInClient.clientId ||
        body.client_secret !== fakeSignInClient.apiKey
      ) {
        return [401];
      }
      const subject = redeem(body);
      return people.has(subject)
        ? [200, issueSession(subject)]
        : [400, { error: "invalid_grant" }];
    }
    const id = /^\/user_management\/users\/([\w-]+)$/.exec(request.url)?.[1];
    if (!people.has(id)) return [404];
    if (request.method === "GET") return [200, { object: "user", id }];
    if (request.method !== "DELETE") return [405];
    people.delete(id);
    return [204];
  };

  const answerPage = (request) => {
    if (request.headers.host !== `${LOOPBACK}:${pagePort}`) return { status: 403 };
    if (request.method !== "GET") return { status: 405 };
    const url = new URL(request.url, `https://${LOOPBACK}:${pagePort}`);
    if (url.pathname !== AUTHORIZE_PATH) return { status: 404 };
    const query = url.searchParams;
    const redirectUri = query.get("redirect_uri");
    const state = query.get("state");
    const challenge = query.get("code_challenge");
    if (
      query.get("client_id") !== fakeSignInClient.clientId ||
      query.get("response_type") !== "code" ||
      query.get("code_challenge_method") !== "S256" ||
      !/^[\w-]{43}$/.test(challenge ?? "") ||
      !state ||
      !isLocalCallback(redirectUri)
    ) {
      return { status: 400 };
    }
    const chosen = query.get("person");
    if (chosen !== null) {
      if (!people.has(chosen)) return { status: 404 };
      const code = token();
      codes.set(code, { subject: chosen, challenge, expiresAt: now() + CODE_MS });
      const callback = new URL(redirectUri);
      callback.search = new URLSearchParams({ code, state }).toString();
      return { status: 302, location: callback.href };
    }
    const choices = [...people.values()].map(({ id, label }) => {
      query.set("person", id);
      const href = escapeHtml(`${AUTHORIZE_PATH}?${query}`);
      return `<li><a href="${href}">${escapeHtml(label)}</a></li>`;
    });
    return {
      status: 200,
      html: `<!doctype html><html lang="en"><meta charset="utf-8"><title>Rehearsal sign-in</title>
<h1>Rehearsal sign-in</h1><p>These people are invented. This is not WorkOS.</p>
<ul>${choices.join("")}</ul></html>`,
    };
  };

  const api = createHttpServer(async (request, response) => {
    try {
      const [status, value] = await answerApi(request);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(status === 204 ? undefined : JSON.stringify(value ?? { error: "refused" }));
    } catch {
      response.destroy();
    }
  });
  const page = createHttpsServer(createCertificate(), (request, response) => {
    try {
      const { status, location, html } = answerPage(request);
      response.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        ...(location === undefined ? {} : { location }),
      });
      response.end(html ?? "");
    } catch {
      response.destroy();
    }
  });

  return {
    /** Port 0 picks free ports. What it returns is safe to write to disk. */
    async listen({
      page: requestedPage = FAKE_SIGN_IN_PAGE_PORT,
      api: requestedApi = FAKE_SIGN_IN_API_PORT,
    } = {}) {
      pagePort = await listenOn(page, requestedPage);
      apiPort = await listenOn(api, requestedApi);
      return {
        ...fakeSignInClient,
        pageOrigin: `https://${LOOPBACK}:${pagePort}`,
        apiOrigin: `http://${LOOPBACK}:${apiPort}`,
        jwks,
      };
    },
    async close() {
      await Promise.all([page, api].filter((server) => server.listening).map(stop));
    },
  };
}
