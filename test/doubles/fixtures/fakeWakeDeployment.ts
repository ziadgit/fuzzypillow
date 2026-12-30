// Staged by `stageFakeWakeProject` beside a copy of `convex/`; never product code.
declare const process: { env: { CONVEX_CLOUD_URL?: string } };

// Convex sets this itself, so a copy pushed to a hosted deployment stays off.
export const isLocalDeployment = (): boolean =>
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/?$/.test(
    process.env.CONVEX_CLOUD_URL ?? "",
  );
