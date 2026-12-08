// Tokens for links sent by email (staff invitations, password resets): 32 random bytes in
// base64url (43 characters). Only the SHA-256 hash is stored, so a copy of the table cannot be used.
import { createHash, randomBytes } from "node:crypto";

export const newLinkToken = () => randomBytes(32).toString("base64url");

export const hashLinkToken = (token) => createHash("sha256").update(String(token)).digest("hex");
