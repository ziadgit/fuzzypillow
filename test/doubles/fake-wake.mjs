// Runs D-END for a browser rehearsal: `npm run rehearse:fake-wake`.
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLocalFakeProviderEndpoint,
  fakeWakeDemoPolicy,
  stageFakeWakeProject,
} from "./index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const endpoint = createLocalFakeProviderEndpoint();
const { address, port } = await endpoint.listen();
const { directory } = await stageFakeWakeProject({
  directory: path.join(root, ".artifacts/fake-wake"),
  port,
});

console.log(`REHEARSAL ONLY: fake model provider on http://${address}:${port}
Every wake it answers passes. It clears no provider, budget, or release gate.

Staged Convex project: ${path.relative(process.cwd(), directory)}
Follow "Fake-wake rehearsal" in README.md, then save these invented values on
the "Model controls (admin)" page:

${JSON.stringify(fakeWakeDemoPolicy.values, null, 2)}

Press Ctrl+C to stop.`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void endpoint.close());
}
