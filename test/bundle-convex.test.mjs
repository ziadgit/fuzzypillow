import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const withWorkspace = async (run) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "fuzzypillow-bundle-"));
  try {
    for (const directory of ["scripts", "convex", ".artifacts/convex/nested"]) {
      await mkdir(path.join(workspace, directory), { recursive: true });
    }
    await copyFile(
      path.join(root, "scripts/bundle-convex.mjs"),
      path.join(workspace, "scripts/bundle-convex.mjs"),
    );
    await symlink(path.join(root, "node_modules"), path.join(workspace, "node_modules"), "dir");
    await writeFile(path.join(workspace, "convex/shared.ts"), "export const shared: number = 1;\n");
    await writeFile(
      path.join(workspace, "convex/before.ts"),
      'import { shared } from "./shared";\nexport const value = shared + 1;\n',
    );
    await run({
      workspace,
      bundle: () =>
        spawnSync(process.execPath, ["scripts/bundle-convex.mjs"], { cwd: workspace, encoding: "utf8" }),
      outputs: async () => {
        const directory = path.join(workspace, ".artifacts/convex");
        const files = (await readdir(directory)).sort();
        return Promise.all(
          files.map(async (file) => [file, await readFile(path.join(directory, file), "utf8")]),
        );
      },
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
};

const names = (outputs) => outputs.map(([file]) => file);

test("the bundle step removes stale output and repeats byte for byte", async () => {
  await withWorkspace(async ({ workspace, bundle, outputs }) => {
    const forbidden = `export const key = "${"sk_" + "live_"}${"a".repeat(12)}";\n`;
    await writeFile(path.join(workspace, ".artifacts/convex/retired-module.mjs"), forbidden);
    await writeFile(path.join(workspace, ".artifacts/convex/nested/retired.mjs"), forbidden);
    await writeFile(path.join(workspace, ".artifacts/other.json"), "{}");

    const first = bundle();
    assert.equal(first.status, 0, first.stderr);
    const firstOutputs = await outputs();
    assert.deepEqual(names(firstOutputs), ["before.mjs", "shared.mjs"]);

    assert.equal(bundle().status, 0);
    assert.deepEqual(await outputs(), firstOutputs);
    assert.equal(await readFile(path.join(workspace, ".artifacts/other.json"), "utf8"), "{}");

    await rename(path.join(workspace, "convex/before.ts"), path.join(workspace, "convex/after.ts"));
    assert.equal(bundle().status, 0);
    assert.deepEqual(names(await outputs()), ["after.mjs", "shared.mjs"]);
    assert.deepEqual((await readdir(path.join(workspace, "convex"))).sort(), ["after.ts", "shared.ts"]);
  });
});

test("a failed bundle exits non-zero and leaves no earlier output to pass as current", async () => {
  await withWorkspace(async ({ workspace, bundle }) => {
    assert.equal(bundle().status, 0);
    await writeFile(path.join(workspace, "convex/broken.ts"), 'export * from "./missing";\n');
    const failed = bundle();
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /Could not resolve "\.\/missing"/);
    await assert.rejects(readdir(path.join(workspace, ".artifacts/convex")), { code: "ENOENT" });
  });
});

test("the local bundle holds exactly the current Convex modules", async () => {
  const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.match(packageJson.scripts["check:convex"], /&& node scripts\/bundle-convex\.mjs$/);
  const modules = (await readdir(path.join(root, "convex"))).filter((file) => file.endsWith(".ts"));
  assert.deepEqual(
    (await readdir(path.join(root, ".artifacts/convex"))).sort(),
    modules.map((file) => file.replace(/\.ts$/, ".mjs")).sort(),
  );
});
