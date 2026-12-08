import { useState, useEffect, useRef, Suspense } from "react";
import { toast } from "sonner";
import { useSearchParams } from "@/hooks";
import Navbar from "@/layout/Navbar";
import Footer from "@/layout/Footer";
import StatusBadge from "@/components/ui/StatusBadge";
import AppointmentSlip from "@/features/appointments/AppointmentSlip";
import { useStore } from "@/context";
import { appointmentApi } from "@/api";
import { subscribe } from "@/api/realtime";
import Link from "@/components/ui/Link";
import { formatDate } from "@/utils";
import {
  Search,
  AlertCircle,
  CheckCircle,
  XCircle,
  RefreshCw,
  Printer,
} from "lucide-react";

function TrackContent() {
  const searchParams = useSearchParams();
  const initialRef = searchParams.get("ref") || "";

  const { appointments, services, rescheduleAppointment, updateAppointmentStatus } = useStore();

  const [query, setQuery] = useState(initialRef);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  // result.owner: the signed-in citizen's own appointment (full details, cancel / reschedule / slip).
  const [result, setResult] = useState(null);
  const lastTerm = useRef("");
  const [showSlipModal, setShowSlipModal] = useState(false);

  // Reschedule dialog state
  const [rescheduleModalOpen, setRescheduleModalOpen] = useState(false);
  const [newDate, setNewDate] = useState("");
  const [newTime, setNewTime] = useState("10:00 AM");

  // The signed-in citizen's own appointments first (full details and actions); otherwise the server
  // looks the reference number up (works signed out, on any device: the link in the emails).
  const performSearch = async (searchTerm, { quiet = false } = {}) => {
    const cleanTerm = (searchTerm || "").trim();
    if (!cleanTerm) return;
    lastTerm.current = cleanTerm;
    const lower = cleanTerm.toLowerCase();
    if (!quiet) {
      setSearching(true);
      setSearchError("");
    }
    const own = useStore.getState().appointments.find(
      (a) => (a.referenceNumber || "").toLowerCase() === lower || (a.citizenEmail || "").toLowerCase() === lower,
    );
    try {
      const { data } = await appointmentApi.track({ ref: cleanTerm });
      // The server decides ownership (an officer's browser also holds their department's bookings).
      setResult(own && data?.owner ? { ...own, ...data, id: own.id, serviceId: own.serviceId, citizenEmail: own.citizenEmail } : data);
    } catch (err) {
      if (own && useStore.getState().currentUser?.role === "CITIZEN") setResult({ ...own, owner: true }); // server unreachable
      else if (err?.status === 404 || err?.status === 422) setResult(null);
      else if (!quiet) {
        setResult(null);
        setSearchError(err instanceof TypeError ? "Cannot reach the server. Check your connection and try again." : err?.message || "Could not look the booking up.");
      }
    } finally {
      setSearched(true);
      setSearching(false);
    }
  };

  useEffect(() => {
    if (initialRef) {
      performSearch(initialRef);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialRef]);

  // Live: the status shown follows approvals, check-in, completion, ... pushed over the WebSocket.
  useEffect(() => {
    const refresh = () => lastTerm.current && performSearch(lastTerm.current, { quiet: true });
    const offs = [subscribe("appointments.changed", refresh), subscribe("reconnected", refresh)];
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    performSearch(query);
  };

  const handleCancel = () => {
    if (!result) return;
    if (confirm("Are you sure you want to cancel this appointment?")) {
      updateAppointmentStatus(result.id, "CANCELLED", "Citizen requested online cancellation.");
      setResult({ ...result, status: "CANCELLED" });
    }
  };

  const handleRescheduleSubmit = async () => {
    if (!newDate) return;
    try {
      await rescheduleAppointment(result.id, newDate, newTime, "Rescheduled by citizen online");
      setResult({ ...result, date: newDate, timeSlot: newTime, status: "APPROVED" });
      setRescheduleModalOpen(false);
      toast.success("Appointment rescheduled successfully!");
    } catch (err) {
      toast.error(err?.message || "This appointment time is already booked for this service. Please choose another available time.");
    }
  };

  const service = result ? services.find((s) => s.id === result.serviceId) : null;

  // Stages for the status timeline
  const stages = [
    { key: "PENDING", label: "Request Submitted" },
    { key: "APPROVED", label: "Confirmed by Desk" },
    { key: "CHECKED_IN", label: "Checked In at Woreda" },
    { key: "IN_PROGRESS", label: "Counter Processing" },
    { key: "COMPLETED", label: "Service Delivered" },
  ];

  const getStageIndex = (status) => {
    if (status === "CANCELLED" || status === "REJECTED" || status === "NO_SHOW") return -1;
    return stages.findIndex((s) => s.key === status);
  };

  const currentStageIndex = result ? getStageIndex(result.status) : -1;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50">
      <Navbar />

      <main className="flex-1 py-12 px-4 sm:px-6 lg:px-8 max-w-4xl mx-auto w-full">
        {/* Header */}
        <div className="text-center mb-8">
          <span className="text-[11px] uppercase tracking-widest font-bold text-blue-700 bg-blue-50 px-3 py-1 rounded-full border border-blue-200">
            Citizen Self-Service Tracking
          </span>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 mt-2">
            Track Your Appointment Status
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">
            Enter the reference number from your booking or email (e.g. WRD-20261208-1234) to view its live status.
          </p>
        </div>

        {/* Search Bar Box */}
        <div className="bg-white p-4 sm:p-6 rounded-2xl border border-slate-200 shadow-sm mb-8">
          <form onSubmit={handleSearchSubmit} className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-5 h-5 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="e.g. WRD-20261208-1234"
                className="w-full pl-11 pr-4 py-3 rounded-xl border border-slate-300 text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-transparent font-medium"
              />
            </div>
            <button
              type="submit"
              disabled={searching}
              className="px-6 py-3 rounded-xl bg-[#0b2545] hover:bg-[#133b5c] text-white font-bold text-xs sm:text-sm transition-colors shadow-sm disabled:opacity-60"
            >
              {searching ? "Searching…" : "Track Appointment"}
            </button>
          </form>
        </div>

        {/* Search Results */}
        {searched && (
          <div>
            {!result ? (
              <div className="p-8 bg-white rounded-2xl border border-slate-200 text-center">
                <AlertCircle className="w-10 h-10 text-amber-500 mx-auto mb-3" />
                <h3 className="text-base font-bold text-slate-900">{searchError ? "Search Failed" : "No Booking Record Found"}</h3>
                <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
                  {searchError || (
                    <>Please check the reference number (format <code className="font-mono">WRD-YYYYMMDD-XXXX</code>) in your booking confirmation or email.</>
                  )}
                </p>
              </div>
            ) : (
              <div className="space-y-6">
                {/* Result Card */}
                <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
                  {/* Status & Ref Banner */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-6 border-b border-slate-200 gap-4">
                    <div>
                      <span className="text-[10px] uppercase font-bold text-slate-400">Reference Number</span>
                      <h2 className="text-xl font-mono font-black text-[#0b2545]">
                        {result.referenceNumber}
                      </h2>
                      {result.createdAt && (
                        <p className="text-xs text-slate-500 mt-0.5">
                          Booked on {new Date(result.createdAt).toLocaleDateString()}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-3">
                      <StatusBadge status={result.status} className="text-xs px-3 py-1.5" />
                      {result.queuePosition != null && ["APPROVED", "CHECKED_IN", "IN_PROGRESS"].includes(result.status) && (
                        <div className="px-3 py-1 rounded-xl bg-blue-50 border border-blue-200 text-blue-900 text-center">
                          <span className="text-[9px] uppercase font-bold block">Queue Position</span>
                          <span className="font-mono font-bold text-sm">#{result.queuePosition}</span>
                        </div>
                      )}
                      {result.tokenNumber && (
                        <div className="px-3 py-1 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-center">
                          <span className="text-[9px] uppercase font-bold block">Token</span>
                          <span className="font-mono font-bold text-sm">{result.tokenNumber}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Visual Status Timeline (if active status) */}
                  {currentStageIndex >= 0 && (
                    <div className="py-6 border-b border-slate-100">
                      <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider mb-4">
                        Progress Stage
                      </h4>
                      <div className="grid grid-cols-5 gap-2 text-center">
                        {stages.map((stage, idx) => {
                          const isCompleted = idx <= currentStageIndex;
                          const isCurrent = idx === currentStageIndex;
                          return (
                            <div key={stage.key} className="flex flex-col items-center">
                              <div
                                className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold mb-1.5 transition-colors ${
                                  isCompleted
                                    ? "bg-emerald-600 text-white"
                                    : "bg-slate-100 text-slate-400"
                                }`}
                              >
                                {isCompleted ? <CheckCircle className="w-4 h-4" /> : idx + 1}
                              </div>
                              <span
                                className={`text-[10px] leading-tight ${
                                  isCurrent ? "font-bold text-slate-900" : "text-slate-400"
                                }`}
                              >
                                {stage.label}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Appointment Details Grid */}
                  <div className="py-6 grid grid-cols-1 sm:grid-cols-2 gap-6 text-xs">
                    <div className="space-y-3">
                      <div>
                        <span className="text-slate-400 block font-medium">Department</span>
                        <p className="font-bold text-slate-800 text-sm">{result.departmentName}</p>
                      </div>
                      <div>
                        <span className="text-slate-400 block font-medium">Service</span>
                        <p className="font-bold text-slate-800 text-sm">{result.serviceName}</p>
                      </div>
                      <div>
                        <span className="text-slate-400 block font-medium">Citizen Name</span>
                        <p className="font-medium text-slate-800">{result.citizenName}</p>
                      </div>
                    </div>

                    <div className="space-y-3">
                      <div>
                        <span className="text-slate-400 block font-medium">Appointment Date & Time</span>
                        <p className="font-bold text-slate-800 text-sm">
                          {formatDate(result.date)} at <span className="text-blue-700">{result.timeSlot}</span>
                        </p>
                      </div>
                      {result.owner && (
                        <div>
                          <span className="text-slate-400 block font-medium">Email</span>
                          <p className="font-medium text-slate-800 break-all">{result.citizenEmail || "—"}</p>
                        </div>
                      )}
                      {result.status === "REJECTED" && result.rejectionReason && (
                        <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200">
                          <span className="text-[10px] uppercase font-bold text-rose-800 block">Reason for Rejection</span>
                          <p className="text-xs text-rose-900">{result.rejectionReason}</p>
                        </div>
                      )}
                      {result.officerNotes && (
                        <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200">
                          <span className="text-[10px] uppercase font-bold text-amber-800 block">Desk Officer Note</span>
                          <p className="text-xs text-amber-900">{result.officerNotes}</p>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Action Buttons: only for the signed-in owner (cancel / reschedule need their account). */}
                  {!result.owner && (
                    <div className="pt-6 border-t border-slate-200 text-xs text-slate-600">
                      Is this your booking?{" "}
                      <Link href="/login" className="font-bold text-blue-700 hover:underline">Log in</Link>{" "}
                      to print your slip, reschedule or cancel it.
                    </div>
                  )}
                  {result.owner && (
                  <div className="pt-6 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
                    <button
                      onClick={() => setShowSlipModal(!showSlipModal)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0b2545] hover:bg-[#133b5c] text-white text-xs font-semibold"
                    >
                      <Printer className="w-3.5 h-3.5 text-amber-300" />
                      <span>{showSlipModal ? "Hide Slip" : "View & Print Official Slip"}</span>
                    </button>

                    {["PENDING", "APPROVED"].includes(result.status) && (
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => setRescheduleModalOpen(true)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 hover:bg-slate-50 text-xs font-semibold text-slate-700"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Reschedule</span>
                        </button>

                        <button
                          onClick={handleCancel}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-700"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>Cancel Booking</span>
                        </button>
                      </div>
                    )}
                  </div>
                  )}
                </div>

                {/* Optional Printable Slip Embed */}
                {showSlipModal && result.owner && (
                  <div className="mt-6">
                    <AppointmentSlip appointment={result} service={service} />
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Reschedule Modal */}
        {rescheduleModalOpen && (
          <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-200">
              <h3 className="font-bold text-base text-slate-900 mb-2">Reschedule Appointment</h3>
              <p className="text-xs text-slate-500 mb-4">
                Select a new available date and time slot for booking #{result?.referenceNumber}.
              </p>

              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">New Date</label>
                  <input
                    type="date"
                    value={newDate}
                    onChange={(e) => setNewDate(e.target.value)}
                    className="w-full px-3 py-2 border rounded-lg text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">New Time Slot</label>
                  <select
                    value={newTime}
                    onChange={(e) => setNewTime(e.target.value)}
                    className="w-full px-3 py-2 border rounded-lg text-xs bg-white"
                  >
                    <option value="09:00 AM">09:00 AM</option>
                    <option value="10:00 AM">10:00 AM</option>
                    <option value="11:30 AM">11:30 AM</option>
                    <option value="14:00 PM">14:00 PM</option>
                    <option value="15:30 PM">15:30 PM</option>
                  </select>
                </div>

                <div className="pt-4 flex items-center justify-end gap-2 border-t border-slate-100">
                  <button
                    onClick={() => setRescheduleModalOpen(false)}
                    className="px-4 py-2 rounded-lg text-xs text-slate-600 hover:bg-slate-100"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleRescheduleSubmit}
                    className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold"
                  >
                    Confirm Reschedule
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      <Footer />
    </div>
  );
}

export default function TrackAppointmentPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-slate-50">
          <div className="text-center">
            <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mx-auto mb-2" />
            <p className="text-xs text-slate-500">Loading Tracking Desk...</p>
          </div>
        </div>
      }
    >
      <TrackContent />
    </Suspense>
  );
}
