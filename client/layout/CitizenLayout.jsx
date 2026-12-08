import { Outlet, Navigate } from "react-router-dom";
import { useStore } from "@/context";
import DashboardSidebar from "./DashboardSidebar";
import DashboardHeader from "./DashboardHeader";

export default function CitizenLayout({ children }) {
  const { currentUser } = useStore();

  // The signed-in user comes from the server (POST /auth/login, /auth/me); the access token itself is
  // an HTTP-only cookie that the API checks on every request, so a user edited in the browser gains nothing.
  const allowed = currentUser?.role === "CITIZEN";
  if (!allowed) return <Navigate to="/login" replace />;

  return (
    <div className="dashboard-shell min-h-screen flex bg-slate-100" style={{ backgroundColor: "#f1f5f9" }}>
      <DashboardSidebar role="CITIZEN" />
      <div className="dashboard-main-area flex-1 flex flex-col min-w-0 overflow-hidden">
        <DashboardHeader showNotifications={false} />
        <main className="flex-1 p-6 overflow-y-auto" style={{ backgroundColor: "#f1f5f9" }}>
          {children || <Outlet />}
        </main>
      </div>
    </div>
  );
}
