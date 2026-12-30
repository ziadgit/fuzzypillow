import { NotFoundException, WorkOS } from "@workos-inc/node";
import type { ProviderAccountCloser } from "./accountClosure";
import { isWorkOsClientId, isWorkOsUserId } from "./workosProtocol";
import { readRuntimeWorkOsEnv } from "./workosRuntime";

export type WorkOsRuntimeEnv = {
  WORKOS_API_KEY?: string;
  WORKOS_CLIENT_ID?: string;
};

export type WorkOsConfig = {
  apiKey: string;
  clientId: string;
};

export type WorkOsUser = { id: string };
export type WorkOsSession = {
  accessToken: string;
  refreshToken: string;
  subjectId: string;
};

export type WorkOsPkce = {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
};

export type WorkOsAuthorizationInput = {
  redirectUri: string;
  codeChallenge: string;
  state: string;
};

export type WorkOsGateway = {
  getUser(userId: string): Promise<WorkOsUser>;
  deleteUser(userId: string): Promise<void>;
  getAuthorizationUrl(input: WorkOsAuthorizationInput): string;
  authenticateWithCode(input: {
    clientId: string;
    code: string;
    codeVerifier: string;
  }): Promise<{
    user: WorkOsUser;
    accessToken: string;
    refreshToken: string;
  }>;
  authenticateWithRefreshToken(input: {
    clientId: string;
    refreshToken: string;
  }): Promise<{
    user: WorkOsUser;
    accessToken: string;
    refreshToken: string;
  }>;
};

export class WorkOsConfigurationError extends Error {
  readonly code = "workos_configuration_missing";

  constructor() {
    super("WorkOS server configuration is missing");
    this.name = "WorkOsConfigurationError";
  }
}

export class WorkOsRequestError extends Error {
  readonly code = "workos_request_invalid";

  constructor(message: string) {
    super(message);
    this.name = "WorkOsRequestError";
  }
}

export const readWorkOsConfig = (env: WorkOsRuntimeEnv): WorkOsConfig => {
  const apiKey = env.WORKOS_API_KEY?.trim();
  const clientId = env.WORKOS_CLIENT_ID?.trim();
  if (!apiKey || !clientId || !isWorkOsClientId(clientId)) {
    throw new WorkOsConfigurationError();
  }
  return { apiKey, clientId };
};

export const readRuntimeWorkOsConfig = (): WorkOsConfig =>
  readWorkOsConfig(readRuntimeWorkOsEnv() ?? {});

export const createWorkOsGateway = (
  config: WorkOsConfig,
  fetchFn?: typeof fetch,
): WorkOsGateway => {
  const client = new WorkOS({
    apiKey: config.apiKey,
    clientId: config.clientId,
    maxRetries: 0,
    ...(fetchFn === undefined ? {} : { fetchFn }),
  });
  return {
    getUser: (userId) => client.userManagement.getUser(userId),
    deleteUser: (userId) => client.userManagement.deleteUser(userId),
    getAuthorizationUrl: (input) =>
      client.userManagement.getAuthorizationUrl({
        clientId: config.clientId,
        // The builder selected AuthKit with email magic link only. Selecting
        // the AuthKit provider here never requests a social/Google provider.
        provider: "authkit",
        screenHint: "sign-in",
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        codeChallengeMethod: "S256",
        state: input.state,
      }),
    authenticateWithCode: (input) =>
      client.userManagement.authenticateWithCode(input),
    authenticateWithRefreshToken: (input) =>
      client.userManagement.authenticateWithRefreshToken(input),
  };
};

export const workOsUserExists = async (
  gateway: WorkOsGateway,
  userId: string,
): Promise<boolean> => {
  if (!isWorkOsUserId(userId)) return false;
  try {
    const user = await gateway.getUser(userId);
    return user.id === userId;
  } catch {
    return false;
  }
};

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
};

/** Create one bounded PKCE verifier/challenge pair for a browser redirect. */
export const createWorkOsPkce = async (): Promise<WorkOsPkce> => {
  const verifier = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    codeVerifier: verifier,
    codeChallenge: toBase64Url(new Uint8Array(digest)),
    state: toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32))),
  };
};

const isPrintableToken = (value: string): boolean =>
  value.length > 0 &&
  value.length <= 512 &&
  !/[\p{Cc}\p{Cf}\s]/u.test(value);

