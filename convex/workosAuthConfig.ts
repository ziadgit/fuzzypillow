import type { AuthConfig } from "convex/server";
import { isWorkOsClientId } from "./workosProtocol";

/**
 * Build Convex's custom-JWT validation configuration for WorkOS AuthKit.
 * The API key is not involved: only the public client id selects the issuer
 * audience and JWKS endpoint.
 */
export const createWorkOsAuthConfig = (
  rawClientId: string | undefined,
): AuthConfig => {
  const clientId = rawClientId?.trim();
  if (!isWorkOsClientId(clientId)) {
    throw new Error("WORKOS_CLIENT_ID must be configured");
  }
  const jwks = `https://api.workos.com/sso/jwks/${clientId}`;
  return {
    providers: [
      {
        type: "customJwt",
        issuer: "https://api.workos.com/",
        algorithm: "RS256",
        jwks,
        applicationID: clientId,
      },
      {
        type: "customJwt",
        issuer: `https://api.workos.com/user_management/${clientId}`,
        algorithm: "RS256",
        jwks,
      },
    ],
  };
};
