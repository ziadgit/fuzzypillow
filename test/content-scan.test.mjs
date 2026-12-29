import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test, { afterEach } from "node:test";
import {
  createAgentArgs,
  updateAgentArgs,
} from "../.artifacts/convex/agentProfileModel.mjs";
import crons from "../.artifacts/convex/crons.mjs";
import { modelConfigurationDocument } from "../.artifacts/convex/wakeSchema.mjs";
import {
  backgroundDeletionProblems,
  promptFenceProblems,
  registeredTextFields,
  textArgumentProblems,
} from "../scripts/content-scan.mjs";
import { getCounters } from "./doubles/registry.mjs";

const root = new URL("../", import.meta.url);
const readSources = async (directory, extension) =>
  Object.fromEntries(
    await Promise.all(
      (await readdir(new URL(directory, root)))
        .filter((file) => file.endsWith(extension))
        .map(async (file) => [
          `${directory}${file}`,
          await readFile(new URL(`${directory}${file}`, root), "utf8"),
        ]),
    ),
  );
const convex = await readSources("convex/", ".ts");
const sources = { ...convex, ...(await readSources("src/Rescript/", ".res")) };
const registry = registeredTextFields(
  await readFile(new URL("specs/10-safety-privacy-and-moderation.md", root), "utf8"),
);

// These three take `v.any()` and check the whole object themselves, so their
// fields come from the validators they are held to. The model configuration's
// is its stored record without the fields the server writes.
const { singletonKey, priceVersion, updatedAt, updatedBy, ...configuration } =
  modelConfigurationDocument.json.value;
const wholeObjectArguments = {
  "agentBrowser:createAgent": createAgentArgs.json,
  "agentBrowser:updateAgent": updateAgentArgs.json,
  "wakeAdminBrowser:configureModel": { type: "object", value: configuration },
};

const publishedFunctions = async () => {
  const functions = {};
  for (const file of Object.keys(convex)) {
    const module = file.slice("convex/".length, -".ts".length);
    // `auth.config` and `convex.config` are settings, not function modules.
    if (module.includes(".")) continue;
    for (const [name, value] of Object.entries(
      await import(`../.artifacts/convex/${module}.mjs`),
    )) {
      if (value?.isPublic !== true) continue;
      const key = `${module}:${name}`;
      const args = JSON.parse(value.exportArgs());
      functions[key] = args.type === "any" ? (wholeObjectArguments[key] ?? args) : args;
    }
  }
  return functions;
};
const functions = await publishedFunctions();

const edit = (files, file, from, to) => {
  assert.ok(files[file].includes(from), `${file} no longer contains ${from}`);
  return { ...files, [file]: files[file].replace(from, () => to) };
};

