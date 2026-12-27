import type { IdentityResolver } from "./identity";

export const workOsIdentityLimits = {
  MAX_SUBJECT_CHARS: 128,
  MAX_PUBLIC_HANDLE_CHARS: 64,
} as const;

const WORK_OS_USER_ID = /^user_[A-Za-z0-9_-]{1,120}$/;
const WORK_OS_ISSUER = "https://api.workos.com/";

export const isWorkOsUserId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= workOsIdentityLimits.MAX_SUBJECT_CHARS &&
  WORK_OS_USER_ID.test(value);

/**
 * WorkOS user ids are opaque profile identifiers. Hashing that identifier
 * gives comments a stable, bounded public handle without persisting or
 * projecting an email address, full name, session id, or raw provider id.
 */
export const deriveWorkOsPublicHandle = async (
  subjectId: string,
): Promise<string> => {
  if (!isWorkOsUserId(subjectId)) {
    throw new Error("invalid_workos_subject");
  }
  const bytes = new TextEncoder().encode(`ballast-workos-handle\0${subjectId}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `reader_${hex.slice(0, 12)}`;
};

/**
 * Resolve the principal from the WorkOS access token that Convex has already
 * validated against the checked-in custom-JWT configuration. No client-supplied
 * subject, role, handle, or account state is accepted.
 */
export const createWorkOsIdentityResolver = (): IdentityResolver =>
  async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    if (!identity.issuer.startsWith(WORK_OS_ISSUER)) return null;
    if (!isWorkOsUserId(identity.subject)) return null;
    return {
      subjectId: identity.subject,
      accountState: "active",
      publicDisplayHandle: await deriveWorkOsPublicHandle(identity.subject),
    };
  };

export const workOsIdentityResolver = createWorkOsIdentityResolver();
