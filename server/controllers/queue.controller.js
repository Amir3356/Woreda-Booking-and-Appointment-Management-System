// /api/v1/queue (officer desk).
import { ok } from "../utils/response.js";

export function createQueueController(queueService) {
  return {
    async checkIn(req, res) {
      ok(res, 200, "Citizen checked in and queue token issued.", await queueService.checkIn(req.caller, req.body));
    },
    async mine(req, res) {
      ok(res, 200, "Your queue position retrieved successfully.", await queueService.mine(req.caller));
    },
    async board(req, res) {
      ok(res, 200, "Queue retrieved successfully.", await queueService.board(req.caller, req.validatedQuery.departmentId));
    },
    async callNext(req, res) {
      const out = await queueService.callNext(req.caller, req.body);
      ok(res, 200, `Token ${out.calledToken} called to Counter #${out.counterNumber}.`, out);
    },
    async finalize(req, res) {
      const out = await queueService.finalize(req.caller, req.params.id, req.body);
      const moved = out.queueUpdated ? ` ${out.queueUpdated} citizen${out.queueUpdated === 1 ? "" : "s"} moved up in the queue and ${out.queueUpdated === 1 ? "was" : "were"} emailed.` : "";
      const done = req.body.status === "COMPLETED" ? "Service completed." : "Marked as no-show.";
      ok(res, 200, `${done}${moved}`, out);
    },
  };
}
