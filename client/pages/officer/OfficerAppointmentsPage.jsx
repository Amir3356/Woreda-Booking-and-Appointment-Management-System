import { useState, useEffect, useMemo } from "react";
import { toast } from "sonner";
import { useStore } from "@/context";
import { authApi, queueApi } from "@/api";
import { DataTable } from "@/components/ui";
import StatusBadge from "@/components/ui/StatusBadge";
import { formatDate } from "@/utils";
import { subscribe, isLive } from "@/api/realtime";
import {
  AlertCircle,
  Check,
  X,
  Clock,
  Briefcase,
  FileText,
  Filter,
  Search,
  ChevronRight,
  CheckCheck,
} from "lucide-react";

/** "09:00 AM" / "13:30 PM" / "01:30 PM" -> minutes since midnight, for sorting. */
function slotSortKey(slot) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(String(slot || ""));
  if (!m) return 9999;
  let h = Number(m[1]);
  const suffix = (m[3] || "").toUpperCase();
  if (suffix === "PM" && h < 12) h += 12;
  if (suffix === "AM" && h === 12) h = 0;
  return h * 60 + Number(m[2]);
}

// Appointments that hold a place in the department's queue for their day (server: queuePosition).
const IN_QUEUE = new Set(["APPROVED", "CHECKED_IN", "IN_PROGRESS"]);

