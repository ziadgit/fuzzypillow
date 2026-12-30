// Staged over the copy of `convex/auth.config.ts`; never product code. A hosted
// deployment has no client id here, so it refuses this configuration.
import type { AuthConfig } from "convex/server";
import { fakeSignIn } from "./fakeWakeSignInAddress";
import { createWorkOsAuthConfig } from "./workosAuthConfig";
import { readRuntimeWorkOsClientId } from "./workosRuntime";

const jwks = `data:application/json;base64,${btoa(JSON.stringify(fakeSignIn.jwks))}`;

export default {
  providers: createWorkOsAuthConfig(readRuntimeWorkOsClientId()).providers.map(
    (provider) => ({ ...provider, jwks }),
  ),
} as AuthConfig;
