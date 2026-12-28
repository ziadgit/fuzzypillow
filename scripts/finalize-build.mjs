// Finalize the production build.
//
// Source maps are emitted so a deployed stack trace can be resolved, but they
// must not be published: a `.map` file in the served bundle hands over the
// original source. This moves every map out of `dist/` into `build/sourcemaps/`
// (which is gitignored and never deployed) and strips the `sourceMappingURL`
// comment from the shipped JavaScript.
//
// The maps are uploaded to Sentry at build time with:
//   npx sentry sourcemap upload fuzzypillow/fuzzypillow-web build/sourcemaps
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const maps = path.join(root, "build/sourcemaps");

const walk = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(absolute)));
    else files.push(absolute);
  }
  return files;
};

let moved = 0;
let stripped = 0;
for (const file of await walk(dist)) {
  if (file.endsWith(".map")) {
    const relative = path.relative(dist, file);
    const destination = path.join(maps, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await rename(file, destination);
    moved += 1;
    continue;
  }
  if (!file.endsWith(".js")) continue;
  const contents = await readFile(file, "utf8");
  const cleaned = contents.replace(/\n?\/\/# sourceMappingURL=.*$/m, "");
  if (cleaned !== contents) {
    await writeFile(file, cleaned);
    stripped += 1;
  }
}

console.log(
  `build finalized: ${moved} source map(s) moved out of dist/, ${stripped} sourceMappingURL comment(s) stripped`,
);
