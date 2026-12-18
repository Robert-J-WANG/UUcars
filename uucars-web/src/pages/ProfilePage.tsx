import { NavLink, Outlet } from "react-router-dom";
import { useAuthStore } from "@/stores/authStore";
import { ListFilter, Heart, MessageSquare, TrendingUp } from "lucide-react";

const tabs = [
  { to: "/profile/listings", label: "My Listings", icon: ListFilter },
  { to: "/profile/favorites", label: "Saved Cars", icon: Heart },
  // 路径沿用 /profile/purchases；买家在这里看到自己发起的询盘
  { to: "/profile/purchases", label: "My Enquiries", icon: MessageSquare },
  { to: "/profile/sales", label: "My Sales", icon: TrendingUp },
];

export default function ProfilePage() {
  const { user } = useAuthStore();

  return (
    <div className="space-y-6">
      {/* 页头 */}
      <div className="flex items-center gap-4">
        <div
          className="flex h-14 w-14 items-center justify-center rounded-full text-xl font-bold text-white bg-primary"
        >
          {user?.username?.charAt(0).toUpperCase()}
        </div>
        <div>
          <h1
            className="page-title"
          >
            {user?.username}
          </h1>
          <p className="text-sm text-text-muted">
            {user?.email}
          </p>
        </div>
      </div>

      {/* 标签栏 */}
      <div className="border-b border-border">
        <nav className="flex gap-1">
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
        </nav>
      </div>

      <Outlet />
    </div>
  );
}
