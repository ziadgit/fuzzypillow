export const WORK_OS_IDENTIFIER_LIMITS = {
  MAX_CLIENT_ID_CHARS: 128,
  MAX_USER_ID_CHARS: 128,
} as const;

const WORK_OS_CLIENT_ID = /^client_[A-Za-z0-9_-]{1,120}$/;
const WORK_OS_USER_ID = /^user_[A-Za-z0-9_-]{1,120}$/;
const WORK_OS_LEGACY_ISSUER = "https://api.workos.com/";

export const isWorkOsClientId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= WORK_OS_IDENTIFIER_LIMITS.MAX_CLIENT_ID_CHARS &&
  WORK_OS_CLIENT_ID.test(value);

export const isWorkOsUserId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= WORK_OS_IDENTIFIER_LIMITS.MAX_USER_ID_CHARS &&
  WORK_OS_USER_ID.test(value);

/**
 * Accept only the issuers configured by convex/auth.config.ts. The legacy
 * issuer is audience-bound to the WorkOS client; the scoped issuer must match
 * that exact client id.
 */
export const isWorkOsIssuer = (
  value: unknown,
  clientId: string | undefined,
): value is string => {
  if (typeof value !== "string") return false;
  if (value === WORK_OS_LEGACY_ISSUER) return true;
  return (
    isWorkOsClientId(clientId) &&
    value === `https://api.workos.com/user_management/${clientId}`
  );
};
