// Verifies Google Identity Services ID tokens (the "credential" from the Continue with Google button):
// signature against Google's published keys, issuer, audience (this app's OAuth client ID) and expiry.
import { createRemoteJWKSet, jwtVerify } from "jose";

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
let jwks = null; // created on first use; jose caches and refreshes Google's keys

/** Verified claims ({sub, email, email_verified, name, ...}); throws when the token is not valid for clientId. */
export async function verifyGoogleIdToken(idToken, clientId) {
  jwks ??= createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: GOOGLE_ISSUERS,
    audience: clientId,
    algorithms: ["RS256"],
  });
  return payload;
}
