import type { AccountStateReader, IdentityResolver } from "./identity";
import { isWorkOsIssuer, isWorkOsUserId } from "./workosProtocol";
import { readRuntimeWorkOsClientId } from "./workosRuntime";

export const workOsIdentityLimits = {
  MAX_SUBJECT_CHARS: 128,
  MAX_PUBLIC_HANDLE_CHARS: 64,
} as const;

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
  const bytes = new TextEncoder().encode(`fuzzypillow-workos-handle\0${subjectId}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `reader_${hex.slice(0, 16)}`;
};

const resolveWorkOsIdentity = async (
  ctx: Parameters<IdentityResolver>[0],
  clientId: string | undefined,
) => {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) return null;
  if (!isWorkOsIssuer(identity.issuer, clientId)) return null;
  if (!isWorkOsUserId(identity.subject)) return null;
  return {
    subjectId: identity.subject,
    accountState: "active" as const,
    publicDisplayHandle: await deriveWorkOsPublicHandle(identity.subject),
  };
};

/**
 * Resolve the principal from the WorkOS access token that Convex has already
 * validated against the checked-in custom-JWT configuration. No client-supplied
 * subject, role, handle, or account state is accepted.
 */
export const createWorkOsIdentityResolver = (
  clientId?: string,
): IdentityResolver =>
  async (ctx) => resolveWorkOsIdentity(ctx, clientId);

export const workOsIdentityResolver: IdentityResolver = (ctx) =>
  resolveWorkOsIdentity(ctx, readRuntimeWorkOsClientId());

/**
 * WorkOS keeps no inactive state that fuzzypillow stores, so a valid user id is
 * active, as it is for a signed-in caller. Closure is checked separately. An
 * account deleted only inside WorkOS is not seen here (SL-04).
 */
export const workOsAccountStateReader: AccountStateReader = async (
  _ctx,
  subjectId,
) => (isWorkOsUserId(subjectId) ? "active" : "inactive");
