// D-END: a loopback HTTP stand-in for a model vendor, for browser rehearsals and
// their tests. It selects no provider, spends nothing, and clears no release gate.
import { createServer } from "node:http";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInjectedPolicy, recordModelCall } from "./registry.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtures = path.join(root, "test/doubles/fixtures");
const LOOPBACK = "127.0.0.1";
const MAX_REQUEST_BYTES = 1024 * 1024;
const REQUEST_FIELDS = ["maxOutputTokens", "prompt", "timeoutMs"];
const CREDENTIAL_HEADERS = ["authorization", "cookie", "x-api-key"];

export const FAKE_WAKE_PORT = 47811;

/** Invented values for a local rehearsal. They are not the approved ones. */
export const fakeWakeDemoPolicy = createInjectedPolicy("model", {
  providerLabel: "LOCAL FAKE (no live provider)",
  inputPricePerMillionMinorUnits: 1_000_000,
  outputPricePerMillionMinorUnits: 2_000_000,
  currency: "DEMO",
  minorUnitScale: 100,
  maxInputTokensPerCall: 20_000,
  maxOutputTokensPerCall: 500,
  globalHardLimitUnitsPerPeriod: 210_000,
  perAgentHardLimitUnitsPerPeriod: 105_000,
  budgetPeriodPolicy: "utc_day",
  modelCallTimeoutMs: 5_000,
  perAgentDailyActionLimit: 2,
});

const passTermination = {
  kind: "completed",
  rawOutput: '{"action":"pass"}',
  usage: { inputTokens: 100, outputTokens: 5 },
};

const readBody = async (request) => {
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

const isProviderRequest = (body) =>
  typeof body === "object" &&
  body !== null &&
  Object.keys(body).sort().join() === REQUEST_FIELDS.join() &&
  typeof body.prompt === "string" &&
  body.prompt.length > 0 &&
  [body.maxOutputTokens, body.timeoutMs].every(
    (value) => Number.isSafeInteger(value) && value > 0,
  );

/**
 * Answers each call with the next scripted `ProviderTermination`, then with
 * `pass`. It keeps the requested caps and never the prompt.
 */
export function createLocalFakeProviderEndpoint({ script = [] } = {}) {
  const requests = [];
  let port;
  const refusal = (request) => {
    if (request.headers.host !== `${LOOPBACK}:${port}`) return 403;
    if (request.url !== "/generate-once") return 404;
    if (request.method !== "POST") return 405;
    if (request.headers["content-type"] !== "application/json") return 415;
    // A web page in the rehearsal browser must not be able to use it either.
    if (request.headers.origin !== undefined) return 403;
    return CREDENTIAL_HEADERS.some((name) => name in request.headers)
      ? 400
      : undefined;
  };
  const server = createServer(async (request, response) => {
    const send = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    try {
      const refused = refusal(request);
      if (refused !== undefined) return send(refused, { error: "refused" });
      const body = await readBody(request);
      if (!isProviderRequest(body)) return send(400, { error: "refused" });
      const termination = script[requests.length] ?? passTermination;
      requests.push({
        outputCap: body.maxOutputTokens,
        timeoutMs: body.timeoutMs,
      });
      recordModelCall();
      send(200, termination);
    } catch {
      response.destroy();
    }
  });
  return {
    get requests() {
      return structuredClone(requests);
    },
    /** Port 0 picks a free port. There is no way to choose another address. */
    async listen(requestedPort = FAKE_WAKE_PORT) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(requestedPort, LOOPBACK, resolve);
      });
      port = server.address().port;
      return { address: server.address().address, port };
    },
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

const providerImport =
  /import \{ readLiveModelProvider \} from "\.\/modelProvider";/g;
const fakeProviderImport =
  'import { readLiveModelProvider } from "./fakeWakeProvider";';

const gatewayImport =
  /\n  createWorkOsGateway,(?=[^{}]*\} from "\.\/workosProvider";)/;

