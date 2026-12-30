// Staged by `stageFakeWakeProject` beside a copy of `convex/`; never product code.
import { fakeWakeAddress } from "./fakeWakeAddress";
import { isLocalDeployment } from "./fakeWakeDeployment";
import {
  createModelProvider,
  type ModelProvider,
  type ProviderTermination,
} from "./modelProvider";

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
