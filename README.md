# WoredaCare: Woreda Booking and Appointment Management System

WoredaCare lets citizens book in-person appointments for woreda public services online, lets each
department review those requests and serve citizens through a live desk queue, and gives the
woreda administration control over departments, services, schedules, staff and an audit trail.

This document describes the system's **functional** and **non-functional requirements**, the
business rules it enforces, and the known gaps between the specification and the current build.

---

## Contents

1. [System overview](#1-system-overview)
2. [Users and roles](#2-users-and-roles)
3. [Appointment workflow](#3-appointment-workflow)
4. [Functional requirements](#4-functional-requirements)
5. [Non-functional requirements](#5-non-functional-requirements)
6. [Business rules](#6-business-rules)
7. [Known gaps](#7-known-gaps)
8. [Getting started](#8-getting-started)

---

## 1. System overview

### 1.1 Purpose

Citizens currently queue in person without knowing when they will be served. WoredaCare replaces
that with scheduled appointments: a citizen picks a service, date and time online, the department
approves the request, and on the day the citizen checks in at the desk and follows their place in
the queue live.

### 1.2 Scope

| In scope | Out of scope |
|---|---|
| Online booking, approval, rescheduling and cancellation | Online payment of service fees |
| Desk check-in, live queue, queue numbers, calling and completing service | Document upload and verification workflows |
| Email notifications (codes, decisions, queue changes, cancellations, password resets) | SMS notifications |
| Departments, services, working hours and calendar exceptions | Multi-woreda or multi-tenant deployment |
| Staff accounts, citizen directory, reports and audit trail | |

### 1.3 Architecture

```
Browser (React 19 + Vite)  ──HTTPS/REST──►  Express 5 API  ──►  PostgreSQL
        ▲                                        │   │
        └──────── WebSocket live notices ◄───────┘   └──► email queue (email_jobs) ──SMTP──► Gmail
```

| Layer | Technology | Location |
|---|---|---|
| Web client | React 19, React Router 7, Zustand, TanStack Table, Recharts, Sonner | [`client/`](client/) |
| API | Node.js ≥ 22, Express 5, Zod validation, CASL authorization, pino logging | [`server/`](server/) |
| Live updates | WebSocket (`ws`) at `/api/v1/ws` | [`server/services/realtime.service.js`](server/services/realtime.service.js) |
| Email | Nodemailer over SMTP (Gmail App Password), sent by a background queue stored in PostgreSQL | [`server/services/mail.service.js`](server/services/mail.service.js), [`server/services/emailQueue.service.js`](server/services/emailQueue.service.js) |
| Database | PostgreSQL, schema managed by `node-pg-migrate` | [`server/migrations/`](server/migrations/) |

The API is layered as **routes → middleware → controllers → services → repositories → PostgreSQL**.
All endpoints are under `/api/v1`; `GET /healthz` reports service health.

---

## 2. Users and roles

| Role | Who | Main pages (sidebar) |
|---|---|---|
| **Visitor** (not signed in) | Anyone | Home/sign-in, Register, About, Services, Departments, Contact, Track |
| **Citizen** | A resident who registered with an email address | Appointment, My Queue |
| **Department Officer** (Department Head) | Staff assigned to one department and one or more of its services | Appointment, Queue |
| **Administrator** | Woreda central administration | Account Provision, Citizen Management, Department Management, Service Management, Schedule Management, Audit Logs |

Access is enforced on the server for every request (role-based, plus department and service
scoping for officers and ownership for citizens); hiding a menu item is never the only protection.

---

## 3. Appointment workflow

```
             Citizen books                 Officer reviews
 (none) ───────────────────► PENDING ───────────────────────► APPROVED ──┐
                               │  │                              │       │ Officer checks citizen in
                               │  └──► REJECTED (with reason)    │       ▼
              Citizen/staff    │                                 │   CHECKED_IN ──► IN_PROGRESS ──► COMPLETED
              cancels          ▼                Citizen (within  │   (queue token)   (called to       (service done)
                           CANCELLED ◄──────── cutoff) / staff ──┘                   a counter)
                                                cancels                                   │
                                                                                          └──► NO_SHOW
```

1. A citizen books a service at an open date and time; the request is **Pending**.
2. A department officer **approves** or **rejects** it (a rejection needs a reason) and the citizen
   is emailed the decision. Approval gives the appointment a **queue number** (#1, #2, …) in its
   department's queue for that day. Officers can also **reschedule** it.
3. On the day, the officer **checks the citizen in** at the desk and a queue token is issued
   (for example `CRV-03`).
4. The officer **calls the next citizen** to a counter, then marks the service **Completed**
   (**Complete Service**) or **No-show**.
5. When an appointment leaves the queue (cancelled, completed, no-show or moved to another day)
   the remaining citizens move up, and each citizen whose number changed is emailed the new one.
6. Every step is recorded in the **audit log** and pushed live to the pages that show it.

---

## 4. Functional requirements

Requirement IDs are stable so they can be referenced from tests and change requests.

### 4.1 Authentication and accounts

| ID | Requirement |
|---|---|
| FR-AUTH-01 | A visitor can register as a citizen with full name, email address and password (8+ characters with a number or symbol; stored as a bcrypt hash). The account stays unverified until the 6-digit code sent to that email (SMTP) is entered; then the citizen is signed in. |
| FR-AUTH-02 | An email address can belong to only one account (case-insensitive). |
| FR-AUTH-03 | Every role signs in with email and password. A citizen whose email is not verified yet gets a new code instead of a session; verified accounts are not asked for a code. |
| FR-AUTH-04 | After 5 failed sign-in attempts for the same email, that email is locked for 15 minutes. |
| FR-AUTH-05 | Signing out revokes the session on the server, so the old token can no longer be used. |
| FR-AUTH-06 | Each role is taken to its own portal after sign-in (`/citizen`, `/officer`, `/admin`). |
| FR-AUTH-07 | **Forgot password** (citizens, department officers and administrators): a one-time link, valid 60 minutes, is emailed to the account. The page gives the same answer whether or not the email has an account. Setting the new password signs the user in, ends every other session and clears the login lockout. |
| FR-AUTH-08 | Verification codes expire after 10 minutes, work once, are stored only as an HMAC, allow 5 wrong tries, and can be re-sent once a minute and at most 5 times an hour. |
| FR-AUTH-09 | New staff receive an emailed invitation link (single use, valid 72 hours) to choose their own password. |
| FR-AUTH-10 | Deactivating or deleting an account, or resetting its password, ends its existing sessions at once. |

### 4.2 Public pages

| ID | Requirement |
|---|---|
| FR-PUB-01 | Visitors can browse active departments and public services (fee, processing time, required documents). |
| FR-PUB-02 | Anyone can track an appointment by its reference number (case-insensitive) and see its stage (Submitted, Approved, Checked In, In Progress, Delivered), its queue number and, if rejected, the reason. Visitors see only a shortened name (for example "Chaltu G.") and no contact details. Searching by email finds only the signed-in citizen's own latest appointment, and only the owner can act on it. The page updates live. |
| FR-PUB-03 | Booking requires signing in; open dates and times can be viewed before signing in. |
| FR-PUB-04 | The **working hours** shown in the footer, on the Home, Contact and Departments pages and in the navigation bar come from Schedule Management (working days, opening and closing time, lunch break). When the administrator changes them, open pages update without reloading. |

### 4.3 Citizen: booking (Appointment page)

| ID | Requirement |
|---|---|
| FR-BOOK-01 | The citizen sees the bookable services (with daily capacity and today's availability) and opens a booking form with **Book Slot**. |
| FR-BOOK-02 | The form offers only dates and times allowed by the schedule; each time shows whether it is free and the citizen's expected order in the queue. |
| FR-BOOK-03 | A booking is always made under the full name and email address of the citizen's account. |
| FR-BOOK-04 | The server refuses a booking in the past, outside working days or hours, in the lunch break, off the time grid, on a calendar-exception date, on a full time slot, or beyond the service's or department's daily capacity. |
| FR-BOOK-05 | Each booking gets a reference number `WRD-YYYYMMDD-NNNN` and starts as **Pending**. |
| FR-BOOK-06 | If **today** is closed by a calendar exception for the service, **Book Slot** shows a notice only and does not open the form. |
| FR-BOOK-07 | When **Confirm Booking** is clicked, the date is re-checked against the latest calendar exceptions from the server; a closed date is refused with a notice that names the exception and stays visible for 6 seconds. The same notice appears when the citizen picks a closed date or when the administrator closes the selected date while the form is open. |
| FR-BOOK-08 | **My Appointments** lists the citizen's appointments, newest booking first; after a booking the list returns to page 1 so the new booking is the first row. It has a search box and service and status filters. |
| FR-BOOK-09 | A citizen can cancel a **Pending** appointment, and an **Approved** one up to the cancellation cutoff before its time (see BR-06). A refusal shows the server's reason. A cancelled appointment shows **Cancelled** in red in the Action column. |
| FR-BOOK-10 | A printable appointment slip (reference, room, required documents, instructions) is available to the appointment's owner, the responsible officer and the administrator only. |

### 4.4 Citizen: My Queue

| ID | Requirement |
|---|---|
| FR-QUEUE-01 | My Queue lists the citizen's appointments **from today onward** (pending, approved, checked in, at the counter and finished), sorted by date and time. |
| FR-QUEUE-02 | Each row shows the citizen, service and department, appointment date and time, queue number, people ahead, people behind, request time, status and action. |
| FR-QUEUE-03 | The **queue number** and **people ahead / behind** come from the department's queue for that date (see 4.6): only **approved** appointments still in the queue are counted; pending requests get a number once approved. Served, rejected and cancelled rows show "—". |
| FR-QUEUE-04 | Each appointment that is still ahead (pending, approved or checked in) shows a **live countdown** to its start time, ticking every second; a pending one is drawn dashed and labelled "awaiting approval". The same countdown appears on the Appointment page. |
| FR-QUEUE-05 | When the citizen is called to a counter, a banner shows **"It's your turn! Please proceed to Counter Desk #N"**; when the service is completed, a notice confirms it. |
| FR-QUEUE-06 | My Queue has a search box (service, department, reference, time, status) and **All Services / All Statuses** filters, with a "Clear filters" option when nothing matches. |
| FR-QUEUE-07 | Approvals, check-ins, calls, completions and queue-number changes appear on My Queue without reloading the page. |

### 4.5 Department officer

| ID | Requirement |
|---|---|
| FR-OFF-01 | An officer sees and acts on appointments of their own department and assigned services only. |
| FR-OFF-02 | An officer can approve or reject (with a reason) a **Pending** appointment. The Appointments table starts with a **Queue #** column; finished rows show "Served" or "No-show", and cancelled rows show **Cancelled** in red. |
| FR-OFF-03 | An officer can reschedule an appointment to another valid date and time (all booking rules apply) and cancel pending or approved appointments. |
| FR-OFF-04 | An officer can check in an **Approved** appointment at the desk, which issues the next queue token for the department and day. |
| FR-OFF-05 | An officer can call the next waiting citizen to a numbered counter and mark the service **Completed** or **No-show**; completing twice records it once. Appointments in the queue have a **Complete Service** button on the Appointments page; the message after it says how many citizens moved up and were emailed. |
| FR-OFF-06 | An officer can view outcome reports and export the appointment registry (CSV) for their own department. |

### 4.6 Queue numbers

| ID | Requirement |
|---|---|
| FR-QPOS-01 | Every appointment in the queue (Approved, Checked In, At the counter) has a queue number #1…#n in its **department's queue for its date**, with no gaps and no duplicates. |
| FR-QPOS-02 | The order is: appointment time, then approval time, then booking time. Approving an appointment for an earlier time places it ahead and moves later citizens down. |
| FR-QPOS-03 | When an appointment leaves the queue (cancelled, completed, no-show, or rescheduled to another day) the day is renumbered so everyone behind it moves up. |
| FR-QPOS-04 | Each citizen whose number actually changed is emailed **"Your Appointment Queue Position Has Been Updated"** with the old and new number. Citizens whose number did not change, and rejected or cancelled appointments, get no such email. |
| FR-QPOS-05 | The approval email includes the citizen's queue number. |

### 4.7 Email notifications

| ID | Requirement |
|---|---|
| FR-MAIL-01 | Emails are sent over SMTP (Gmail with an App Password); credentials are read from `server/.env` only. |
| FR-MAIL-02 | **Citizen** emails: sign-up verification code, appointment **approved** (with queue number), appointment **rejected** (with the reason), queue number changed, and password reset link. |
| FR-MAIL-03 | **Department officer** emails: a citizen **cancelled** an appointment, a citizen's **service was completed** (with how many remain in the queue), staff invitation and password reset link. Officers handling the appointment's service are emailed; if none, every officer of the department. |
| FR-MAIL-04 | Emails are sent by a **background queue**, so no page waits for the mail server: the action finishes at once and the email follows within seconds. |
| FR-MAIL-05 | Each email contains a link to the relevant page (My Queue, Appointments, reset or invitation page). |

### 4.8 Administrator

| ID | Requirement |
|---|---|
| FR-ADM-01 | **Account Provision:** create, edit, activate/deactivate and delete staff accounts. An officer must be assigned to a department and at least one service of that department. |
| FR-ADM-02 | **Citizen Management:** browse and search registered citizens with location filters (cursor-based pages). |
| FR-ADM-03 | **Department Management:** create, edit, activate/deactivate and delete departments (unique code, room, contact email). |
| FR-ADM-04 | **Service Management:** create, edit, activate/deactivate and delete services (code, department, duration, daily quota, fee, processing time, required documents). |
| FR-ADM-05 | **System settings:** woreda name, region, hotline, reception email, maximum parallel bookings per time slot and cancellation cutoff (hours), plus stored options listed in [Known gaps](#7-known-gaps). |
| FR-ADM-06 | **Reports:** appointment outcome summary for Today, This Week or This Month (optionally per department), a geographical breakdown, and a CSV export of the appointment registry. |

### 4.9 Schedule Management (administrator only)

| ID | Requirement |
|---|---|
| FR-SCH-01 | **Operating Hours:** set working days (Monday to Sunday), opening and closing times, an optional lunch break, the appointment slot length (5 to 240 minutes) and the effective date range. |
| FR-SCH-02 | Set a default daily appointment capacity and a separate **daily capacity per service**; bookings stop automatically when a capacity is reached. |
| FR-SCH-03 | **Calendar Exceptions:** add public holidays, non-working days, blocked dates and exceptional working days, for a single date or a date range of up to 366 days, with a title and description. |
| FR-SCH-04 | An exception applies to **all departments**, **one department** or **selected departments**. |
| FR-SCH-05 | An exceptional working day must specify its own opening and closing times and daily capacity. |
| FR-SCH-06 | Every schedule change and every deletion asks for confirmation; before a working schedule is changed or an exceptional working day is removed, the confirmation shows the existing bookings it affects. |
| FR-SCH-07 | Existing approved appointments are never silently deleted when a schedule changes. |

### 4.10 Audit Logs (administrator)

| ID | Requirement |
|---|---|
| FR-AUD-01 | The system records every appointment event: **Appointment Requested** (citizen books; status Pending), **Approved**, **Rejected** (with reason), **Rescheduled**, **Cancelled** (by citizen or staff), **Completed Service** and **No-show**. |
| FR-AUD-02 | Each entry stores the exact date and time, who performed it (name and role), the citizen, service and department, the reason, and a **Before / After** snapshot of status, date and time. |
| FR-AUD-03 | The Audit Logs page shows, in order: Citizen, Performed By, Service, Action, Before, After, Date & Time. The changed values are highlighted in the After column. |
| FR-AUD-04 | The log is filtered by action, department and search text (citizen, officer, reference, service, department). |
| FR-AUD-05 | The log is paged on the server with a keyset cursor, **5 entries per page**, newest first; a page keeps the same entries while new ones arrive, and Previous always returns to the newest entries. |
| FR-AUD-06 | New entries appear without reloading the page. |

---

## 5. Non-functional requirements

### 5.1 Security

| ID | Requirement |
|---|---|
| NFR-SEC-01 | Passwords are stored as bcrypt hashes and must be at least 8 characters with a digit or symbol. Hashing runs on worker threads, so password checks never block other requests. |
| NFR-SEC-02 | Sessions use a signed JWT (HS256, expiry from `JWT_EXPIRES_IN`, default 7 days, renewed while the user is active) in an **HttpOnly** cookie (`Secure` in production, `SameSite=Lax`); the token is never returned to page scripts or stored in localStorage. A Bearer token is also accepted for API clients. |
| NFR-SEC-03 | State-changing requests made with the session cookie require a matching CSRF token (double-submit cookie) and an allowed `Origin`. |
| NFR-SEC-04 | Every endpoint enforces role, department, service and ownership rules on the server (CASL); a citizen can never read or change another citizen's data. |
| NFR-SEC-05 | All request bodies and query strings are validated with Zod; invalid input gets `422` with field-level messages and never reaches the database. All SQL uses parameters. |
| NFR-SEC-06 | Requests are rate-limited per IP: the whole API 5 per second (burst 50); each auth route has its own budget — login 10/min, code checks 10/min, sign-up 10 per 15 min, code re-sends 5 per 15 min, forgot password 5 per 15 min, reset password 20/min. Refusals are `429` with `Retry-After` and a message saying how long to wait; responses carry `RateLimit-Limit/Remaining/Reset`. Per account: 5 failed logins lock the email for 15 min; a code allows 5 guesses; codes are sent at most once a minute and 5 times an hour. Behind a proxy set `TRUST_PROXY`. |
| NFR-SEC-07 | Security headers are set with Helmet; request bodies are limited to 1 MB; CORS allows only the configured web origins. |
| NFR-SEC-08 | Public responses (tracking, availability) expose no personal contact details. |
| NFR-SEC-09 | Sessions end on sign-out (which revokes the token), when the token expires (`JWT_EXPIRES_IN`), after a password reset, or when the account is deactivated or deleted; each visit renews it, so an active user stays signed in. |
| NFR-SEC-10 | No secret is written in the source code: the JWT secret, SMTP credentials, database password and first-administrator account come from `server/.env`, which git ignores. In production the server refuses to start if `JWT_SECRET` is missing, shorter than 32 characters or the sample value; `npm run seed` refuses to run without `SEED_ADMIN_*` values or with a weak password. |
| NFR-SEC-11 | Password reset and invitation links are random, single use and stored only as hashes; they expire after 60 minutes and 72 hours. |

### 5.2 Data integrity and concurrency

| ID | Requirement |
|---|---|
| NFR-INT-01 | A time slot can never be booked twice and capacities can never be exceeded, even under simultaneous requests (bookings for a service and day are serialized with a database advisory lock inside a transaction). |
| NFR-INT-02 | Status changes are atomic and conditional (for example, a cancel and a check-in at the same moment cannot both succeed). |
| NFR-INT-03 | Audit entries are only ever added, never edited or deleted. |
| NFR-INT-05 | Queue numbers are changed in the same transaction as the status change, under a per-department-and-day lock, and a unique database index forbids two appointments sharing a number. Simultaneous approvals, cancellations and completions always leave the numbers 1…n without gaps. |
| NFR-INT-06 | Each email is queued once per event; a queued email is claimed by one worker only (`FOR UPDATE SKIP LOCKED`), so it is never sent twice. |
| NFR-INT-04 | Schema changes are versioned migrations; every migration has a reversible `down` step. |

### 5.3 Performance and scalability

| ID | Requirement |
|---|---|
| NFR-PERF-01 | Long lists (audit log, citizens, staff, departments, services) are paged on the server; the audit log uses keyset pagination so pages stay fast as the log grows. |
| NFR-PERF-02 | Lookups used by lists and the queue are backed by database indexes (for example audit log by time, action and department). |
| NFR-PERF-03 | Live countdowns update only their own element each second, without re-rendering the surrounding table. |
| NFR-PERF-04 | Sending email never slows a request: messages are written to the email queue and delivered in the background. |
| NFR-PERF-05 | Tested load: 60 citizens signing up or signing in at the same moment, 36 bookings and 36 approvals at once, and 50 page loads during writes, with no errors; a single sign-in takes about 0.1 s. |

### 5.4 Real-time behaviour and reliability

| ID | Requirement |
|---|---|
| NFR-RT-01 | Changes (bookings, decisions, check-ins, calls, completions, catalog and schedule edits, audit entries) are pushed to open pages over a WebSocket and appear within about a second. |
| NFR-RT-02 | The WebSocket reconnects automatically with backoff; after reconnecting, pages reload the data they may have missed. No page polls the server on a timer. |
| NFR-RT-03 | Rules that matter (booking, cancellation, calendar exceptions) are always enforced on the server, so a page that missed a live update can never complete a forbidden action. |
| NFR-RT-04 | Countdowns use the server's clock, so a citizen device with a wrong clock still shows the correct time left. |
| NFR-REL-01 | Recording an audit entry, sending a live notice or sending an email never makes the user's action fail; such errors are logged instead. |
| NFR-REL-03 | The email queue survives restarts (it is stored in PostgreSQL). A failed email is retried after 30 s, 2 min, 10 min, 30 min and 1 h (6 attempts); an address the mail server rejects permanently is not retried. Codes and links that expire before they could be sent are dropped. |
| NFR-REL-04 | Email content is erased from the queue once sent, and finished entries are deleted after 30 days. |
| NFR-REL-02 | The server refuses to start without a migrated database and shuts down gracefully on `SIGINT`/`SIGTERM`. |

### 5.5 Usability and accessibility

| ID | Requirement |
|---|---|
| NFR-UX-01 | Every page works at phone width (no sideways page scrolling; the dashboard menu opens as a drawer) and on laptop screens from 1024 px. The officer Appointments table shows every column, including Action, without sideways scrolling at 1024, 1280, 1366 and 1440 px. |
| NFR-UX-02 | Error and success messages are plain-language toasts; calendar-exception notices stay visible for 6 seconds. |
| NFR-UX-03 | Status is shown with consistent colours and labels across pages (Pending, Approved, Waiting, Now Serving, Served, Cancelled, No-show). |
| NFR-UX-04 | Timers are exposed to screen readers as readable text (for example "1 hour 23 minutes until your appointment") and animations respect the reduced-motion preference. |

### 5.6 Localization

| ID | Requirement |
|---|---|
| NFR-L10N-01 | All dates and times are woreda time (`Africa/Addis_Ababa`, UTC+3), whatever the device's time zone. |
| NFR-L10N-02 | People and departments are contacted by email; no form asks for a phone number. Only the public hotline is shown as a phone number. |

### 5.7 Maintainability and operability

| ID | Requirement |
|---|---|
| NFR-MNT-01 | The API keeps a strict layering (routes, middleware, controllers, services, repositories) and a single response envelope `{ success, message, data, meta }`. |
| NFR-MNT-02 | Logs are structured JSON (pino) with a request ID on every request. |
| NFR-MNT-03 | Configuration comes from environment variables with development defaults (see `server/.env.example` and `client/.env.example`). |
| NFR-MNT-04 | Automated tests (`npm test` in `server/`, 96 tests) cover validation, authorization, scheduling rules, queue numbers, email notifications, the email queue, password reset, session revocation and, against a disposable PostgreSQL database, the main end-to-end regressions. |

---

## 6. Business rules

| ID | Rule |
|---|---|
| BR-01 | Only the administrator can create, update or delete schedules, calendar exceptions, departments, services and staff accounts. |
| BR-02 | Bookings must follow the operating hours, slot grid, lunch break, availability and daily capacities; the backend validates every rule before accepting a booking or reschedule. |
| BR-03 | Calendar exceptions override normal availability: a **blocked** date is always closed; a **public holiday** or **non-working day** closes the date; an **exceptional working day** re-opens it with its own hours and capacity. |
| BR-04 | A booking for a service that has no department, or whose service or department is inactive, is refused. |
| BR-05 | A rejection must include a reason. |
| BR-06 | A citizen may cancel a **Pending** appointment at any time, and an **Approved** one up to the cancellation cutoff (Settings, default 4 hours) before its start; once checked in it can no longer be cancelled by the citizen. Officers and the administrator can cancel pending or approved appointments at any time. A cancelled appointment frees its time slot. |
| BR-07 | Only **Approved** appointments can be checked in; only checked-in or approved appointments can be completed or marked no-show. |
| BR-08 | Queue tokens are numbered per department and day (`{DEPT_CODE}-NN`). |
| BR-10 | Queue numbers are kept per department and day and given only to approved appointments; rejected, cancelled and finished appointments have none. |
| BR-09 | Existing approved appointments are never silently deleted when schedules change. |

---

## 7. Known gaps

Items from the specification that the current build does not yet meet, so they are not mistaken
for working features:

| Area | Gap |
|---|---|
| Schedules | Only **one working schedule** for the whole woreda can exist; the specification asks for separate operating hours per department. |
| Schedules | The specification gives Department Heads **read-only** access to their department's schedule; currently Schedule Management is visible to the administrator only. |
| Schedules | The specification lists separate "Appointment Availability" and "Daily Appointment Capacity" pages; capacity is currently set inside Operating Hours. |
| Schedules | The specification asks for a **monthly and weekly calendar view** of open and closed days; the API provides the data (`GET /schedules/calendar`) but no page shows it yet. |
| Settings | **Auto-approve bookings** and **advance booking days** are stored but not yet enforced. |
| Security | The CSV export quotes fields correctly but does not neutralize spreadsheet formulas (a value starting with `=`, `+`, `-` or `@`). |
| Navigation | Some pages exist without a sidebar entry: admin Appointments, Reports and Settings; officer Verify and Reports; citizen Profile and Notifications. |
| Navigation | The API lets officers read the citizen directory for their department, but the officer link to it leads to an administrator-only page. |

---

## 8. Getting started

### Prerequisites

- Node.js 22 or newer
- PostgreSQL 13 or newer (developed and tested on 16)

### API (`server/`)

```bash
cd server
cp .env.example .env        # set DB_*, a long random JWT_SECRET, SMTP_* (Gmail App Password) and SEED_ADMIN_*
npm install
npm run migrate             # create the database (if missing) and apply migrations
npm run seed                # create the first administrator
npm run dev                 # http://localhost:8080/api/v1
npm test                    # unit tests, plus integration tests when PostgreSQL is reachable
```

### Web client (`client/`)

```bash
cd client
cp .env.example .env        # VITE_API_BASE_URL=http://localhost:8080/api/v1
npm install
npm run dev                 # http://localhost:3000
npm run build               # production build in client/dist
```

Sign in at `http://localhost:3000` with the administrator from `SEED_ADMIN_*`, provision
department officers, set up departments, services and the working schedule, and citizens can
then register and book.