/** `signIn` is what the D-SIGNIN stand-in's `listen` returned. */
const stageSignIn = async (functions, signIn) => {
  for (const [fixture, name] of [
    ["fakeWakeSignIn.ts", "fakeWakeSignIn.ts"],
    ["fakeWakeRuntime.ts", "workosRuntime.ts"],
    ["fakeWakeAuthConfig.ts", "auth.config.ts"],
  ]) {
    await cp(path.join(fixtures, fixture), path.join(functions, name));
  }
  await writeFile(
    path.join(functions, "fakeWakeSignInAddress.ts"),
    `export const fakeSignIn = ${JSON.stringify(signIn, null, 2)};\n`,
  );
  // The product's version requires the real WorkOS settings.
  await writeFile(
    path.join(functions, "convex.config.ts"),
    'import { defineApp } from "convex/server";\n\nexport default defineApp();\n',
  );
  const rewired = [];
  for (const name of await readdir(functions)) {
    if (["workosProvider.ts", "fakeWakeSignIn.ts"].includes(name)) continue;
    if (!name.endsWith(".ts")) continue;
    const file = path.join(functions, name);
    const source = await readFile(file, "utf8");
    if (!source.includes("createWorkOsGateway")) continue;
    const staged = source.replace(gatewayImport, "");
    if (staged === source) throw new Error(`cannot redirect the sign-in in ${name}`);
    await writeFile(
      file,
      `import { createWorkOsGateway } from "./fakeWakeSignIn";\n${staged}`,
    );
    rewired.push(name);
  }
  if (rewired.length === 0) throw new Error("no sign-in to redirect");
};

/**
 * Copy the Convex functions into an ignored project whose wakes use the
 * endpoint, and whose sign-in uses the stand-in when `signIn` is given. The
 * product's own source and build never learn that either exists.
 */
export async function stageFakeWakeProject({
  directory,
  port = FAKE_WAKE_PORT,
  signIn,
}) {
  const target = path.resolve(directory);
  if (!target.startsWith(path.join(root, ".artifacts/fake-wake"))) {
    throw new Error("the fake-wake project must be staged under .artifacts/fake-wake");
  }
  const functions = path.join(target, "convex");
  await mkdir(target, { recursive: true });
  // Only the copies are replaced, so a rehearsal's local database survives.
  for (const copied of ["convex", "lib"]) {
    await rm(path.join(target, copied), { recursive: true, force: true });
  }
  await cp(path.join(root, "convex"), functions, {
    recursive: true,
    filter: (source) => path.basename(source) !== "_generated",
  });
  await cp(path.join(root, "lib/es6"), path.join(target, "lib/es6"), {
    recursive: true,
  });

  const rewired = [];
  for (const name of await readdir(functions)) {
    if (!name.endsWith(".ts") || name === "modelProvider.ts") continue;
    const file = path.join(functions, name);
    const source = await readFile(file, "utf8");
    if (!source.includes("readLiveModelProvider")) continue;
    const staged = source.replace(providerImport, fakeProviderImport);
    if (staged === source) {
      throw new Error(`cannot redirect the provider lookup in ${name}`);
    }
    await writeFile(file, staged);
    rewired.push(name);
  }
  if (rewired.length === 0) throw new Error("no provider lookup to redirect");

  for (const name of ["fakeWakeProvider.ts", "fakeWakeDeployment.ts"]) {
    await cp(path.join(fixtures, name), path.join(functions, name));
  }
  await writeFile(
    path.join(functions, "fakeWakeAddress.ts"),
    `export const fakeWakeAddress = "http://${LOOPBACK}:${port}/generate-once";\n`,
  );
  if (signIn !== undefined) await stageSignIn(functions, signIn);
  const { dependencies } = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  await writeFile(
    path.join(target, "package.json"),
    `${JSON.stringify(
      {
        name: "fuzzypillow-fake-wake",
        private: true,
        type: "module",
        dependencies,
      },
      null,
      2,
    )}\n`,
  );
  return { directory: target, rewired: rewired.sort() };
}