const isPkceValue = (value: string): boolean =>
  /^[A-Za-z0-9_-]{43,128}$/.test(value);

const assertValidRedirectUri = (value: string): void => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WorkOsRequestError("redirect URI is invalid");
  }
  const loopback =
    url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]");
  if (
    (url.protocol !== "https:" && !loopback) ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new WorkOsRequestError("redirect URI is invalid");
  }
};

export const createWorkOsSignupUrl = (
  gateway: WorkOsGateway,
  config: WorkOsConfig,
  input: WorkOsAuthorizationInput,
): string => {
  assertValidRedirectUri(input.redirectUri);
  if (!isPkceValue(input.codeChallenge) || input.codeChallenge.length !== 43) {
    throw new WorkOsRequestError("PKCE challenge is invalid");
  }
  if (
    input.state.length < 16 ||
    input.state.length > 256 ||
    !/^[A-Za-z0-9._~-]+$/.test(input.state)
  ) {
    throw new WorkOsRequestError("OAuth state is invalid");
  }
  return gateway.getAuthorizationUrl(input);
};

export const exchangeWorkOsCode = async (
  gateway: WorkOsGateway,
  config: WorkOsConfig,
  input: { code: string; codeVerifier: string },
): Promise<WorkOsSession> => {
  if (!isPrintableToken(input.code)) {
    throw new WorkOsRequestError("authorization code is invalid");
  }
  if (!isPkceValue(input.codeVerifier)) {
    throw new WorkOsRequestError("PKCE verifier is invalid");
  }
  let result: Awaited<ReturnType<WorkOsGateway["authenticateWithCode"]>>;
  try {
    result = await gateway.authenticateWithCode({
      clientId: config.clientId,
      code: input.code,
      codeVerifier: input.codeVerifier,
    });
  } catch {
    throw new WorkOsRequestError("WorkOS authentication failed");
  }
  if (
    !isWorkOsUserId(result.user.id) ||
    !result.accessToken ||
    !result.refreshToken
  ) {
    throw new WorkOsRequestError("WorkOS session response is invalid");
  }
  return {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    subjectId: result.user.id,
  };
};

export const refreshWorkOsSession = async (
  gateway: WorkOsGateway,
  config: WorkOsConfig,
  refreshToken: string,
): Promise<WorkOsSession> => {
  if (!isPrintableToken(refreshToken)) {
    throw new WorkOsRequestError("refresh token is invalid");
  }
  let result: Awaited<ReturnType<WorkOsGateway["authenticateWithRefreshToken"]>>;
  try {
    result = await gateway.authenticateWithRefreshToken({
      clientId: config.clientId,
      refreshToken,
    });
  } catch {
    throw new WorkOsRequestError("WorkOS session refresh failed");
  }
  if (
    !isWorkOsUserId(result.user.id) ||
    !result.accessToken ||
    !result.refreshToken
  ) {
    throw new WorkOsRequestError("WorkOS session response is invalid");
  }
  return {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    subjectId: result.user.id,
  };
};

export const isWorkOsNotFound = (error: unknown): boolean => {
  if (error instanceof NotFoundException) return true;
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    rawData?: { status?: unknown };
  };
  return (
    candidate.status === 404 ||
    candidate.statusCode === 404 ||
    candidate.rawData?.status === 404
  );
};

export type WorkOsClosureResult =
  | { status: "completed" }
  | { status: "already_closed" }
  | { status: "failed" };

export const deleteWorkOsAccount = async (
  gateway: WorkOsGateway,
  subjectId: string,
): Promise<WorkOsClosureResult> => {
  try {
    await gateway.deleteUser(subjectId);
    return { status: "completed" };
  } catch (error) {
    return { status: isWorkOsNotFound(error) ? "already_closed" : "failed" };
  }
};

/** `connect` runs only when a deletion is due, so it may read the secret. */
export const createWorkOsAccountCloser = (
  connect: () => WorkOsGateway,
): ProviderAccountCloser => ({
  deleteAccount: async (subjectId) => {
    if (!isWorkOsUserId(subjectId)) return "failed";
    let gateway: WorkOsGateway;
    try {
      gateway = connect();
    } catch (error) {
      return error instanceof WorkOsConfigurationError
        ? "unconfigured"
        : "failed";
    }
    return (await deleteWorkOsAccount(gateway, subjectId)).status;
  },
});
