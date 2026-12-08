// Background email jobs. Requests call enqueue(), which only stores the message (table email_jobs)
// and wakes the worker, so a slow or unreachable mail server never makes a page wait. The worker:
//   - sends due jobs at once, a few at a time, and checks again every few seconds;
//   - retries a failure after 30 s, 2 min, 10 min, 30 min, 1 h (MAX_ATTEMPTS in total), except
//     permanent refusals (e.g. the address does not exist), which fail at once;
//   - never sends a message whose expires_at has passed (a code or link that no longer works);
//   - survives restarts (jobs stay in the database) and can run in several server instances.
import { newId } from "../utils/id.js";
import * as jobs from "../repositories/emailJob.repository.js";

const RETRY_DELAYS_SECONDS = [30, 120, 600, 1800, 3600];
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;
const BATCH = 5;
const LEASE_SECONDS = 120; // a job left "sending" this long by a stopped worker is taken again
const KEEP_FINISHED_DAYS = 30;

/** SMTP 5xx answers about the recipient or message will not change on retry. Login errors (535) can be fixed. */
function isPermanent(err) {
  const code = Number(err?.responseCode);
  return code >= 550 && code <= 554;
}

/**
 * send: delivers one message now ({to, subject, text, html}), e.g. mailService.sendNow.
 * pollMs: how often due jobs (retries, leftovers) are checked; 0 = only when woken (tests).
 */
export function createEmailQueue({ send, logger, pollMs = 5000 }) {
  let timer = null;
  let running = null; // the current pass
  let again = false; // woken during a pass: run one more
  let stopped = false;
  let lastPurge = 0;

  async function handle(job) {
    if (job.expired) {
      await jobs.finish(job.id, "expired", "expired before it could be sent");
      logger.warn({ jobId: job.id, kind: job.kind }, "email dropped: expired before it could be sent");
      return;
    }
    try {
      await send(job.message);
      await jobs.finish(job.id, "sent");
      logger.info({ jobId: job.id, kind: job.kind, attempt: job.attempts }, "email sent");
    } catch (err) {
      const error = String(err?.message || err).slice(0, 500);
      if (isPermanent(err) || job.attempts >= MAX_ATTEMPTS) {
        await jobs.finish(job.id, "failed", error);
        logger.error({ jobId: job.id, kind: job.kind, attempts: job.attempts, err: error }, "email failed, giving up");
      } else {
        const delay = RETRY_DELAYS_SECONDS[job.attempts - 1];
        await jobs.retryLater(job.id, delay, error);
        logger.warn({ jobId: job.id, kind: job.kind, attempt: job.attempts, retryInSeconds: delay, err: error }, "email failed, will retry");
      }
    }
  }

  /** Sends everything that is due now. */
  async function pass() {
    for (;;) {
      const batch = await jobs.claim(BATCH, LEASE_SECONDS);
      if (!batch.length) break;
      for (const job of batch) await handle(job);
      if (stopped) break;
    }
    if (Date.now() - lastPurge > 3600 * 1000) {
      lastPurge = Date.now();
      await jobs.purgeFinished(KEEP_FINISHED_DAYS);
    }
  }

  /** Runs a pass unless one is running (then that one runs once more). Resolves when idle. */
  function runOnce() {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await pass();
        } while (again && !stopped);
      } catch (err) {
        logger.error({ err: err.message }, "email queue pass failed");
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    /**
     * Queues a message: {to, subject, text, html}. kind names it in logs; expiresInSeconds drops it
     * instead of sending it late. Returns the job id.
     */
    async enqueue(message, { kind = "email", expiresInSeconds = null } = {}) {
      const id = newId("eml");
      await jobs.enqueue({ id, kind, message, expiresInSeconds });
      if (!stopped) setImmediate(runOnce);
      return id;
    },
    /** Starts the worker (server.js). */
    start() {
      stopped = false;
      runOnce();
      if (pollMs > 0 && !timer) {
        timer = setInterval(runOnce, pollMs);
        timer.unref();
      }
    },
    /** Stops the worker; waits for the message being sent. Unsent jobs stay queued for the next start. */
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
    runOnce,
  };
}