export default function OfficerAppointmentsPage() {
  const {
    currentUser,
    appointments,
    services,
    loadServices,
    loadDepartments,
    loadAppointments,
    updateAppointmentStatus,
  } = useStore();

  // 0. Ensure Officer assigned services are fully hydrated from server profile
  useEffect(() => {
    if (currentUser?.role === "OFFICER" && (!currentUser?.serviceIds || currentUser.serviceIds.length === 0)) {
      authApi
        .me()
        .then(({ data }) => {
          if (data && Array.isArray(data.serviceIds)) {
            useStore.setState((state) => ({
              currentUser: {
                ...state.currentUser,
                ...data,
                serviceIds: data.serviceIds,
              },
            }));
          }
        })
        .catch(() => {});
    }
  }, [currentUser?.role, currentUser?.serviceIds]);

  // Load appointments and subscribe to real-time updates
  useEffect(() => {
    loadAppointments?.().catch(() => {});
    let timer = null;
    const refreshAppointments = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        loadAppointments?.().catch(() => {});
      }, 200);
    };

    const offAppt = subscribe("appointments.changed", refreshAppointments);
    const offReconnect = subscribe("reconnected", refreshAppointments);

    return () => {
      clearTimeout(timer);
      offAppt();
      offReconnect();
    };
  }, [loadAppointments]);

  useEffect(() => {
    let timer = null;
    const refreshCatalog = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        loadServices?.().catch(() => {});
        loadDepartments?.().catch(() => {});
      }, 150);
    };

    // Initial load immediately
    loadServices?.().catch(() => {});
    loadDepartments?.().catch(() => {});

    // Live catalog change updates without refreshing the page
    const offCatalog = subscribe("catalog.changed", refreshCatalog);
    const offReconnect = subscribe("reconnected", refreshCatalog);

    return () => {
      clearTimeout(timer);
      offCatalog();
      offReconnect();
    };
  }, [loadServices, loadDepartments]);

  // Live staff assignment changes (Admin edits, adds, or removes public services in Account Provision)
  useEffect(() => {
    let timer = null;
    const refreshStaff = (msg) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const current = useStore.getState().currentUser;
        if (current?.role === "OFFICER") {
          const isTargetOfficer =
            !msg?.entityId ||
            msg.entityId === current.id ||
            (msg?.staff &&
              (msg.staff.id === current.id ||
                Boolean(
                  msg.staff.email &&
                    current.email &&
                    msg.staff.email.toLowerCase() === current.email.toLowerCase()
                )));

          if (isTargetOfficer) {
            if (msg?.staff && Array.isArray(msg.staff.serviceIds)) {
              useStore.setState((state) => ({
                currentUser: {
                  ...state.currentUser,
                  departmentId: msg.staff.departmentId !== undefined ? msg.staff.departmentId : state.currentUser?.departmentId,
                  serviceIds: msg.staff.serviceIds,
                },
              }));
            }
            authApi
              .me()
              .then(({ data }) => {
                if (data && Array.isArray(data.serviceIds)) {
                  useStore.setState((state) => ({
                    currentUser: {
                      ...state.currentUser,
                      ...data,
                      serviceIds: data.serviceIds,
                    },
                  }));
                }
              })
              .catch(() => {});

            loadServices?.().catch(() => {});
            loadDepartments?.().catch(() => {});
            loadAppointments?.().catch(() => {});
          }
        }
      }, 100);
    };

    const offStaff = subscribe("staff.changed", refreshStaff);
    return () => {
      clearTimeout(timer);
      offStaff();
    };
  }, [loadServices, loadDepartments, loadAppointments]);

  const [busyId, setBusyId] = useState(null);
  const [rejectTarget, setRejectTarget] = useState(null);
  const [rejectReason, setRejectReason] = useState("");
  const [search, setSearch] = useState("");
  const [selectedServiceFilter, setSelectedServiceFilter] = useState("ALL");
  const [selectedStatusFilter, setSelectedStatusFilter] = useState("ALL");

  // Action column: a department officer decides PENDING bookings of their own department.
  const handleApprove = async (e, apt) => {
    e.stopPropagation();
    setBusyId(apt.id);
    const ok = await updateAppointmentStatus(apt.id, "APPROVED");
    setBusyId(null);
    if (ok) {
      toast.success(`Appointment approved for ${apt.citizenName}. They will get an email with the details.`, { duration: 5000 });
    } else {
      const err = useStore.getState().appointmentError;
      toast.error(err?.message || "Failed to approve appointment.", { duration: 5000 });
    }
  };

  // Complete Service: the citizen leaves the queue; everyone after them moves up and is emailed.
  const handleCompleteService = async (e, apt) => {
    e.stopPropagation();
    setBusyId(apt.id);
    try {
      const { data } = await queueApi.finalize(apt.id, "COMPLETED");
      const moved = data?.queueUpdated || 0;
      toast.success(
        `Service completed for ${apt.citizenName}.` +
          (moved ? ` ${moved} citizen${moved === 1 ? "" : "s"} moved up in the queue and ${moved === 1 ? "was" : "were"} emailed the new position.` : ""),
        { duration: 6000 },
      );
    } catch (err) {
      toast.error(
        err?.status === 409
          ? err.message || "This appointment can no longer be completed."
          : err?.status === 403 || err?.status === 404
            ? "This appointment belongs to another department."
            : err instanceof TypeError
              ? "Could not reach the server. Check your connection and try again."
              : err?.message || "Failed to complete the service.",
        { duration: 5000 },
      );
    } finally {
      setBusyId(null);
      loadAppointments?.().catch(() => {});
    }
  };

  const handleOpenReject = (e, apt) => {
    e.stopPropagation();
    setRejectTarget(apt);
    setRejectReason("");
  };

  const handleConfirmReject = async (e) => {
    if (e) e.preventDefault();
    if (!rejectTarget) return;
    const reason = rejectReason.trim();
    if (!reason) {
      toast.error("Please enter a reason for rejecting the appointment.", { duration: 5000 });
      return;
    }
    setBusyId(rejectTarget.id);
    const ok = await updateAppointmentStatus(rejectTarget.id, "REJECTED", "", reason);
    setBusyId(null);
    if (ok) {
      toast.success(`Appointment rejected for ${rejectTarget.citizenName}. They will get an email with the reason.`, { duration: 5000 });
      setRejectTarget(null);
      setRejectReason("");
    } else {
      const err = useStore.getState().appointmentError;
      toast.error(err?.message || "Failed to reject appointment.", { duration: 5000 });
    }
  };

  // 1. All services assigned to this Department Head by the Administrator in Account Provision (RBAC Scoped)
  const assignedServices = useMemo(() => {
    if (!currentUser?.departmentId) return [];
    if (Array.isArray(currentUser?.serviceIds)) {
      const idSet = new Set(currentUser.serviceIds);
      return (services || []).filter(
        (s) => s.isActive !== false && (idSet.has(s.id) || idSet.has(s.name))
      );
    }
    return (services || []).filter(
      (s) => s.departmentId === currentUser.departmentId && s.isActive !== false
    );
  }, [services, currentUser?.departmentId, currentUser?.serviceIds]);

  // Reset selected service filter if the selected service was removed/unassigned
  useEffect(() => {
    if (selectedServiceFilter !== "ALL" && assignedServices.length > 0) {
      const stillAssigned = assignedServices.some(
        (s) => s.id === selectedServiceFilter || s.name === selectedServiceFilter
      );
      if (!stillAssigned) {
        setSelectedServiceFilter("ALL");
      }
    }
  }, [assignedServices, selectedServiceFilter]);

  // 2. Strict department and assigned public services scoping for appointments (RBAC Scoped)
  const effectiveAppointments = appointments || [];
  const deptAppointments = useMemo(() => {
    if (!currentUser?.departmentId) return [];
    return effectiveAppointments.filter((a) => {
      // Must match assigned department
      if (a.departmentId !== currentUser.departmentId) return false;
      // Must match assigned public services
      if (Array.isArray(currentUser?.serviceIds)) {
        const idSet = new Set(currentUser.serviceIds);
        return idSet.has(a.serviceId) || (a.serviceName && idSet.has(a.serviceName));
      }
      return true;
    });
  }, [effectiveAppointments, currentUser?.departmentId, currentUser?.serviceIds]);

  // 3. Sort newest first
  const sortedAppointments = useMemo(() => {
    return [...deptAppointments].sort((a, b) => {
      const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (timeB !== timeA) return timeB - timeA;
      return String(b.id || "").localeCompare(String(a.id || ""), undefined, { numeric: true });
    });
  }, [deptAppointments]);

  // 6. Filter by service, status, and search query
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortedAppointments.filter((apt) => {
      if (selectedServiceFilter !== "ALL") {
        const matches =
          apt.serviceId === selectedServiceFilter ||
          apt.serviceName === selectedServiceFilter;
        if (!matches) return false;
      }
      if (selectedStatusFilter === "PENDING") {
        if (apt.status !== "PENDING") return false;
      } else if (selectedStatusFilter === "APPROVED") {
        if (!["APPROVED", "CHECKED_IN", "IN_PROGRESS"].includes(apt.status)) return false;
      } else if (selectedStatusFilter === "COMPLETED") {
        if (apt.status !== "COMPLETED") return false;
      } else if (selectedStatusFilter === "REJECTED") {
        if (!["REJECTED", "CANCELLED"].includes(apt.status)) return false;
      }

      if (q) {
        const citizen = (apt.citizenName || "").toLowerCase();
        const email = (apt.citizenEmail || "").toLowerCase();
        const service = (apt.serviceName || "").toLowerCase();
        const ref = (apt.referenceNumber || "").toLowerCase();
        const date = (apt.date || "").toLowerCase();
        const time = (apt.timeSlot || "").toLowerCase();
        const notes = (apt.citizenNotes || apt.notes || "").toLowerCase();
        const status = (apt.status || "").toLowerCase();
        const matchesQuery =
          citizen.includes(q) ||
          email.includes(q) ||
          service.includes(q) ||
          ref.includes(q) ||
          date.includes(q) ||
          time.includes(q) ||
          notes.includes(q) ||
          status.includes(q);
        if (!matchesQuery) return false;
      }

      return true;
    });
  }, [sortedAppointments, selectedServiceFilter, selectedStatusFilter, search]);

  // Appointment table columns
  const appointmentColumns = [
    {
      id: "queuePosition",
      header: "Queue #",
      accessorFn: (row) => (row.queuePosition != null ? Number(row.queuePosition) : 9999),
      meta: { className: "text-center", headerClassName: "text-center" },
      cell: ({ row }) => {
        const pos = row.original.queuePosition;
        return pos != null && IN_QUEUE.has(row.original.status) ? (
          <span
            className="inline-flex items-center justify-center min-w-[2.25rem] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-extrabold tabular-nums"
            title={`Place #${pos} in the department's queue for this day`}
          >
            #{pos}
          </span>
        ) : (
          <span className="text-xs text-slate-400" title="Not in the queue (pending, finished, rejected or cancelled)">—</span>
        );
      },
    },
    {
      id: "citizen",
      accessorKey: "citizenName",
      header: "Citizen Name",
      sortFn: "text",
      meta: { className: "font-medium text-slate-900" },
      cell: ({ row }) => {
        const apt = row.original;
        return (
          <>
            <div className="font-bold text-slate-900">{apt.citizenName}</div>
            <span className="apt-citizen-email text-[10px] text-slate-500 font-normal">{apt.citizenEmail}</span>
          </>
        );
      },
    },
    {
      id: "service",
      accessorFn: (apt) => apt.serviceName || "",
      header: "Service Requested",
      sortFn: "text",
      meta: { className: "text-slate-700 font-medium" },
      cell: ({ row }) => (
        <div>
          <span className="font-semibold text-slate-800 text-xs block">
            {row.original.serviceName || "Municipal Service"}
          </span>
          <span className="text-[10px] text-slate-400">
            {currentUser?.departmentName || "Assigned Department"}
          </span>
        </div>
      ),
    },
    {
      id: "message",
      header: "Message",
      enableSorting: false,
      meta: { className: "text-slate-700 align-top" },
      cell: ({ row }) =>
        row.original.citizenNotes ? (
          <p
            className="max-w-[200px] whitespace-pre-line break-words line-clamp-3 text-[11px] leading-snug"
            title={row.original.citizenNotes}
          >
            {row.original.citizenNotes}
          </p>
        ) : (
          <span className="text-[11px] text-slate-400">—</span>
        ),
    },
    {
      // Date with the time underneath (one column, so the table fits a laptop screen); sorts by both.
      id: "appointment",
      accessorFn: (apt) => `${apt.date || ""} ${String(slotSortKey(apt.timeSlot)).padStart(4, "0")}`,
      header: "Appointment",
      meta: { className: "whitespace-nowrap" },
      cell: ({ row }) => (
        <div>
          <div className="text-slate-900 font-semibold">{formatDate(row.original.date)}</div>
          <div className="text-blue-700 font-bold text-[11px] mt-0.5">{row.original.timeSlot}</div>
        </div>
      ),
    },
    {
      id: "requestedAt",
      accessorFn: (apt) => apt.createdAt || "",
      header: () => (
        <span title="Requested at">
          Requested at
          <span style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
            Requested at
          </span>
        </span>
      ),
      sortFn: "datetime",
      meta: { className: "whitespace-nowrap" },
      cell: ({ row }) => {
        const createdAt = row.original.createdAt;
        if (!createdAt) return <span className="text-xs text-slate-400">—</span>;
        const d = new Date(createdAt);
        if (isNaN(d.getTime())) return <span className="text-xs text-slate-700">{createdAt}</span>;
        const dateStr = d.toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
        });
        const timeStr = d.toLocaleTimeString("en-US", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
        });
        return (
          <div className="whitespace-nowrap">
            <div className="font-semibold text-slate-800 text-xs">{dateStr}</div>
            <div className="text-[11px] text-slate-500 font-medium flex items-center gap-1 mt-0.5">
              <Clock className="w-3 h-3 text-slate-400 shrink-0" />
              <span>{timeStr}</span>
            </div>
          </div>
        );
      },
    },
    {
      id: "status",
      accessorKey: "status",
      header: "Status",
      cell: ({ row }) => {
        const apt = row.original;
        return (
          <>
            <StatusBadge status={apt.status} />
            {apt.rejectionReason && (
              <span
                className="text-[10px] text-rose-600 block mt-0.5 truncate max-w-[130px]"
                title={apt.rejectionReason}
              >
                Reason: {apt.rejectionReason}
              </span>
            )}
          </>
        );
      },
    },
    {
      id: "actions",
      header: "Action",
      enableSorting: false,
      meta: { className: "text-center", headerClassName: "text-center" },
      cell: ({ row }) => {
        const apt = row.original;
        return apt.status === "PENDING" ? (
          <div className="apt-decision">
            <button
              type="button"
              onClick={(e) => handleApprove(e, apt)}
              disabled={busyId === apt.id}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-[11px] font-bold cursor-pointer disabled:opacity-60 disabled:cursor-wait transition-colors"
              title="Approve this citizen appointment request"
            >
              <Check className="w-3.5 h-3.5" />
              Approve
            </button>
            <button
              type="button"
              onClick={(e) => handleOpenReject(e, apt)}
              disabled={busyId === apt.id}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer disabled:opacity-60 disabled:cursor-wait transition-colors"
              title="Reject this citizen appointment request"
            >
              <X className="w-3.5 h-3.5" />
              Reject
            </button>
          </div>
        ) : IN_QUEUE.has(apt.status) ? (
          <button
            type="button"
            onClick={(e) => handleCompleteService(e, apt)}
            disabled={busyId === apt.id}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white border border-emerald-700 text-[11px] font-bold cursor-pointer disabled:opacity-60 disabled:cursor-wait transition-colors whitespace-nowrap"
            title="Mark this citizen's service as completed: the queue moves up and the next citizens are emailed"
          >
            <CheckCheck className="w-3.5 h-3.5" />
            {busyId === apt.id ? "Completing…" : "Complete Service"}
          </button>
        ) : apt.status === "CANCELLED" ? (
          <span
            className="inline-flex items-center gap-1 text-[11px] font-bold text-rose-600"
            title="This appointment was cancelled, so there is nothing to decide"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
            Cancelled
          </span>
        ) : (
          <span className="text-[11px] text-slate-400" title="Nothing left to do for this appointment">
            {apt.status === "COMPLETED" ? "Served" : apt.status === "NO_SHOW" ? "No-show" : "Decided"}
          </span>
        );
      },
    },
  ];

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      {/* Search & Dropdown Filters Bar */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-3">
        {/* Search Input Box */}
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search citizen, email, service, date, ref..."
            className="w-full pl-9 pr-8 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-blue-600 focus:outline-none"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs p-1 cursor-pointer"
              title="Clear search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Dropdown Filters */}
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Public Services Dropdown Filter */}
          <div className="flex items-center gap-1.5">
            <Briefcase className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <select
              value={selectedServiceFilter}
              onChange={(e) => setSelectedServiceFilter(e.target.value)}
              onFocus={() => {
                if (!isLive()) {
                  loadServices?.().catch(() => {});
                  loadDepartments?.().catch(() => {});
                }
              }}
              className="px-3 py-2 rounded-xl border border-slate-200 text-xs bg-white font-medium text-slate-700 shadow-2xs focus:ring-2 focus:ring-blue-600 focus:outline-none cursor-pointer max-w-[200px] truncate"
            >
              <option value="ALL">All Services</option>
              {assignedServices.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          {/* Status Dropdown Filter */}
          <div className="flex items-center gap-1.5">
            <Filter className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <select
              value={selectedStatusFilter}
              onChange={(e) => setSelectedStatusFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-200 text-xs bg-white font-semibold text-slate-800 shadow-2xs focus:ring-2 focus:ring-blue-600 focus:outline-none cursor-pointer"
            >
              <option value="ALL">All Statuses</option>
              <option value="PENDING">Pending</option>
              <option value="APPROVED">Approved</option>
              <option value="REJECTED">Reject</option>
            </select>
          </div>

          {/* Reset Filters button */}
          {(search || selectedServiceFilter !== "ALL" || selectedStatusFilter !== "ALL") && (
            <button
              type="button"
              onClick={() => {
                setSearch("");
                setSelectedServiceFilter("ALL");
                setSelectedStatusFilter("ALL");
              }}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-slate-200 text-xs text-slate-600 hover:text-slate-900 hover:bg-slate-50 transition-colors cursor-pointer font-medium"
            >
              <X className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {/* 5. Citizen Appointments Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden officer-apt-table">
        <DataTable
          data={filtered}
          columns={appointmentColumns}
          getRowId={(apt) => apt.id}
          itemLabel="appointments"
          minWidth="960px"
          emptyState={
            <div className="text-slate-400 py-8">
              <AlertCircle className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              <p className="font-semibold text-slate-700">No appointments found</p>
              <p className="text-[11px] text-slate-400 mt-0.5">
                {search || selectedServiceFilter !== "ALL" || selectedStatusFilter !== "ALL"
                  ? "No citizen appointments match the selected search or filter criteria."
                  : "No citizen appointments booked for your department's services yet."}
              </p>
            </div>
          }
        />
      </div>

      {/* 6. Rejection Modal with Reason Input Field */}
      {rejectTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div
            className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150"
            role="dialog"
            aria-modal="true"
            aria-labelledby="reject-modal-title"
          >
            <div className="relative pb-3 border-b border-slate-100 mb-4">
              <h3
                id="reject-modal-title"
                className="font-bold text-base text-slate-900 text-center"
                style={{ textAlign: "center" }}
              >
                Reject Citizen Appointment
              </h3>
              <p className="text-xs text-slate-500 text-center mt-1">
                Citizen: <strong className="text-slate-700">{rejectTarget.citizenName}</strong> · Service: <strong className="text-slate-700">{rejectTarget.serviceName}</strong>
              </p>
              <button
                type="button"
                onClick={() => {
                  setRejectTarget(null);
                  setRejectReason("");
                }}
                className="absolute right-0 top-0 text-slate-400 hover:text-slate-600 p-1 rounded-lg cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmReject}>
              <div className="mb-4">
                <label
                  htmlFor="rejection-reason-input"
                  className="block text-xs font-bold text-slate-700 mb-1.5"
                >
                  Reason for Rejection <span className="text-rose-500">*</span>
                </label>
                <textarea
                  id="rejection-reason-input"
                  rows={3}
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="e.g., Incomplete documentation, missing original kebele ID, quota reached for this day..."
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-500"
                  autoFocus
                  required
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => {
                    setRejectTarget(null);
                    setRejectReason("");
                  }}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 rounded-xl border border-slate-300 cursor-pointer"
                  style={{ backgroundColor: "#ffffff", color: "#334155" }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyId === rejectTarget.id}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-xl shadow-xs disabled:opacity-60 cursor-pointer transition-colors"
                  style={{ backgroundColor: "#e11d48", color: "#ffffff", border: "1px solid #be123c" }}
                >
                  {busyId === rejectTarget.id ? "Rejecting…" : "Confirm Reject"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
