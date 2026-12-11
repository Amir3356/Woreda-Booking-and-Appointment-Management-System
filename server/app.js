// Builds the Express application. Layers, from the outside in:
//   middleware (helmet, request id, log, CORS, rate limit, JSON body, auth, zod validation) → routes → controllers → services → repositories → PostgreSQL
import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { config } from "./config/index.js";
import { logger } from "./config/logger.js";
import { requestId } from "./middleware/requestId.js";
import { requestLogger } from "./middleware/requestLogger.js";
import cors from "cors";
import { allowedOrigins, corsOptions } from "./config/cors.js";
import { AUTH_RATE_LIMITS, rateLimit } from "./middleware/rateLimit.js";
import { authenticate, AUTH_COOKIE_NAME } from "./middleware/jwt.js";
import { csrfProtection } from "./middleware/csrf.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import { createRealtimeService } from "./services/realtime.service.js";
import { createEventService } from "./services/event.service.js";
import { createAuthService } from "./services/auth.service.js";
import { createMailService } from "./services/mail.service.js";
import { createEmailQueue } from "./services/emailQueue.service.js";
import { createInvitationService } from "./services/invitation.service.js";
import { PUBLIC_AUTH_PATHS } from "./routes/auth.routes.js";
import { createProfileService } from "./services/profile.service.js";
import { createStaffService } from "./services/staff.service.js";
import { createSettingsService } from "./services/settings.service.js";
import { createDepartmentService } from "./services/department.service.js";
import { createPublicServiceService } from "./services/publicService.service.js";
import { createScheduleService } from "./services/schedule.service.js";
import { createAvailabilityService } from "./services/availability.service.js";
import { createScheduleManagementService } from "./services/scheduleManagement.service.js";
import { createAuditService } from "./services/audit.service.js";
import { createChatService } from "./services/chat.service.js";
import { createAppointmentService } from "./services/appointment.service.js";
import { createReportService } from "./services/report.service.js";
import { createQueueService } from "./services/queue.service.js";
import { createQueuePositionService } from "./services/queuePosition.service.js";
import { createAuthController } from "./controllers/auth.controller.js";
import { createProfileController } from "./controllers/profile.controller.js";
import { createStaffController } from "./controllers/staff.controller.js";
import { createSettingsController } from "./controllers/settings.controller.js";
import { createDepartmentController } from "./controllers/department.controller.js";
import { createPublicServiceController } from "./controllers/publicService.controller.js";
import { createScheduleController } from "./controllers/schedule.controller.js";
import { createAppointmentController } from "./controllers/appointment.controller.js";
import { createQueueController } from "./controllers/queue.controller.js";
import { createReportController } from "./controllers/report.controller.js";
import { createAuditController } from "./controllers/audit.controller.js";
import { createChatController } from "./controllers/chat.controller.js";
import { createHealthController } from "./controllers/health.controller.js";
import { createRoutes } from "./routes/index.js";

/** deps.mailService replaces the SMTP mailer and its queue (tests capture the emailed codes with it). */
export function createApp(deps = {}) {
  // Services
  const realtimeService = createRealtimeService({ allowedOrigins, logger });
  const events = createEventService({ realtimeService, logger });
  // Email goes through the background queue (table email_jobs); server.js starts its worker.
  const emailQueue = deps.mailService ? null : createEmailQueue({ send: (m) => mailService.sendNow(m), logger });
  const mailService = deps.mailService ?? createMailService({ smtp: config.smtp, logger, isProduction: config.isProduction, queue: emailQueue });
  // Staff invitations; without SMTP in development the admin is also shown the link.
  const invitationService = createInvitationService({
    mail: mailService,
    appUrl: config.appUrl,
    exposeLinks: !config.isProduction,
  });
  const authService = createAuthService({
    invitations: invitationService,
    appUrl: config.appUrl,
    jwtSecret: config.jwtSecret,
    jwtExpiresIn: config.jwtExpiresIn,
    mail: mailService,
    logger,
    events,
  });
  const auditService = createAuditService({ logger, events });
  // Approve / reject decisions are emailed to the citizen.
  // Queue positions (per department and day) and their emails; shared by appointments and the desk.
  const queuePositions = createQueuePositionService({ mail: mailService, logger, appUrl: config.appUrl });
  const appointmentService = createAppointmentService({ events, audit: auditService, mail: mailService, logger, appUrl: config.appUrl, queue: queuePositions });

  // Controllers
  const controllers = {
    health: createHealthController(),
    auth: createAuthController(authService),
    profile: createProfileController(createProfileService()),
    staff: createStaffController(createStaffService({ events, invitations: invitationService })),
    settings: createSettingsController(createSettingsService()),
    department: createDepartmentController(createDepartmentService({ events })),
    publicService: createPublicServiceController(createPublicServiceService({ events })),
    schedule: createScheduleController({
      scheduleService: createScheduleService({ events }),
      availabilityService: createAvailabilityService(),
      scheduleManagementService: createScheduleManagementService({ events }),
    }),
    appointment: createAppointmentController(appointmentService),
    queue: createQueueController(createQueueService({ events, audit: auditService, positions: queuePositions })),
    report: createReportController(createReportService({ appointmentService })),
    audit: createAuditController(auditService),
    chat: createChatController(createChatService({ apiKey: config.geminiApiKey, model: config.geminiModel, logger })),
  };

  const app = express();
  if (config.trustProxy) app.set("trust proxy", /^\d+$/.test(config.trustProxy) ? Number(config.trustProxy) : config.trustProxy);
  app.disable("x-powered-by");
  app.disable("etag");
  app.set("query parser", "simple");
  // Security headers (HSTS, nosniff, frame and referrer policies, ...). The web app runs on another
  // origin (Vite on :3000), so resources such as the CSV export must stay loadable cross-origin.
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(requestId);
  app.use(requestLogger(logger));
  app.use(cors(corsOptions));
  app.use(cookieParser(config.cookieSecret));
  if (config.rateLimitEnabled) {
    app.use("/api/v1", rateLimit({ ratePerSecond: 5, burst: 50 }));
    // Each public auth route has its own, stricter per-IP budget (middleware/rateLimit.js).
    for (const path of PUBLIC_AUTH_PATHS) {
      const limit = AUTH_RATE_LIMITS[path];
      if (limit) app.use(`/api/v1${path}`, rateLimit(limit));
    }
    app.use("/api/v1/chat", rateLimit({ ratePerSecond: 0.5, burst: 10 }));
  }
  app.use(express.json({ limit: "1mb" }));
  app.use(authenticate(config.jwtSecret, (jti, claims) => authService.isRevoked(jti, claims)));
  app.use(csrfProtection({ allowedOrigins, isProduction: config.isProduction, authCookieName: AUTH_COOKIE_NAME }));
  app.use(createRoutes(controllers));
  app.use(notFound);
  app.use(errorHandler(logger));
  return { app, realtimeService, emailQueue };
}
