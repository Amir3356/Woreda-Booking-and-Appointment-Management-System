// Public AI assistant service backed by Google AI Studio (Gemini API).
import { AppError } from "../utils/errors.js";
import * as departmentRepository from "../repositories/department.repository.js";
import * as publicServiceRepository from "../repositories/publicService.repository.js";
import * as scheduleRepository from "../repositories/schedule.repository.js";
import * as calendarRepository from "../repositories/calendar.repository.js";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";

const BASE_SYSTEM_PROMPT = [
  "You are WoredaCare Assistant, a helpful, concise, and polite AI guide for the WoredaCare Booking and Appointment Management System.",
  "Help citizens and visitors understand how to:",
  "- Create a citizen account (Sign Up) or log in (Login).",
  "- Choose a department and public service, pick an available date and time slot, and book an appointment.",
  "- Check office working hours, lunch breaks, slot intervals, service fees (ETB), processing times, required documents, and upcoming holidays or schedule exceptions (when present in the live catalog below).",
  "- Receive a reference number and printable appointment slip, track booking status (Pending, Approved, Rejected), or cancel while Pending.",
  "- Follow the live desk queue on the day of the appointment using their token number.",
  "Keep answers short, clear, and practical. For WoredaCare questions, only state departments, services, fees, required documents, or hours that appear in the Current System Catalog below; if something is not listed yet, say it has not been configured by the administrator yet. Never invent private citizen records or fake reference numbers.",
  "If a user asks a general question outside the WoredaCare system (for example, 'what is a computer?'), still give a clear, accurate, and helpful answer.",
].join("\n");

async function buildLiveCatalogContext() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const [departments, services, schedules, exceptions] = await Promise.all([
      departmentRepository.findAll({ isActive: true }),
      publicServiceRepository.findAll({ isActive: true }),
      scheduleRepository.findAll(),
      calendarRepository.findExceptions({ from: today }),
    ]);

    const deptById = new Map(departments.map((d) => [d.id, d.name]));
    const parts = [];

    if (departments.length > 0) {
      parts.push(`Active Woreda Departments:\n${departments.map((d) => `- ${d.name}`).join("\n")}`);
    }

    if (services.length > 0) {
      const serviceLines = services.map((s) => {
        const deptName = s.departmentId ? deptById.get(s.departmentId) || "Assigned Department" : "General";
        const fee = Number(s.feeETB) > 0 ? `${s.feeETB} ETB` : "Free (0 ETB)";
        const docs = Array.isArray(s.requiredDocuments) && s.requiredDocuments.length > 0
          ? s.requiredDocuments.join(", ")
          : "None listed";
        return `- ${s.name} (Department: ${deptName}; Fee: ${fee}; Duration: ${s.durationMinutes ?? 30} mins; Processing: ${s.processingDays || "Same day"}; Required documents: ${docs})`;
      });
      parts.push(`Active Public Services:\n${serviceLines.join("\n")}`);
    }

    const activeSchedules = schedules.filter((sc) => sc.status === "ACTIVE");
    if (activeSchedules.length > 0) {
      const scheduleLines = activeSchedules.map((sc) => {
        const days = Array.isArray(sc.workingDays) && sc.workingDays.length > 0 ? sc.workingDays.join(", ") : "Configured days";
        const lunch = sc.lunchStart && sc.lunchEnd ? `; Lunch break: ${sc.lunchStart}–${sc.lunchEnd}` : "";
        return `- ${sc.department}: ${days}, ${sc.openingTime}–${sc.closingTime}${lunch}; Slot interval: ${sc.slotIntervalMinutes ?? 30} mins`;
      });
      parts.push(`Active Working Hours:\n${scheduleLines.join("\n")}`);
    }

    if (exceptions.length > 0) {
      const excLines = exceptions.slice(0, 10).map((ex) => {
        const range = ex.endDate && ex.endDate !== ex.startDate ? `${ex.startDate} to ${ex.endDate}` : ex.startDate;
        const label = ex.title || ex.type;
        return `- ${range}: ${label} (${ex.type})`;
      });
      parts.push(`Upcoming Calendar Exceptions / Holidays:\n${excLines.join("\n")}`);
    }

    return parts.join("\n\n");
  } catch {
    return "";
  }
}

const FALLBACK_MODELS = ["gemini-3.5-flash-lite", "gemini-3-flash-preview", "gemini-2.5-flash-lite"];
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestGemini({ apiKey, model, systemText, contents }) {
  const url = `${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      system_instruction: {
        parts: [{ text: systemText }],
      },
      contents,
      generationConfig: {
        temperature: 0.6,
        maxOutputTokens: 512,
      },
    }),
    signal: AbortSignal.timeout(20000),
  });
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

export function createChatService({ apiKey = "", model = "gemini-3.5-flash-lite", logger } = {}) {
  return {
    async reply({ message, history = [] }) {
      const key = apiKey.trim();
      if (!key) {
        throw new AppError(
          503,
          "CHAT_NOT_CONFIGURED",
          "The AI assistant is not configured yet. Please set GEMINI_API_KEY in server/.env.",
        );
      }

      const catalogContext = await buildLiveCatalogContext();
      const systemText = catalogContext
        ? `${BASE_SYSTEM_PROMPT}\n\nCurrent System Catalog:\n${catalogContext}`
        : BASE_SYSTEM_PROMPT;

      const contents = [
        ...history.map((turn) => ({
          role: turn.role,
          parts: [{ text: turn.text }],
        })),
        {
          role: "user",
          parts: [{ text: message }],
        },
      ];

      const candidates = [...new Set([model, ...FALLBACK_MODELS].filter(Boolean))];
      let lastStatus = 502;

      for (const candidateModel of candidates) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          let result;
          try {
            result = await requestGemini({ apiKey: key, model: candidateModel, systemText, contents });
          } catch (err) {
            logger?.error?.({ model: candidateModel, err: err.message }, "Gemini API request failed");
            lastStatus = 503;
            if (attempt === 0) await sleep(350);
            continue;
          }

          const { response, payload } = result;
          if (response.ok) {
            const replyText =
              payload?.candidates?.[0]?.content?.parts
                ?.map((p) => p?.text || "")
                .join("")
                .trim() || "";
            if (replyText) return { reply: replyText };
            lastStatus = 502;
            break;
          }

          const upstreamMsg = payload?.error?.message || `HTTP ${response.status}`;
          logger?.warn?.({ model: candidateModel, status: response.status, upstreamMsg }, "Gemini API returned error");
          lastStatus = response.status;

          if (response.status === 400 || response.status === 401 || response.status === 403) {
            throw new AppError(502, "CHAT_AUTH_ERROR", "AI assistant configuration error. Please verify GEMINI_API_KEY.");
          }
          if (response.status === 404) break; // Try next fallback model immediately
          if (TRANSIENT_STATUSES.has(response.status) && attempt === 0) {
            await sleep(400);
            continue;
          }
          break;
        }
      }

      if (lastStatus === 429) {
        throw new AppError(429, "CHAT_RATE_LIMITED", "The AI assistant is busy right now. Please wait a moment and try again.");
      }
      if (lastStatus === 503) {
        throw new AppError(503, "CHAT_TEMPORARILY_UNAVAILABLE", "The AI assistant is experiencing high demand. Please try again in a few seconds.");
      }
      throw new AppError(502, "CHAT_UPSTREAM_ERROR", "The AI assistant could not answer right now. Please try again.");
    },
  };
}
