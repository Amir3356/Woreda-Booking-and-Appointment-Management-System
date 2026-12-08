// Global application state (zustand, persisted to localStorage).

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { calculateAvailableSlots, currentClockTime } from "@/services";
import { serviceApi, departmentApi, scheduleApi, appointmentApi, queueApi, authApi } from "@/api";

/** Account fields that must never be kept in the browser. */
const withoutSecrets = ({ password: _p, passwordHash: _ph, token: _t, phone: _phone, ...rest } = {}) => rest;
const emailKey = (v) => String(v || "").trim().toLowerCase();

/** The server's reason for a refused change ("conflict: …" -> "…"), as a sentence. */
function conflictReason(err, fallback) {
  const text = String(err?.message || "").replace(/^conflict:\s*/i, "").trim();
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}` : fallback;
}

const DEFAULT_TIME_SLOTS = [
  "08:30 AM",
  "09:00 AM",
  "09:30 AM",
  "10:00 AM",
  "10:30 AM",
  "11:00 AM",
  "11:30 AM",
  "12:00 PM",
  "13:30 PM",
  "14:00 PM",
  "14:30 PM",
  "15:00 PM",
  "15:30 PM",
  "16:00 PM",
  "16:30 PM",
];

const DEFAULT_SCHEDULE_CONFIGS = {
  workingDays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
  officeHours: { start: "08:30", end: "17:30" },
  lunchBreak: { start: "12:30", end: "13:30" },
  slotIntervalMinutes: 30,
  maxParallelSlots: 1,
  advanceBookingDays: 14,
  cancellationCutoffHours: 4,
  publicHolidays: [
    { date: "2026-01-07", name: "Genna (Ethiopian Christmas)" },
    { date: "2026-01-19", name: "Timket (Epiphany)" },
    { date: "2026-03-02", name: "Victory of Adwa Day" },
    { date: "2026-05-01", name: "International Labour Day" },
    { date: "2026-05-05", name: "Patriots' Victory Day" },
  ],
};

// Sequence number of the latest loadAppointments call (see there).
let appointmentLoadSeq = 0;

export const useStore = create(
  persist(
    (set, get) => ({
      // The signed-in user's profile, as the server returned it (POST /auth/login, /auth/verify-email,
      // /auth/google, GET /auth/me). The access token is an HTTP-only cookie the browser sends itself;
      // it is never stored here. App.jsx re-checks a restored profile with GET /auth/me.
      currentUser: null,
      setCurrentUser: (user) => {
        if (!user) {
          // Revokes the token on the server and clears the cookie.
          authApi.logout().catch(() => {});
        }
        set({
          currentUser: user ? withoutSecrets(user) : null,
          appointments: [],
          queue: user ? get().queue : [],
          appointmentError: null,
        });
        get().addAuditLog({
          userName: user?.fullName || "Anonymous",
          userRole: user?.role || "GUEST",
          action: user ? "USER_LOGIN" : "USER_LOGOUT",
          entity: "Auth",
          details: user
            ? `User signed in (${user.role})`
            : "User signed out",
        });
      },

      // Departments State: departments live in department-service (/api/v1/departments).
      departments: [],
      loadDepartments: async () => {
        const { data } = await departmentApi.list();
        const departments = Array.isArray(data) ? data : [];
        set({ departments });
        return departments;
      },
      addDepartment: async (dept) => {
        const { data } = await departmentApi.create(dept);
        await get().loadDepartments();
        get().addAuditLog({
          userName: get().currentUser?.fullName || "Admin",
          userRole: "ADMIN",
          action: "CREATE_DEPARTMENT",
          entity: data?.name || dept.name,
          details: `Created new department: ${data?.name || dept.name} (${data?.code || dept.code})`,
        });
        return data;
      },
      updateDepartment: async (id, updates) => {
        const { data } = await departmentApi.update(id, updates);
        await get().loadDepartments();
        get().addAuditLog({
          userName: get().currentUser?.fullName || "Admin",
          userRole: "ADMIN",
          action: "UPDATE_DEPARTMENT",
          entity: `Dept-${id}`,
          details: `Updated department configurations`,
        });
        return data;
      },
      toggleDepartmentStatus: async (id) => {
        await departmentApi.toggleStatus(id);
        await get().loadDepartments();
      },
      deleteDepartment: async (id) => {
        await departmentApi.remove(id);
        await Promise.all([get().loadDepartments(), get().loadServices().catch(() => {})]);
        get().addAuditLog({
          userName: get().currentUser?.fullName || "Admin",
          userRole: "ADMIN",
          action: "DELETE_DEPARTMENT",
          entity: `Dept-${id}`,
          details: `Deleted department record`,
        });
      },

      // Services State: the public service catalog lives in department-service (GET/POST/PUT/
      // PATCH/DELETE /api/v1/services). The store only keeps the last list fetched from it.
      // Writes need an ADMIN token issued by auth-service; errors are thrown to the caller.
      services: [],
      servicesLoaded: false,
      loadServices: async () => {
        const { data } = await serviceApi.list();
        const services = Array.isArray(data) ? data : [];
        set({ services, servicesLoaded: true });
        return services;
      },
      addService: async (service) => {
        const { data } = await serviceApi.create(service);
        await get().loadServices();
        return data;
      },
      updateService: async (id, updates) => {
        const { data } = await serviceApi.update(id, updates);
        await get().loadServices();
        return data;
      },
      toggleServiceStatus: async (id) => {
        await serviceApi.toggleStatus(id);
        await get().loadServices();
      },
      deleteService: async (id) => {
        await serviceApi.remove(id);
        await get().loadServices();
      },

      // Users Management (Synchronized with provisioned accounts)
      users: [],

      // Registered Citizens Management (Populated during citizen sign-up)
      registeredCitizens: [],
      addRegisteredCitizen: (citizen) => {
        const newCitizen = {
          id: citizen.id || `cit-${Date.now()}`,
          fullName: citizen.fullName?.trim() || "Citizen",
          email: emailKey(citizen.email),
          locations: citizen.locations || citizen.location || "Addis Ababa",
          woreda: citizen.woreda || "Woreda 03",
          kebele: citizen.kebele || "Kebele 03",
          nationalId: citizen.nationalId || `ET-CIT-${Math.floor(1000 + Math.random() * 9000)}`,
          status: "VERIFIED",
          createdAt: new Date().toISOString(),
        };

        if (typeof window !== "undefined" && window.localStorage) {
          try {
            const raw = window.localStorage.getItem("woreda_registered_citizens");
            const existing = raw ? JSON.parse(raw) : [];
            const filtered = existing.filter((c) => c.email !== newCitizen.email && c.id !== newCitizen.id);
            window.localStorage.setItem("woreda_registered_citizens", JSON.stringify([newCitizen, ...filtered]));
          } catch {
            // ignore
          }
        }

        set((state) => {
          const current = state.registeredCitizens || [];
          const filtered = current.filter((c) => c.email !== newCitizen.email && c.id !== newCitizen.id);
          return { registeredCitizens: [newCitizen, ...filtered] };
        });

        get().addAuditLog({
          userName: newCitizen.fullName,
          userRole: "CITIZEN",
          action: "CITIZEN_REGISTRATION",
          entity: newCitizen.email,
          details: `New citizen registered: ${newCitizen.fullName} (${newCitizen.email})`,
        });
      },

      // Provisioned Accounts Management (Admin Account Provisioning)
      provisionedAccounts: [],
      addProvisionedAccount: (acc) => {
        const cleanEmail = (acc.email || "").trim().toLowerCase();
        const role = (acc.role === "Central Administrator" || acc.role === "Admin") ? "ADMIN" : "OFFICER";
        const newAccount = {
          id: acc.id || `staff-${Date.now()}`,
          fullName: (acc.fullName || "").trim(),
          email: (acc.email || "").trim(),
          role: acc.role || "Department Officer",
          departmentId: acc.departmentId || null,
          serviceIds: acc.serviceIds || [],
          isProvisioned: true,
          isActive: true,
          createdAt: new Date().toISOString(),
        };

        const matchesAcc = (a) => Boolean(cleanEmail) && emailKey(a.email) === cleanEmail;

        if (typeof window !== "undefined" && window.localStorage) {
          try {
            const rawBackup = window.localStorage.getItem("woreda_provisioned_accounts");
            const list = rawBackup ? JSON.parse(rawBackup) : [];
            const filtered = list.filter((a) => !matchesAcc(a));
            window.localStorage.setItem("woreda_provisioned_accounts", JSON.stringify([newAccount, ...filtered]));
          } catch {
            // ignore
          }
        }

        set((state) => {
          const currentList = state.provisionedAccounts || [];
          const filteredAccs = currentList.filter((a) => !matchesAcc(a));
          const updatedAccounts = [
            {
              ...newAccount,
              serviceIds: Array.isArray(newAccount.serviceIds) ? newAccount.serviceIds : [],
              isProvisioned: true,
            },
            ...filteredAccs,
          ];

          const currentDepts = state.departments || [];
          const matchedDept =
            currentDepts.find((d) => d.id === newAccount.departmentId || d.name === newAccount.role) || currentDepts[0];
          const userIndex = (state.users || []).findIndex((u) => matchesAcc(u));
          let updatedUsers = [...(state.users || [])];

          if (userIndex >= 0) {
            updatedUsers[userIndex] = {
              ...updatedUsers[userIndex],
              fullName: newAccount.fullName,
              email: newAccount.email,
              role,
              departmentId: role === "OFFICER" ? (newAccount.departmentId || matchedDept?.id || null) : null,
              serviceIds: Array.isArray(newAccount.serviceIds) ? newAccount.serviceIds : [],
              departmentName:
                role === "OFFICER"
                  ? (matchedDept?.name || newAccount.role || "Unassigned Department")
                  : "Woreda Central Administration",
              isActive: true,
              isProvisioned: true,
            };
          } else {
            updatedUsers.push({
              id: newAccount.id || `usr-prov-${Date.now()}`,
              fullName: newAccount.fullName,
              email: newAccount.email,
              nationalId: `ET-${role.slice(0, 3)}-${Math.floor(1000 + Math.random() * 9000)}`,
              role,
              departmentId: role === "OFFICER" ? (newAccount.departmentId || matchedDept?.id || null) : null,
              serviceIds: Array.isArray(newAccount.serviceIds) ? newAccount.serviceIds : [],
              departmentName:
                role === "OFFICER"
                  ? (matchedDept?.name || newAccount.role || "Unassigned Department")
                  : "Woreda Central Administration",
              address: "Kebele 03, Woreda Center",
              isActive: true,
              isProvisioned: true,
              createdAt: new Date().toISOString(),
            });
          }

          return {
            provisionedAccounts: updatedAccounts,
            users: updatedUsers,
          };
        });

        get().addAuditLog({
          userName: get().currentUser?.fullName || "Admin",
          userRole: "ADMIN",
          action: "PROVISION_ACCOUNT",
          entity: newAccount.email,
          details: `Provisioned account for ${newAccount.fullName} as ${newAccount.role}`,
        });
      },
      updateProvisionedAccount: (originalKey, updatedAcc) => {
        const cleanKey = (originalKey || "").trim().toLowerCase();
        const role = (updatedAcc.role === "Central Administrator" || updatedAcc.role === "Admin") ? "ADMIN" : "OFFICER";

        const matchesKey = (a) => Boolean(cleanKey) && emailKey(a.email) === cleanKey;

        if (typeof window !== "undefined" && window.localStorage) {
          try {
            const rawBackup = window.localStorage.getItem("woreda_provisioned_accounts");
            const list = rawBackup ? JSON.parse(rawBackup) : [];
            const filtered = list.filter((a) => !matchesKey(a));
            const savedAcc = {
              ...withoutSecrets(updatedAcc),
              isProvisioned: true,
            };
            window.localStorage.setItem("woreda_provisioned_accounts", JSON.stringify([savedAcc, ...filtered]));
          } catch {
            // ignore
          }
        }

        set((state) => {
          const currentList = state.provisionedAccounts || [];
          const updatedAccounts = currentList.map((a) =>
            matchesKey(a)
              ? {
                  ...withoutSecrets(updatedAcc),
                  fullName: (updatedAcc.fullName || "").trim(),
                  email: (updatedAcc.email || "").trim(),
                  departmentId: updatedAcc.departmentId || null,
                  serviceIds: Array.isArray(updatedAcc.serviceIds) ? updatedAcc.serviceIds : (a.serviceIds || []),
                  isProvisioned: true,
                  updatedAt: new Date().toISOString(),
                }
              : a
          );
          const currentDepts = state.departments || [];
          const matchedDept =
            currentDepts.find((d) => d.id === updatedAcc.departmentId || d.name === updatedAcc.role) || currentDepts[0];
          
          const userIdx = (state.users || []).findIndex((u) => matchesKey(u));
          let updatedUsers = [...(state.users || [])];

          if (userIdx >= 0) {
            updatedUsers[userIdx] = {
              ...updatedUsers[userIdx],
              fullName: (updatedAcc.fullName || "").trim(),
              email: (updatedAcc.email || "").trim(),
              role,
              departmentId: role === "OFFICER" ? (updatedAcc.departmentId || matchedDept?.id || null) : null,
              serviceIds: Array.isArray(updatedAcc.serviceIds) ? updatedAcc.serviceIds : (updatedUsers[userIdx].serviceIds || []),
              departmentName:
                role === "OFFICER"
                  ? (matchedDept?.name || updatedAcc.role || "Unassigned Department")
                  : "Woreda Central Administration",
              isProvisioned: true,
            };
          } else {
            updatedUsers.push({
              id: updatedAcc.id || `usr-prov-${Date.now()}`,
              fullName: (updatedAcc.fullName || "").trim(),
              email: (updatedAcc.email || "").trim(),
              nationalId: `ET-${role.slice(0, 3)}-${Math.floor(1000 + Math.random() * 9000)}`,
              role,
              departmentId: role === "OFFICER" ? (updatedAcc.departmentId || matchedDept?.id || null) : null,
              serviceIds: Array.isArray(updatedAcc.serviceIds) ? updatedAcc.serviceIds : [],
              departmentName:
                role === "OFFICER"
                  ? (matchedDept?.name || updatedAcc.role || "Unassigned Department")
                  : "Woreda Central Administration",
              address: "Kebele 03, Woreda Center",
              isActive: true,
              isProvisioned: true,
              createdAt: new Date().toISOString(),
            });
          }

          const isCurrent = state.currentUser && (
            matchesKey(state.currentUser) ||
            (updatedAcc.id && state.currentUser.id === updatedAcc.id)
          );
          const nextCurrentUser = isCurrent
            ? {
                ...state.currentUser,
                fullName: (updatedAcc.fullName || state.currentUser.fullName || "").trim(),
                departmentId: updatedAcc.departmentId !== undefined ? updatedAcc.departmentId : state.currentUser.departmentId,
                departmentName: role === "OFFICER" ? (matchedDept?.name || state.currentUser.departmentName) : state.currentUser.departmentName,
                serviceIds: Array.isArray(updatedAcc.serviceIds) ? updatedAcc.serviceIds : (state.currentUser.serviceIds || []),
              }
            : state.currentUser;

          return {
            provisionedAccounts: updatedAccounts,
            users: updatedUsers,
            ...(isCurrent ? { currentUser: nextCurrentUser } : {}),
          };
        });

        get().addAuditLog({
          userName: get().currentUser?.fullName || "Admin",
          userRole: "ADMIN",
          action: "UPDATE_PROVISIONED_ACCOUNT",
          entity: updatedAcc.email,
          details: `Updated provisioned account for ${updatedAcc.fullName}`,
        });
      },
      deleteProvisionedAccount: (keyToDelete) => {
        const cleanKey = (keyToDelete || "").trim().toLowerCase();
        const matchesKey = (a) => Boolean(cleanKey) && emailKey(a.email) === cleanKey;

        if (typeof window !== "undefined" && window.localStorage) {
          try {
            const rawBackup = window.localStorage.getItem("woreda_provisioned_accounts");
            const list = rawBackup ? JSON.parse(rawBackup) : [];
            const filtered = list.filter((a) => !matchesKey(a));
            window.localStorage.setItem("woreda_provisioned_accounts", JSON.stringify(filtered));
          } catch {
            // ignore
          }
        }

        set((state) => ({
          provisionedAccounts: (state.provisionedAccounts || []).filter((a) => !matchesKey(a)),
          users: (state.users || []).filter((u) => !matchesKey(u)),
        }));
        get().addAuditLog({
          userName: get().currentUser?.fullName || "Admin",
          userRole: "ADMIN",
          action: "DELETE_PROVISIONED_ACCOUNT",
          entity: keyToDelete,
          details: `Deleted provisioned account ${keyToDelete}`,
        });
      },

      // Schedule Configurations
      scheduleConfigs: DEFAULT_SCHEDULE_CONFIGS,

      // Municipal Service Schedules: they live in booking-service (/api/v1/schedules). Admin >
      // Schedule Management reads all of them; the citizen booking page reads the bookable ones
      // (ACTIVE, not yet ended) from the public /schedules/active.
      schedules: [],
      exceptions: [],
      loadSchedules: async () => {
        const { data } = await scheduleApi.list();
        const schedules = Array.isArray(data) ? data : [];
        set({ schedules });
        return schedules;
      },
      loadBookableSchedules: async () => {
        const { data } = await scheduleApi.active();
        const schedules = Array.isArray(data) ? data : [];
        set({ schedules });
        return schedules;
      },
      loadActiveExceptions: async () => {
        try {
          const { data } = await scheduleApi.activeExceptions();
          const exceptions = Array.isArray(data) ? data : [];
          set({ exceptions });
          return exceptions;
        } catch {
          set({ exceptions: [] });
          return [];
        }
      },
      addSchedule: async (sch) => {
        const { data } = await scheduleApi.create(sch);
        await get().loadSchedules();
        return data;
      },
      updateSchedule: async (id, updates) => {
        const { data } = await scheduleApi.update(id, updates);
        await get().loadSchedules();
        return data;
      },
      deleteSchedule: async (id) => {
        await scheduleApi.remove(id);
        await get().loadSchedules();
      },
      toggleScheduleStatus: async (id) => {
        const { data } = await scheduleApi.toggleStatus(id);
        await get().loadSchedules();
        return data;
      },

      // Appointments State: appointments live in appointment-service (MongoDB). Each role reads
      // its own view: a citizen their bookings (GET /appointments/my), an officer only the
      // appointments of the department the Admin assigned in Account Provision (GET /appointments,
      // scoped on the server by the officer's token), the administrator all of them.
      appointments: [],
      serverSessionInvalid: false,
      loadAppointments: async () => {
        // Several reloads can overlap (a burst of bookings); only the newest one may write the
        // list, otherwise an older, shorter answer arriving last would hide new appointments.
        const seq = ++appointmentLoadSeq;
        const currentUser = get().currentUser;
        const role = currentUser?.role;
        if (!currentUser || !role) {
          set({ appointments: [] });
          return [];
        }
        let list = [];
        try {
          if (role === "CITIZEN") {
            const { data } = await appointmentApi.myHistory();
            const rawList = Array.isArray(data) ? data : [];
            list = rawList.filter((a) => {
              if (currentUser?.id && a.citizenId && a.citizenId !== currentUser.id) return false;
              const aEmail = emailKey(a.citizenEmail);
              const uEmail = emailKey(currentUser?.email);
              if (aEmail && uEmail && aEmail !== uEmail) return false;
              return true;
            });
          } else if (role === "OFFICER" || role === "ADMIN") {
            const { data } = await appointmentApi.list({ limit: 200 });
            list = Array.isArray(data) ? data : [];
          }
        } catch (err) {
          // 401/403: the session is not a server account (made in this browser before accounts
          // moved to the server) or it expired. Pages tell the user to sign in again.
          if (err?.status === 401 || err?.status === 403) set({ serverSessionInvalid: true, appointments: [] });
          throw err;
        }
        if (get().serverSessionInvalid) set({ serverSessionInvalid: false });
        // Desk steps after check-in (call, serve, complete) are still kept in this browser:
        // keep them over the server's CHECKED_IN state.
        const local = new Map(get().appointments.map((a) => [a.id, a]));
        const merged = list.map((a) => {
          const mine = local.get(a.id);
          const deskStage = ["IN_PROGRESS", "COMPLETED", "NO_SHOW"].includes(mine?.status);
          return deskStage && ["CHECKED_IN", "APPROVED", "PENDING", "IN_PROGRESS"].includes(a.status)
            ? { ...a, status: mine.status, completedAt: mine.completedAt || a.completedAt }
            : a;
        });
        if (seq !== appointmentLoadSeq) return get().appointments;
        set({ appointments: merged });
        return merged;
      },

      /** POST /appointments as the signed-in citizen; resolves to the stored appointment. */
      bookAppointment: async (bookingData) => {
        const { data } = await appointmentApi.book({
          citizenName: bookingData.citizenName,
          citizenEmail: bookingData.citizenEmail || undefined,
          departmentId: bookingData.departmentId,
          serviceId: bookingData.serviceId,
          date: bookingData.date,
          timeSlot: bookingData.timeSlot,
          citizenNotes: bookingData.citizenNotes || "",
        });
        await get().loadAppointments().catch(() => {});

        get().addNotification({
          userId: data.citizenId,
          title: "Appointment Submitted",
          message: `Your appointment request for ${data.serviceName} has been submitted (Ref: ${data.referenceNumber}).`,
          type: "INFO",
        });
        return data;
      },

      /**
       * Status changes go to the server: APPROVED / REJECTED (department officer review),
       * CANCELLED (citizen) and CHECKED_IN (reception desk). The later desk steps
       * (IN_PROGRESS, COMPLETED, NO_SHOW) are still recorded in this browser.
       */
      // The last failed status change, for pages that show it ({ id, status, message }).
      appointmentError: null,
      clearAppointmentError: () => set({ appointmentError: null }),

      /** Resolves to true when the change was saved; on failure sets appointmentError instead. */
      updateAppointmentStatus: async (id, status, notes = "", officerReason = "") => {
        try {
          await get().changeAppointmentStatus(id, status, notes, officerReason);
          set({ appointmentError: null });
          return true;
        } catch (err) {
          const message =
            err?.status === 409 && status === "CANCELLED"
              ? conflictReason(err, "This appointment can no longer be cancelled.")
              : err?.status === 409
              ? "This appointment was already decided or changed. The list has been refreshed."
              : err?.status === 403
                ? "This appointment belongs to another department."
                : err?.status === 401
                  ? "Your session has expired. Please sign in again."
                  : err?.status === 422 && err.details?.length
                    ? err.details.map((d) => d.issue).join(" ")
                    : "Could not save the change: the server is unreachable.";
          set({ appointmentError: { id, status, message } });
          const role = get().currentUser?.role;
          if (role === "CITIZEN" || role === "OFFICER" || role === "ADMIN") {
            await get().loadAppointments().catch(() => {});
          }
          return false;
        }
      },

      changeAppointmentStatus: async (id, status, notes = "", officerReason = "") => {
        const apt = get().appointments.find((a) => a.id === id);
        if (!apt) return;

        if (status === "APPROVED" || status === "REJECTED") {
          const rejectionReason = status === "REJECTED" ? officerReason || notes || "Not specified" : "";
          await appointmentApi.updateStatus(id, {
            status,
            officerNotes: notes || "",
            rejectionReason,
          });
          set((state) => ({
            appointments: state.appointments.map((a) =>
              a.id === id
                ? {
                    ...a,
                    status,
                    officerNotes: notes || a.officerNotes,
                    rejectionReason: status === "REJECTED" ? rejectionReason : a.rejectionReason,
                  }
                : a
            ),
          }));
        } else if (status === "CANCELLED") {
          await appointmentApi.cancel(id);
        } else if (status === "CHECKED_IN") {
          const { data } = await queueApi.verifyCheckIn({ appointmentId: id, verifiedDocuments: [], notes: notes || "" });
          get().addToQueue({
            appointmentId: apt.id,
            tokenNumber: data?.tokenNumber || apt.tokenNumber,
            citizenName: apt.citizenName,
            serviceName: apt.serviceName,
            departmentId: apt.departmentId,
            counterNumber: 1,
            officerName: get().currentUser?.fullName || "Desk Officer",
            status: "WAITING",
            checkedInTime: currentClockTime(),
            calledTime: null,
            estimatedMinutesRemaining: 15,
          });
        } else if (status === "COMPLETED" || status === "NO_SHOW") {
          await queueApi.finalize(id, status).catch(() => {});
          set((state) => ({
            appointments: state.appointments.map((a) =>
              a.id === id
                ? {
                    ...a,
                    status,
                    completedAt: status === "COMPLETED" ? new Date().toISOString() : a.completedAt,
                    officerNotes: notes || a.officerNotes,
                  }
                : a
            ),
          }));
        } else {
          set((state) => ({
            appointments: state.appointments.map((a) =>
              a.id === id
                ? {
                    ...a,
                    status,
                    completedAt: status === "COMPLETED" ? new Date().toISOString() : a.completedAt,
                    officerNotes: notes || a.officerNotes,
                  }
                : a
            ),
          }));
          return;
        }
        await get().loadAppointments().catch(() => {});
      },

      rescheduleAppointment: async (id, newDate, newTimeSlot, reason = "") => {
        await appointmentApi.reschedule(id, { newDate, newTimeSlot, reason });
        await get().loadAppointments().catch(() => {});
      },

      // Queue Management
      queue: [],
      addToQueue: (queueItem) => {
        const newItem = {
          ...queueItem,
          id: `q-${Date.now()}`,
        };
        set((state) => ({ queue: [...state.queue, newItem] }));
      },
      updateQueueStatus: (id, status) => {
        set((state) => ({
          queue: state.queue.map((q) =>
            q.id === id
              ? {
                  ...q,
                  status,
                  calledTime: status === "SERVING" ? currentClockTime() : q.calledTime,
                }
              : q
          ),
        }));

        const item = get().queue.find((q) => q.id === id);
        if (item && status === "COMPLETED") {
          get().updateAppointmentStatus(item.appointmentId, "COMPLETED");
        } else if (item && status === "NO_SHOW") {
          get().updateAppointmentStatus(item.appointmentId, "NO_SHOW");
        }
      },
      callNextCitizen: (departmentId) => {
        const waitingItems = get().queue.filter(
          (q) => (!departmentId || q.departmentId === departmentId) && q.status === "WAITING"
        );
        if (waitingItems.length === 0) return null;

        const parseMinutes = (val) => {
          if (!val) return 0;
          if (typeof val === "string" && val.includes("T")) {
            const d = new Date(val);
            if (!isNaN(d.getTime())) return d.getHours() * 60 + d.getMinutes();
          }
          const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i.exec(String(val).trim());
          if (!m) return 0;
          let h = Number(m[1]);
          const min = Number(m[2]);
          const meridiem = (m[3] || "").toUpperCase();
          if (meridiem === "PM" && h < 12) h += 12;
          if (meridiem === "AM" && h === 12) h = 0;
          return h * 60 + min;
        };

        const sorted = [...waitingItems].sort((a, b) => {
          const apptMinA = parseMinutes(a.timeSlot);
          const apptMinB = parseMinutes(b.timeSlot);
          const checkInMinA = parseMinutes(a.checkedInTime || a.checkedInAt || a.timeSlot);
          const checkInMinB = parseMinutes(b.checkedInTime || b.checkedInAt || b.timeSlot);
          const effA = Math.max(apptMinA, checkInMinA);
          const effB = Math.max(apptMinB, checkInMinB);
          if (effA !== effB) return effA - effB;
          if (checkInMinA !== checkInMinB) return checkInMinA - checkInMinB;
          return String(a.id || "").localeCompare(String(b.id || ""), undefined, { numeric: true });
        });

        const waitingItem = sorted[0];
        if (waitingItem) {
          get().updateQueueStatus(waitingItem.id, "SERVING");
          get().updateAppointmentStatus(waitingItem.appointmentId, "IN_PROGRESS");
          return waitingItem;
        }
        return null;
      },

      // Notifications Center
      notifications: [],
      addNotification: (notif) => {
        const newNotif = {
          ...notif,
          id: `notif-${Date.now()}`,
          isRead: false,
          createdAt: new Date().toISOString(),
        };
        set((state) => ({ notifications: [newNotif, ...state.notifications] }));
      },
      markNotificationAsRead: (id) => {
        set((state) => ({
          notifications: state.notifications.map((n) =>
            n.id === id ? { ...n, isRead: true } : n
          ),
        }));
      },
      markAllNotificationsAsRead: () => {
        set((state) => ({
          notifications: state.notifications.map((n) => ({ ...n, isRead: true })),
        }));
      },

      addAuditLog: () => {},

      // Dynamic Available Slots Calculation
      getAvailableSlots: (serviceId, date) =>
        calculateAvailableSlots({
          appointments: get().appointments,
          timeSlots: DEFAULT_TIME_SLOTS,
          serviceId,
          date,
          maxPerSlot: 1,
        }),
    }),
    {
      name: "woreda-booking-storage",
      partialize: (state) => {
        const safeCurrentUser = state.currentUser ? withoutSecrets(state.currentUser) : null;
        return {
          currentUser: safeCurrentUser,
          users: (state.users || []).map(withoutSecrets),
          provisionedAccounts: (state.provisionedAccounts || []).map(withoutSecrets),
          registeredCitizens: state.registeredCitizens,
          queue: state.queue,
          notifications: state.notifications,
          scheduleConfigs: state.scheduleConfigs,
        };
      },
      merge: (persistedState, currentState) => {
        const { currentUser: persistedUser, ...safePersisted } = persistedState || {};

        // Departments come from the API; an old browser copy is ignored.
        delete safePersisted.departments;
        const currentDepartments = currentState.departments || [];

        const persistedProv = safePersisted.provisionedAccounts || [];
        const provMap = new Map();

        persistedProv.forEach((a) => {
          const emailKey = (a.email || "").trim().toLowerCase();
          if (!emailKey) return;
          if (a.role === "Central Administrator" || a.role === "Admin" || a.role === "ADMIN" || a.id === "usr-admin") return;
          provMap.set(emailKey, {
            ...withoutSecrets(a),
            fullName: (a.fullName || "").trim(),
            email: (a.email || "").trim(),
            role: a.role || "Department Officer",
            departmentId: a.departmentId || null,
            isProvisioned: true,
            isActive: a.isActive !== false,
          });
        });

        const cleanedProvisioned = Array.from(provMap.values());
        const cleanedQueue = safePersisted.queue || [];
        const cleanedUsers = (safePersisted.users || []).map(withoutSecrets);

        // Synchronize provisioned accounts into users so both stores stay aligned
        const usersByEmail = new Map(
          cleanedUsers.map((u) => [(u.email || "").trim().toLowerCase(), u])
        );
        cleanedProvisioned.forEach((prov) => {
          const provEmail = (prov.email || "").trim().toLowerCase();
          if (!provEmail) return;
          const isOfficer = prov.role !== "Central Administrator" && prov.role !== "Admin" && prov.role !== "ADMIN";
          const role = isOfficer ? "OFFICER" : "ADMIN";
          const dept = currentDepartments.find((d) => d.id === prov.departmentId || d.name === prov.role) || currentDepartments[0];
          const existing = usersByEmail.get(provEmail);

          if (existing) {
            delete existing.password;
            existing.role = role;
            existing.departmentId = isOfficer ? (prov.departmentId || null) : null;
            existing.departmentName = isOfficer
              ? (dept?.name || existing.departmentName || "Unassigned Department")
              : "Woreda Central Administration";
            existing.isActive = prov.isActive !== false;
            existing.isProvisioned = true;
          } else {
            const userIdentifier = provEmail;
            const newUser = {
              id: prov.id || `usr-prov-${userIdentifier.replace(/[^a-z0-9]/g, "")}`,
              fullName: prov.fullName,
              email: prov.email || userIdentifier,
              nationalId: prov.nationalId || `ET-${role.slice(0, 3)}-${Math.floor(1000 + Math.random() * 9000)}`,
              role,
              departmentId: isOfficer ? (prov.departmentId || null) : null,
              departmentName: isOfficer
                ? (dept?.name || "Unassigned Department")
                : "Woreda Central Administration",
              address: "Kebele 03, Woreda Center",
              isActive: prov.isActive !== false,
              isProvisioned: true,
              createdAt: prov.createdAt || new Date().toISOString(),
            };
            cleanedUsers.push(newUser);
            if (provEmail) usersByEmail.set(provEmail, newUser);
          }
        });

        // The saved profile only says who was signed in; App.jsx confirms it with GET /auth/me
        // (the HTTP-only cookie) and signs out when the server no longer accepts the session.
        const restoredUser = currentState.currentUser?.id
          ? currentState.currentUser
          : persistedUser?.id && persistedUser?.role
            ? withoutSecrets(persistedUser)
            : null;
        return {
          ...currentState,
          ...safePersisted,
          departments: currentDepartments,
          services: currentState.services, // loaded from the API, never from storage
          users: cleanedUsers,
          appointments: currentState.appointments, // loaded from the API, never from storage
          queue: cleanedQueue,
          provisionedAccounts: cleanedProvisioned,
          registeredCitizens: safePersisted.registeredCitizens || currentState.registeredCitizens || [],
          schedules: currentState.schedules, // loaded from the API, never from storage
          exceptions: currentState.exceptions, // loaded from the API, never from storage
          currentUser: restoredUser,
        };
      },
    }
  )
);


// Older versions kept staff passwords and a client-made token in localStorage: remove them.
if (typeof window !== "undefined") {
  try {
    window.localStorage?.removeItem("woreda_jwt_token");
    for (const key of ["woreda_provisioned_accounts", "woreda_registered_citizens"]) {
      const raw = window.localStorage?.getItem(key);
      if (raw) window.localStorage.setItem(key, JSON.stringify((JSON.parse(raw) || []).map(withoutSecrets)));
    }
  } catch {
    // ignore unreadable or full storage
  }
}

// Keep open tabs in sync: when another tab saves the store (for example an Admin adding a
// service), reload it here. Without this, a tab opened earlier keeps its old copy in memory
// and overwrites the newer data the next time it saves.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === useStore.persist.getOptions().name) {
      useStore.persist.rehydrate();
    }
  });
}
