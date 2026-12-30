// Serves the real browser app for a rehearsal, without the builder's environment.
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Not the usual 5173, where `npm run dev` may be using a real deployment. */
export const REHEARSAL_APP_PORT = 5183;
export const LOCAL_CONVEX_URL = "http://127.0.0.1:3210";

/**
 * Vite options for the rehearsal. `environment` loses every `VITE_` value, such
 * as a Sentry DSN, because Vite also reads those from the process.
 */
export function rehearsalAppOptions(
  convexUrl = LOCAL_CONVEX_URL,
  environment = process.env,
) {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(convexUrl)) {
    throw new Error("the rehearsal app needs a Convex address on this machine");
  }
  for (const name of Object.keys(environment)) {
    if (name.startsWith("VITE_") || name === "VERCEL_GIT_COMMIT_SHA") {
      delete environment[name];
    }
  }
  environment.VITE_CONVEX_URL = convexUrl;
  return {
    root,
    configFile: path.join(root, "vite.config.mjs"),
    envDir: false,
    cacheDir: path.join(root, ".artifacts/rehearsal-vite"),
    server: {
      host: "localhost",
      port: REHEARSAL_APP_PORT,
      strictPort: true,
      // A reload signs everyone out, so staged files must not cause one.
      watch: { ignored: ["**/.artifacts/**"] },
    },
  };
}
