// src/pages/AdminPage.tsx
import { NavLink, Outlet } from "react-router-dom";
import { Activity, Car, ClipboardList, LayoutDashboard } from "lucide-react";

const hangfireUrl = `${import.meta.env.VITE_API_BASE_URL}/admin/hangfire`;

const tabs = [
  { to: "/admin/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/admin/pending", label: "Pending Review", icon: ClipboardList },
  { to: "/admin/cars", label: "All Cars", icon: Car },
];

export default function AdminPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1
          className="page-title"
        >
          Admin Panel
        </h1>
        <p className="text-sm text-text-muted">
          Review and manage car listings
        </p>
      </div>

      {/* Tab 栏 */}
      <div className="border-b border-border">
        <nav className="-mb-px flex gap-0">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <NavLink
                key={tab.to}
                to={tab.to}
                className={({ isActive }) =>
                  // -mb-px：选中时的下边框盖住父级 tab 栏的 border-b，视觉上无缝衔接
                  `-mb-px flex items-center gap-1.5 border-b-2 px-4 py-2.5 text-sm transition-colors duration-150 ${
                    isActive
                      ? "border-primary font-semibold text-primary"
                      : "border-transparent font-medium text-text-secondary hover:text-text-primary"
                  }`
                }
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </NavLink>
            );
          })}

          {/* hangfire dashboard */}
          <a
            href={hangfireUrl}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium
             transition-colors duration-150 text-text-secondary hover:text-text-primary border-b-2 border-transparent -mb-px"
          >
            <Activity className="h-3.5 w-3.5" />
            Hangfire Jobs
          </a>
        </nav>
      </div>

      <Outlet />
    </div>
  );
}
