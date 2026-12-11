// Validation schema for the public Hero chatbot endpoint (POST /api/v1/chat).
import { z } from "zod";

export const chatSchema = z.object({
  message: z
    .string({ required_error: "Message is required." })
    .trim()
    .min(1, "Please enter a message.")
    .max(1000, "Message must be at most 1000 characters."),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "model"]),
        text: z.string().trim().min(1).max(2000),
      }),
    )
    .max(12)
    .optional()
    .default([]),
});
