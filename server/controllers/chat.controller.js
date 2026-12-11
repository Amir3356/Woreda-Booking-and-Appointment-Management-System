// /api/v1/chat — public Hero assistant endpoint.
import { ok } from "../utils/response.js";

export function createChatController(chatService) {
  return {
    async reply(req, res) {
      const data = await chatService.reply(req.body);
      ok(res, 200, "Reply generated.", data);
    },
  };
}
