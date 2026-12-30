// Runs D-END, D-SIGNIN, and the app for a browser rehearsal:
// `npm run rehearse:fake-wake [-- <local Convex URL>]`.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  createLocalFakeProviderEndpoint,
  createLocalSignInStandIn,
  fakeSignInPeople,
  fakeWakeDemoPolicy,
  stageFakeWakeProject,
} from "./index.mjs";
import { REHEARSAL_APP_PORT, rehearsalAppOptions } from "./rehearsal-app.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const appOptions = rehearsalAppOptions(process.argv[2]);
const endpoint = createLocalFakeProviderEndpoint();
const { address, port } = await endpoint.listen();
const standIn = createLocalSignInStandIn();
const signIn = await standIn.listen();
const { directory } = await stageFakeWakeProject({
  directory: path.join(root, ".artifacts/fake-wake"),
  port,
  signIn,
});
const app = await createServer(appOptions);
await app.listen();

console.log(`REHEARSAL ONLY: fake model provider on http://${address}:${port}
Every wake it answers passes. The people who can sign in are invented:
${fakeSignInPeople.map(({ id, label }) => `  ${label}: ${id}`).join("\n")}
It clears no sign-in, provider, budget, or release gate.

App: http://localhost:${REHEARSAL_APP_PORT}, using Convex at ${process.env.VITE_CONVEX_URL}
Sign-in page: ${signIn.pageOrigin} (the browser warns about its certificate)

Staged Convex project: ${path.relative(process.cwd(), directory)}
Follow "Fake-wake rehearsal" in README.md, then save these invented values on
the "Model controls (admin)" page:

${JSON.stringify(fakeWakeDemoPolicy.values, null, 2)}

Press Ctrl+C to stop.`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await Promise.all([endpoint.close(), standIn.close(), app.close()]);
    process.exit();
  });
}
