// /api/v1/admin/users.
import { ok, okWithCursor } from "../utils/response.js";

export function createStaffController(staffService) {
  return {
    async list(req, res) {
      const { items, cursor } = await staffService.list(req.validatedQuery);
      okWithCursor(res, "Accounts retrieved successfully.", items, cursor);
    },
    async listCitizens(req, res) {
      const { items, cursor, totalRegistered, filters } = await staffService.listCitizens(req.caller, req.validatedQuery);
      okWithCursor(res, "Citizens retrieved successfully.", items, cursor, { totalRegistered, filters });
    },
    async provision(req, res) {
      const { id, invitation } = await staffService.provision(req.body);
      const message = !invitation
        ? "Staff account provisioned successfully."
        : invitation.failed
          ? "Staff account created, but the invitation email could not be sent. Use Resend invitation."
          : invitation.emailed
            ? `Staff account created. An invitation link was sent to ${invitation.sentTo}.`
            : "Staff account created. Email is not configured, so the invitation link was not emailed.";
      ok(res, 201, message, { id, invitation });
    },
    async resendInvitation(req, res) {
      const invitation = await staffService.resendInvitation(req.params.id);
      ok(res, 200, invitation.emailed
        ? `A new invitation link was sent to ${invitation.sentTo}.`
        : "Email is not configured, so the new invitation link was not emailed.", invitation);
    },
    async update(req, res) {
      ok(res, 200, "Staff account updated successfully.", await staffService.update(req.params.id, req.body));
    },
    async toggleStatus(req, res) {
      ok(res, 200, "Account status updated.", { id: req.params.id, isActive: await staffService.toggleStatus(req.params.id) });
    },
    async remove(req, res) {
      await staffService.remove(req.params.id);
      ok(res, 200, "Account deleted.", null);
    },
  };
}
