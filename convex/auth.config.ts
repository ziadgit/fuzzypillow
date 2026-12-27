import { createWorkOsAuthConfig } from "./workosAuthConfig";
import { readRuntimeWorkOsClientId } from "./workosRuntime";

export default createWorkOsAuthConfig(readRuntimeWorkOsClientId());
