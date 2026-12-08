// Staff invitations. The administrator creates a staff account without a password (Admin > Account
// Provision); the staff member is emailed a link /accept-invite?token=..., chooses a password there
// and is signed in to their portal.
//
// The token is 32 random bytes (base64url) and only its SHA-256 hash is stored. A link works once
// and for INVITE_TTL_HOURS; sending a new invitation withdraws the previous one.
import { ConflictError, NotFoundError } from "../utils/errors.js";
import { newId } from "../utils/id.js";
import { hashLinkToken as hashToken, newLinkToken } from "../utils/linkToken.js";
import { roleLabel } from "../models/user.model.js";
import * as users from "../repositories/user.repository.js";
import * as invitations from "../repositories/invitation.repository.js";

export const INVITE_TTL_HOURS = 72;
const INVALID_LINK = "This invitation link is invalid, has expired or was already used. Ask your administrator to send a new invitation.";

/** A staff account that has not chosen a password yet (invited, not activated). */
export const isPendingInvite = (user) => Boolean(user) && user.role !== "CITIZEN" && !user.passwordHash && user.authProvider !== "google";

/**
 * appUrl: base URL of the web client, e.g. http://localhost:3000.
 * exposeLinks: also return the link to the administrator (development without SMTP), so the flow
 * can be tried locally; never in production.
 */
export function createInvitationService({ mail, appUrl, exposeLinks = false }) {
  const base = String(appUrl || "http://localhost:3000").replace(/\/+$/, "");

  return {
    /** Emails a new invitation to a pending staff account. Returns {sentTo, expiresInHours, inviteLink?}. */
    async send(user) {
      if (!isPendingInvite(user)) throw new ConflictError("this account is already activated");
      const token = newLinkToken();
      await invitations.create({ id: newId("inv"), userId: user.id, tokenHash: hashToken(token), ttlSeconds: INVITE_TTL_HOURS * 3600 });
      const link = `${base}/accept-invite?token=${encodeURIComponent(token)}`;
      await mail.sendStaffInvitation({
        to: user.email,
        fullName: user.fullName,
        roleLabel: roleLabel(user.role),
        departmentName: user.departmentName || null,
        link,
        expiresInHours: INVITE_TTL_HOURS,
      });
      return {
        sentTo: user.email,
        emailed: Boolean(mail.configured), // false: SMTP not set up (development), the link was only logged
        expiresInHours: INVITE_TTL_HOURS,
        ...(exposeLinks && !mail.configured ? { inviteLink: link } : {}),
      };
    },

    /** The account an invitation link belongs to, for the "choose your password" page. */
    async lookup(token) {
      const invite = await invitations.findOpen(hashToken(token));
      const user = invite && (await users.findById(invite.userId));
      if (!user || !isPendingInvite(user)) throw new NotFoundError(INVALID_LINK);
      return { invite, user };
    },

    /** Uses up the invitation (single use); throws when another request already did. */
    async consume(invite) {
      if (!(await invitations.consume(invite.id))) throw new NotFoundError(INVALID_LINK);
    },
  };
}