afterEach(() => {
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

test("every published text argument is in SM-01's registry", () => {
  assert.ok(functions["reportBrowser:submitReport"]);
  assert.ok(functions["workosAuth:createHumanComment"]);
  assert.deepEqual(textArgumentProblems(functions, registry), []);
});

test("an unregistered text argument fails", () => {
  const withArgument = (name, fieldType) => {
    const { value } = functions["reportBrowser:submitReport"];
    return {
      ...functions,
      "reportBrowser:submitReport": {
        type: "object",
        value: { ...value, [name]: { fieldType, optional: true } },
      },
    };
  };
  const string = { type: "string" };
  for (const [name, fieldType, path] of [
    ["nickname", string, "nickname"],
    ["nickname", { type: "any" }, "nickname"],
    ["tags", { type: "array", value: string }, "tags[]"],
    ["extra", { type: "record", keys: string, values: string }, "extra{}"],
    ["about", { type: "union", value: [{ type: "null" }, string] }, "about"],
    ["profile", { type: "object", value: { bio: { fieldType: string } } }, "profile.bio"],
  ]) {
    assert.deepEqual(textArgumentProblems(withArgument(name, fieldType), registry), [
      `reportBrowser:submitReport.${path} may hold text that SM-01 does not list`,
    ]);
  }
  assert.deepEqual(textArgumentProblems(withArgument("total", { type: "number" }), registry), []);
});

test("a registry gap, an unchecked object, and an unused entry fail", () => {
  const withoutBody = new Set([...registry].filter((field) => field !== "body"));
  assert.deepEqual(textArgumentProblems(functions, withoutBody), [
    "workosAuth:createHumanComment.body holds body, which SM-01 does not list",
  ]);
  assert.deepEqual(
    textArgumentProblems({ ...functions, "notes:save": { type: "any" } }, registry),
    ["notes:save accepts any arguments, so its fields cannot be checked"],
  );
  const { "workosAuth:createHumanComment": _removed, ...rest } = functions;
  assert.deepEqual(textArgumentProblems(rest, registry), [
    "unused argument entry: workosAuth:createHumanComment.body",
  ]);
  assert.throws(() => registeredTextFields("# No registry"), /no SM-01 field list/);
});

test("untrusted text reaches a prompt only through the fence", () => {
  assert.deepEqual(promptFenceProblems(sources), []);
});

test("a path around the fence fails", () => {
  const single = "src/Rescript/WakePrompt.res";
  const mixed = "src/Rescript/WakeMixedPrompt.res";
  for (const [file, from, to, problem] of [
    [single, 'fence("findMe", JSON.Encode.string(profile.findMe))', "profile.findMe", /reads profile\.findMe/],
    [single, 'fence("personality", JSON.Encode.string(text))', "text", /reads profile\.advancedPersonality/],
    [single, 'fence("candidate", JSON.Encode', 'record.title ++ fence("candidate", JSON.Encode', /reads record\.title/],
    [mixed, 'JSON.Encode.string(comment.body)', 'JSON.Encode.string("" ++ comment.body)', /reads comment\.body/],
    [mixed, "let {post, recentComments} = thread", "let {post: {title}, recentComments} = thread", /unpacks an untrusted field/],
    [mixed, 'WakePrompt.fence("thread", JSON.Encode.object(Dict.fromArray(fields)))', "JSON.stringify(JSON.Encode.object(Dict.fromArray(fields)))", /turns JSON into text/],
    [mixed, "let preamble =", "let text = OtherPrompt.build()\nlet preamble =", /uses OtherPrompt/],
    ["convex/wakeOnce.ts", "prompt: assembly.prompt,", "prompt: assembly.prompt + run.claimPayload.profile.findMe,", /outside the assembler/],
    ["convex/comments.ts", "import ", 'import { fence } from "../lib/es6/src/Rescript/WakePrompt.res.mjs";\nimport ', /without convex\/wakePrompt\.ts/],
  ]) {
    const problems = promptFenceProblems(edit(sources, file, from, to));
    assert.equal(problems.length, 1, `${to}\n${problems.join("\n")}`);
    assert.match(problems[0], problem);
    assert.ok(problems[0].startsWith(file));
  }
});

test("no cron or scheduled function can delete content", () => {
  const { roots, reached, problems } = backgroundDeletionProblems(convex);
  assert.deepEqual(problems, []);
  assert.deepEqual(roots, ["wakeBrowser:driveWakeInternal", "wakeScheduler:runTickInternal"]);
  for (const { name } of Object.values(JSON.parse(crons.export()))) assert.ok(roots.includes(name));
  // The walk must get past the function references to the code that writes.
  for (const key of ["wakeScheduledClaim:claimScheduledWake", "wakeResult:commitWakeResult"]) {
    assert.ok(reached.includes(key), key);
  }
});

test("a background deletion fails, however it is reached", () => {
  const cron = (name) =>
    edit(
      convex,
      "convex/crons.ts",
      "export default crons;",
      `crons.daily("expire", { hourUTC: 0, minuteUTC: 0 }, ${name}, {});\nexport default crons;`,
    );
  const expiry = (statement) => `
    import { internalMutationGeneric } from "convex/server";
    const expire = async (ctx, cutoff) => {
      for (const post of await ctx.db.query("posts").collect()) {
        if (post.createdAt < cutoff) ${statement}
      }
    };
    export const run = internalMutationGeneric({ args: {}, handler: (ctx) => expire(ctx, Date.now()) });`;
  const reference = 'makeFunctionReference("expiry:run")';
  const chain = "a background function deletes content: expiry:run > expiry:expire";
  for (const [target, statement] of [
    [reference, 'await ctx.db.delete("posts", post._id);'],
    ["internal.expiry.run", "await ctx.db.delete(post._id);"],
    [reference, 'await ctx.db.patch("posts", post._id, { deletedAt: Date.now() });'],
    [reference, 'await ctx.db.patch("posts", post._id, { reason: "" });'],
  ]) {
    const files = { ...cron(target), "convex/expiry.ts": expiry(statement) };
    assert.deepEqual(backgroundDeletionProblems(files).problems, [chain], statement);
  }

  // A real deletion helper called from the existing tick is found as well.
  const fromTick = edit(
    edit(
      convex,
      "convex/wakeTick.ts",
      'import { pacingLimits } from "./pacingLimits";',
      'import { pacingLimits } from "./pacingLimits";\nimport { scrubPostPromptCopies } from "./wakeModel";',
    ),
    "convex/wakeTick.ts",
    "    const now = Date.now();",
    "    const now = Date.now();\n    await scrubPostPromptCopies(wakeCtx, claimedPostIds[0]);",
  );
  const { problems } = backgroundDeletionProblems(fromTick);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /^a background function deletes content: .* > wakeModel:scrubPostPromptCopies$/);
});

test("a scheduled function the scan cannot follow fails", () => {
  const files = {
    "convex/later.ts":
      "export const plan = (ctx, job) => ctx.scheduler.runAfter(1_000, job.target, {});",
  };
  assert.deepEqual(backgroundDeletionProblems(files).problems, [
    "convex/later.ts:1 schedules a function this scan cannot follow",
  ]);
});
