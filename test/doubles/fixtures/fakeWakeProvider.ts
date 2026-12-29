// Staged by `stageFakeWakeProject` beside a copy of `convex/`; never product code.
import { fakeWakeAddress } from "./fakeWakeAddress";
import {
  createModelProvider,
  type ModelProvider,
  type ProviderTermination,
} from "./modelProvider";

declare const process: { env: { CONVEX_CLOUD_URL?: string } };

// Convex sets this itself, so a copy pushed to a hosted deployment stays off.
const isLocalDeployment = (): boolean =>
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/?$/.test(
    process.env.CONVEX_CLOUD_URL ?? "",
  );

const localFake = createModelProvider(
  async ({ prompt, maxOutputTokens, timeoutMs }, signal) => {
    let response: Response;
    try {
      response = await fetch(fakeWakeAddress, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt, maxOutputTokens, timeoutMs }),
        signal,
      });
    } catch {
      return { kind: "connection_lost" };
    }
    return response.ok
      ? ((await response.json()) as ProviderTermination)
      : { kind: "ambiguous_status" };
  },
);

export const readLiveModelProvider = (): ModelProvider | undefined =>
  isLocalDeployment() ? localFake : undefined;
