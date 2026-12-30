// Staged over the copy of `convex/workosRuntime.ts`; never product code. It reads
// no real setting, so a rehearsal cannot use the builder's WorkOS key.
import { isLocalDeployment } from "./fakeWakeDeployment";
import { fakeSignIn } from "./fakeWakeSignInAddress";

export const readRuntimeWorkOsEnv = (): {
  WORKOS_API_KEY?: string;
  WORKOS_CLIENT_ID?: string;
} =>
  isLocalDeployment()
    ? { WORKOS_API_KEY: fakeSignIn.apiKey, WORKOS_CLIENT_ID: fakeSignIn.clientId }
    : {};

export const readRuntimeWorkOsClientId = (): string | undefined =>
  readRuntimeWorkOsEnv().WORKOS_CLIENT_ID;
