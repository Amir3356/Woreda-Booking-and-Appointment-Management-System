// Outgoing email over SMTP (nodemailer). Settings come from server/.env (config.smtp):
// SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD (a Gmail App Password), SMTP_FROM_EMAIL, SMTP_FROM_NAME.
//
// Port 465 uses implicit TLS; any other port (587) must upgrade with STARTTLS, so credentials are
// never sent in clear text.
//
// When SMTP is not configured in development, messages are written to the server log instead of
// being sent, so sign-up can still be tried locally. In production an unconfigured mailer is an error.
import nodemailer from "nodemailer";
import { ServiceUnavailableError } from "../utils/errors.js";

/** Escapes text for the HTML body. */
const html = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The sample values from .env.example count as "not filled in".
const PLACEHOLDERS = new Set(["your-email@gmail.com", "your-google-app-password"]);
const filled = (v) => Boolean(v) && !PLACEHOLDERS.has(String(v).trim());

export function createMailService({ smtp, logger, isProduction = false }) {
  const configured = filled(smtp?.host) && filled(smtp?.user) && filled(smtp?.password);
  const transporter = configured
    ? nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.port === 465,
        requireTLS: smtp.port !== 465,
        auth: { user: smtp.user, pass: smtp.password },
      })
    : null;
  // SMTP_FROM_EMAIL left at the sample value: send from the SMTP account itself (Gmail requires that anyway).
  const from = { name: smtp?.fromName || "WoredaCare", address: (filled(smtp?.fromEmail) && smtp.fromEmail) || smtp?.user || "" };

  if (!configured) {
    const msg = "SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASSWORD in server/.env)";
    if (isProduction) logger.error(msg);
    else logger.warn(`${msg}: emails will be written to this log instead of being sent`);
  }

  /** Sends one message: {to, subject, text, html}. */
  async function send(message) {
    if (!transporter) {
      if (isProduction) throw new ServiceUnavailableError("email delivery is not configured");
      logger.warn({ to: message.to, subject: message.subject, text: message.text }, "email not sent (SMTP not configured)");
      return;
    }
    try {
      await transporter.sendMail({ from, ...message });
    } catch (err) {
      logger.error({ err: err.message, to: message.to }, "email delivery failed");
      throw new ServiceUnavailableError("the email could not be sent, please try again in a moment");
    }
  }

  return {
    configured,
    send,

    /** Invitation for a staff account created by the administrator: a link to choose a password. */
    sendStaffInvitation({ to, fullName, roleLabel, departmentName, link, expiresInHours }) {
      const greeting = fullName ? `Hello ${fullName},` : "Hello,";
      const position = departmentName ? `${roleLabel} — ${departmentName}` : roleLabel;
      return send({
        to,
        subject: "Your WoredaCare staff account is ready — set your password",
        text: [
          greeting,
          "",
          `The Woreda administrator created a WoredaCare staff account for you (${position}).`,
          "Open this link to choose your password and sign in:",
          "",
          link,
          "",
          `The link works once and expires in ${expiresInHours} hours.`,
          "If you were not expecting this email, you can ignore it.",
        ].join("\n"),
        html: `<div style="font-family:Arial,sans-serif;color:#16201b;max-width:520px">
  <p>${html(greeting)}</p>
  <p>The Woreda administrator created a WoredaCare staff account for you
     (<strong>${html(position)}</strong>).</p>
  <p style="margin:24px 0">
    <a href="${html(link)}" style="background:#1f7a50;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:700">Set my password</a>
  </p>
  <p style="font-size:13px;color:#4a554f">Or copy this link into your browser:<br><span style="word-break:break-all">${html(link)}</span></p>
  <p style="font-size:13px;color:#4a554f">The link works once and expires in ${html(expiresInHours)} hours.
     If you were not expecting this email, you can ignore it.</p>
</div>`,
      });
    },

    /** The department approved or rejected a booking: tells the citizen, with the details and next step. */
    sendAppointmentDecision({
      to, fullName, approved, referenceNumber, serviceName, departmentName, location, date, timeSlot,
      officerNotes, rejectionReason, trackLink,
    }) {
      const greeting = fullName ? `Hello ${fullName},` : "Hello,";
      const rows = [
        ["Reference", referenceNumber],
        ["Service", serviceName],
        ["Department", departmentName],
        ["Location", location],
        ["Date", date],
        ["Time", timeSlot],
      ].filter(([, v]) => v);
      const note = approved ? officerNotes : rejectionReason;
      const noteLabel = approved ? "Note from the department" : "Reason";
      const headline = approved ? "Your appointment is approved" : "Your appointment was not approved";
      const lead = approved
        ? "Good news: the department has approved your appointment."
        : "We are sorry: the department could not approve your appointment.";
      const next = approved
        ? "Please arrive 10 minutes early and bring your ID and the required documents. Show your reference number or appointment slip at the reception."
        : "You can book a new appointment at another time on WoredaCare. If anything is unclear, contact the department.";
      const accent = approved ? "#1f7a50" : "#b42318";
      return send({
        to,
        subject: approved
          ? `Appointment approved: ${serviceName} on ${date} (${referenceNumber})`
          : `Appointment not approved: ${serviceName} (${referenceNumber})`,
        text: [
          greeting,
          "",
          lead,
          "",
          ...rows.map(([k, v]) => `${k}: ${v}`),
          ...(note ? ["", `${noteLabel}: ${note}`] : []),
          "",
          next,
          "",
          `Track your appointment: ${trackLink}`,
        ].join("\n"),
        html: `<div style="font-family:Arial,sans-serif;color:#16201b;max-width:560px">
  <h2 style="margin:0 0 12px;color:${accent};font-size:20px">${html(headline)}</h2>
  <p>${html(greeting)}</p>
  <p>${html(lead)}</p>
  <table style="border-collapse:collapse;margin:16px 0;width:100%;font-size:14px">
    ${rows.map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;color:#4a554f;white-space:nowrap">${html(k)}</td><td style="padding:6px 0;font-weight:700">${html(v)}</td></tr>`).join("\n    ")}
  </table>
  ${note ? `<p style="background:#f4f6f5;border-left:4px solid ${accent};padding:10px 14px;margin:16px 0"><strong>${html(noteLabel)}:</strong> ${html(note)}</p>` : ""}
  <p>${html(next)}</p>
  <p style="margin:24px 0">
    <a href="${html(trackLink)}" style="background:${accent};color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:700">Track my appointment</a>
  </p>
  <p style="font-size:12px;color:#4a554f">This is an automatic message from WoredaCare. Please do not reply to it.</p>
</div>`,
      });
    },

    /** A citizen (or the administrator) cancelled an appointment: tells the department's officers. */
    sendAppointmentCancelled({
      to, fullName, citizenName, citizenEmail, referenceNumber, serviceName, departmentName, date, timeSlot,
      previousStatus, cancelledBy, dashboardLink,
    }) {
      const greeting = fullName ? `Hello ${fullName},` : "Hello,";
      const lead = cancelledBy === "citizen"
        ? `${citizenName} has cancelled their appointment.`
        : `The Woreda administrator has cancelled ${citizenName}'s appointment.`;
      const rows = [
        ["Reference", referenceNumber],
        ["Citizen", citizenName],
        ["Citizen email", citizenEmail],
        ["Service", serviceName],
        ["Department", departmentName],
        ["Date", date],
        ["Time", timeSlot],
        ["Status before", previousStatus === "APPROVED" ? "Approved" : previousStatus === "PENDING" ? "Pending review" : previousStatus],
      ].filter(([, v]) => v);
      const next = previousStatus === "APPROVED"
        ? "The time slot is free again and can be booked by another citizen. No action is needed."
        : "It no longer needs your review. No action is needed.";
      return send({
        to,
        subject: `Appointment cancelled: ${citizenName}, ${serviceName} on ${date} (${referenceNumber})`,
        text: [greeting, "", lead, "", ...rows.map(([k, v]) => `${k}: ${v}`), "", next, "", `Open your appointments: ${dashboardLink}`].join("\n"),
        html: `<div style="font-family:Arial,sans-serif;color:#16201b;max-width:560px">
  <h2 style="margin:0 0 12px;color:#b54708;font-size:20px">Appointment cancelled</h2>
  <p>${html(greeting)}</p>
  <p>${html(lead)}</p>
  <table style="border-collapse:collapse;margin:16px 0;width:100%;font-size:14px">
    ${rows.map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;color:#4a554f;white-space:nowrap">${html(k)}</td><td style="padding:6px 0;font-weight:700">${html(v)}</td></tr>`).join("\n    ")}
  </table>
  <p>${html(next)}</p>
  <p style="margin:24px 0">
    <a href="${html(dashboardLink)}" style="background:#1f7a50;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:700">Open my appointments</a>
  </p>
  <p style="font-size:12px;color:#4a554f">This is an automatic message from WoredaCare. Please do not reply to it.</p>
</div>`,
      });
    },

    /** Forgot password: a one-time link to choose a new password. */
    sendPasswordReset({ to, fullName, link, expiresInMinutes }) {
      const greeting = fullName ? `Hello ${fullName},` : "Hello,";
      return send({
        to,
        subject: "Reset your WoredaCare password",
        text: [
          greeting,
          "",
          "We received a request to reset the password of your WoredaCare account.",
          "Open this link to choose a new password:",
          "",
          link,
          "",
          `The link works once and expires in ${expiresInMinutes} minutes.`,
          "If you did not ask for this, ignore this email: your password stays the same.",
        ].join("\n"),
        html: `<div style="font-family:Arial,sans-serif;color:#16201b;max-width:520px">
  <p>${html(greeting)}</p>
  <p>We received a request to reset the password of your WoredaCare account.</p>
  <p style="margin:24px 0">
    <a href="${html(link)}" style="background:#1f7a50;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:700">Reset my password</a>
  </p>
  <p style="font-size:13px;color:#4a554f">Or copy this link into your browser:<br><span style="word-break:break-all">${html(link)}</span></p>
  <p style="font-size:13px;color:#4a554f">The link works once and expires in ${html(expiresInMinutes)} minutes.
     If you did not ask for this, ignore this email: your password stays the same.</p>
</div>`,
      });
    },

    /** The sign-up verification code. */
    sendVerificationCode({ to, fullName, code, expiresInMinutes }) {
      const greeting = fullName ? `Hello ${fullName},` : "Hello,";
      return send({
        to,
        subject: `${code} is your WoredaCare verification code`,
        text: [
          greeting,
          "",
          `Your WoredaCare verification code is: ${code}`,
          "",
          `The code expires in ${expiresInMinutes} minutes and can be used once.`,
          "If you did not create a WoredaCare account, you can ignore this email.",
        ].join("\n"),
        html: `<div style="font-family:Arial,sans-serif;color:#16201b;max-width:480px">
  <p>${html(greeting)}</p>
  <p>Your WoredaCare verification code is:</p>
  <p style="font-size:28px;font-weight:700;letter-spacing:6px;color:#173a2b;margin:16px 0">${html(code)}</p>
  <p>The code expires in ${html(expiresInMinutes)} minutes and can be used once.</p>
  <p style="color:#4a554f;font-size:13px">If you did not create a WoredaCare account, you can ignore this email.</p>
</div>`,
      });
    },
  };
}
