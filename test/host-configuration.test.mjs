import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import viteConfig from "../vite.config.mjs";

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
const host = JSON.parse(await read("vercel.json"));
const appRoutes = ["/callback", "/privacy", "/terms"];
const built = new Set(["/index.html", "/assets/index-abc.js", "/assets/index-abc.css"]);

// Vercel serves an existing file first, then the first matching rewrite. The
// query string takes no part in matching. A source with pattern syntax is
// refused here, because this model only compares exact paths.
const serve = ({ rewrites }, address) => {
  const { pathname } = new URL(address, "https://app.example.com");
  const file = pathname === "/" ? "/index.html" : pathname;
  if (built.has(file)) return file;
  for (const { source, destination } of rewrites) {
    assert.match(source, /^(?:\/[a-z]+)+$/, `not an exact path: ${source}`);
    if (source === pathname) return destination;
  }
  return null;
};

test("the host runs the existing build and publishes its output", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  assert.equal(host.buildCommand, "npm run build");
  assert.equal(typeof scripts.build, "string");
  assert.equal(host.outputDirectory, viteConfig.build.outDir);
  assert.equal(host.framework, "vite");
});

test("the host configuration holds no other setting, such as an account id or a variable", () => {
  assert.deepEqual(Object.keys(host).sort(), [
    "$schema",
    "buildCommand",
    "framework",
    "outputDirectory",
    "rewrites",
    "trailingSlash",
  ]);
  for (const rewrite of host.rewrites) {
    assert.deepEqual(Object.keys(rewrite).sort(), ["destination", "source"]);
  }
});

test("the app page answers at each app address", async () => {
  assert.deepEqual(host.rewrites.map(({ source }) => source).sort(), appRoutes);
  for (const route of ["/", ...appRoutes]) assert.equal(serve(host, route), "/index.html", route);
  assert.equal(serve(host, "/callback?code=fixture-code&state=fixture-state"), "/index.html");
  // `/privacy/` redirects to `/privacy` instead of failing.
  assert.equal(host.trailingSlash, false);
  // The app page is also served below other paths, so its files need absolute addresses.
  assert.doesNotMatch(await read("index.html"), /(?:src|href)="(?!\/)/);
  assert.equal(viteConfig.base ?? "/", "/");
});

test("a missing file is not answered with the app page", () => {
  assert.equal(serve(host, "/assets/index-abc.js"), "/assets/index-abc.js");
  for (const address of ["/assets/index-old.js", "/assets/index-old.css", "/favicon.ico", "/callback/x.js", "/unknown"]) {
    assert.equal(serve(host, address), null, address);
  }
  const catchAll = { rewrites: [{ source: "/(.*)", destination: "/index.html" }] };
  assert.throws(() => serve(catchAll, "/assets/index-old.js"), /not an exact path/);
});

test("the local link to a Vercel account stays out of Git", async () => {
  assert.match(await read(".gitignore"), /^\.vercel\/$/m);
});
