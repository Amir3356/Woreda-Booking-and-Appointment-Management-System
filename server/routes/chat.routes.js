// /api/v1/chat (public assistant endpoint with body validation).
import { Router } from "express";
import { validate } from "../middleware/validate.js";
import { chatSchema } from "../validations/chat.validation.js";

export function createChatRoutes(c) {
  const router = Router();
  router.post("/", validate({ body: chatSchema }), c.reply);
  return router;
}
