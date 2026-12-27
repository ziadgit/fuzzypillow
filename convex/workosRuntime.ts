type WorkOsProcess = {
  env?: {
    WORKOS_API_KEY?: string;
    WORKOS_CLIENT_ID?: string;
  };
};

declare const process: WorkOsProcess | undefined;

const runtimeProcess = (): WorkOsProcess | undefined =>
  typeof process === "undefined" ? undefined : process;

export const readRuntimeWorkOsEnv = (): NonNullable<WorkOsProcess["env"]> =>
  runtimeProcess()?.env ?? {};

export const readRuntimeWorkOsClientId = (): string | undefined =>
  readRuntimeWorkOsEnv().WORKOS_CLIENT_ID?.trim();
