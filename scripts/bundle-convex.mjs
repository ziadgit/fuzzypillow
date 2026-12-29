// Bundle every Convex module into `.artifacts/convex/`.
//
// The directory is emptied first: esbuild never deletes old output, so the
// bundle of a renamed or removed module would otherwise stay there and be
// scanned as if it were current.
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = ".artifacts/convex";

const modules = (await readdir(path.join(root, "convex")))
  .filter((file) => file.endsWith(".ts"))
  .sort();
if (modules.length === 0) throw new Error("convex/ contains no modules to bundle");

await rm(path.join(root, output), { recursive: true, force: true });
try {
  await build({
    absWorkingDir: root,
    entryPoints: modules.map((file) => `convex/${file}`),
    bundle: true,
    platform: "neutral",
    conditions: ["convex"],
    format: "esm",
    outdir: output,
    outExtension: { ".js": ".mjs" },
    logLevel: "warning",
  });
} catch {
  // esbuild has already printed the errors.
  process.exit(1);
}

console.log(`Convex bundled: ${modules.length} module(s) in ${output}/`);
