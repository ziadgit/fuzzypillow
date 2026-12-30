// Staged by `stageFakeWakeProject` beside a copy of `convex/`; never product code.
import { isLocalDeployment } from "./fakeWakeDeployment";
import { fakeSignIn } from "./fakeWakeSignInAddress";
import {
  createWorkOsGateway as createProductGateway,
  WorkOsConfigurationError,
  type WorkOsConfig,
  type WorkOsGateway,
} from "./workosProvider";

const WORK_OS_ORIGIN = "https://api.workos.com";

const loopbackFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== WORK_OS_ORIGIN) throw new Error("unexpected sign-in address");
  return fetch(`${fakeSignIn.apiOrigin}${url.pathname}${url.search}`, init);
};

/** The product's own gateway and SDK, talking to the stand-in on this machine. */
export const createWorkOsGateway = (config: WorkOsConfig): WorkOsGateway => {
  if (!isLocalDeployment()) throw new WorkOsConfigurationError();
  const gateway = createProductGateway(config, loopbackFetch);
  return {
    ...gateway,
    getAuthorizationUrl: (input) => {
      const url = new URL(gateway.getAuthorizationUrl(input));
      return `${fakeSignIn.pageOrigin}${url.pathname}${url.search}`;
    },
  };
};
