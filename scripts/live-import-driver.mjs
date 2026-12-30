// The import runner's driver for a real Convex deployment or the local rehearsal
// backend. It deploys nothing.
//
// It must not import import-runner.mjs: the runner is still awaiting this module
// when it loads it, so that import would never resolve.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const authorizationPath = "docs/release/import-authorization.json";

const deploymentName = /^[a-z]+-[a-z]+-\d+$/;
const deployKey = /^(dev|prod):([a-z]+-[a-z]+-\d+)\|\S+$/;
// The key `CONVEX_AGENT_MODE=anonymous npx convex dev` makes for its own backend.
const localKey = /^anonymous-agent\|\S+$/;
const localTarget = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/;
const workOsUserId = /^user_[A-Za-z0-9_-]+$/;
const workOsIssuer = "https://api.workos.com/";

const refuse = (code) => {
  throw Object.assign(new Error(code), { code });
};

/** Only the literal loopback address, because a name could resolve elsewhere. */
const isLocalTarget = (target) => Number(localTarget.exec(target)?.[1] ?? Infinity) <= 65535;

const readOptions = (args) => {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = { "--target": "target", "--admin": "admin" }[args[index]];
    if (name === undefined || options[name] !== undefined) refuse("invalid_option");
    options[name] = args[index + 1];
  }
  return options;
};

const readAuthorizationFile = async () => {
  try {
    return JSON.parse(await readFile(path.join(root, authorizationPath), "utf8"));
  } catch {
    return null;
  }
};

/** Whether anything that is deployed or imported differs from `commit`. */
const productChangedSince = (commit) =>
  spawnSync(
    "git",
    ["diff", "--quiet", commit, "--", "convex", "src", "fixtures", "package-lock.json"],
    { cwd: root },
  ).status !== 0;

const isAuthorized = (record, target, batchKey, productChanged) =>
  record?.deployment === target &&
  record.batchKey === batchKey &&
  /^[0-9a-f]{40}$/.test(record.releaseCommitSha) &&
  /^\d{4}-\d{2}-\d{2}$/.test(record.authorizedAt) &&
  !productChanged(record.releaseCommitSha);

const reference = (type, name) => makeFunctionReference(`importOperator:${name}Internal`, type);

export const createDriver = async ({
  options: args = [],
  key = process.env.CONVEX_DEPLOY_KEY,
  makeClient = (url) => new ConvexHttpClient(url, { logger: false }),
  readAuthorization = readAuthorizationFile,
  productChanged = productChangedSince,
  show = (line) => console.error(line),
} = {}) => {
  const { target, admin } = readOptions(args);
  if (target === undefined) refuse("target_missing");
  const local = isLocalTarget(target);
  if (!local && !deploymentName.test(target)) refuse("target_invalid");
  if (!workOsUserId.test(admin ?? "")) refuse("admin_invalid");
  if (!key) refuse("deploy_key_missing");
  const hasLocalKey = localKey.test(key);
  const [, kind, keyDeployment] =
    deployKey.exec(key) ?? (hasLocalKey ? [] : refuse("deploy_key_unsupported"));
  if (local ? !hasLocalKey : keyDeployment !== target) refuse("target_mismatch");

  let client;
  const call = async (type, name, callArgs) => {
    if (client === undefined) refuse("import_not_announced");
    try {
      return await client[type](reference(type, name), callArgs);
    } catch (error) {
      // The original message can quote a request, so only a stable code leaves.
      const code = error?.data?.code;
      return refuse(typeof code === "string" ? code : "transport_failed");
    }
  };

  return {
    // The runner calls this once the fixture is valid and before any request.
    async announce({ batchKey, totalRecords }) {
      if (
        kind === "prod" &&
        !isAuthorized(await readAuthorization(), target, batchKey, productChanged)
      ) {
        refuse("production_not_authorized");
      }
      const url = local ? target : `https://${target}.convex.cloud`;
      const destination = local
        ? "LOCAL backend"
        : `${kind === "prod" ? "PRODUCTION" : "development"} deployment ${target}`;
      show(`Importing ${totalRecords} records (${batchKey}) into the ${destination} at ${url}`);
      client = makeClient(url);
      client.setAdminAuth(key, { subject: admin, issuer: workOsIssuer });
    },
    async read(callArgs) {
      try {
        return await call("query", "read", callArgs);
      } catch (error) {
        if (error.code === "batch_not_found") return null;
        throw error;
      }
    },
    claim: (callArgs) => call("mutation", "claim", callArgs),
    resume: (callArgs) => call("mutation", "resume", callArgs),
    chunk: (callArgs) => call("mutation", "chunk", callArgs),
    complete: (callArgs) => call("mutation", "complete", callArgs),
    markFailed: (callArgs) => call("mutation", "markFailed", callArgs),
  };
};
