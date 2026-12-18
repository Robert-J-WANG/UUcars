// src/components/Layout.tsx
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { NavLink, Outlet, useNavigate } from "react-router-dom";
import {
  Menu,
  X,
  CarFront,
  User,
  LogOut,
  LayoutDashboard,
  MessageSquare,
  ShoppingBag,
  Heart,
  PlusCircle,
  ListFilter,
  Search,
  List,
  ShieldCheck,
  Tag,
} from "lucide-react";
import { useAuthStore } from "@/stores/authStore";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";
import { navLinkClass } from "@/lib/navLinkClass";
import { cn } from "@/lib/utils";
import { authApi } from "@/api";
import ChatWindow from "./ChatWindow";
import MessagesMenu from "./MessagesMenu";
import NotificationBell from "./NotificationBell";

// 页脚的三列链接。图标和站内其他地方保持一致：
// 浏览用放大镜（同导航栏），预算用价签（同首页 Popular searches），
// 发布用加号（同 Sell a Car），我的车辆用列表（同导航栏）
const FOOTER_COLUMNS = [
  {
    title: "Browse",
    links: [
      { label: "All cars", to: "/cars", icon: Search },
      { label: "Under $10k", to: "/cars?maxPrice=10000", icon: Tag },
    ],
  },
  {
    title: "Sell",
    links: [
      { label: "Start a listing", to: "/cars/new", icon: PlusCircle },
      { label: "My listings", to: "/profile/listings", icon: List },
    ],
  },
  {
    title: "Account",
    links: [
      { label: "Saved cars", to: "/profile/favorites", icon: Heart },
      { label: "Messages", to: "/messages", icon: MessageSquare },
    ],
  },
];

export default function Layout() {
  const { user, isAuthenticated, isInitializing, clearAuth } = useAuthStore();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [mobileOpen, setMobileOpen] = useState(false);
  const isAdmin = user?.role === "Admin";

  const handleLogout = async () => {
    try {
      // 通知后端撤销 RefreshToken
      // 后端会把数据库里的 IsRevoked 设为 true，并清除 Cookie
      // 即使这个请求失败（网络问题），前端也要继续登出
      await authApi.logout();
    } catch {
      // 静默处理：不能因为后端失败导致用户无法登出
    } finally {
      // 清除前端状态（authStore + localStorage 里的 user）
      clearAuth();
      // 清空所有查询缓存：缓存里有这个用户的对话、消息和订单，
      // 不清的话，同一个浏览器里下一个登录的用户在缓存有效期内能看到它们
      queryClient.clear();
      // 关闭移动端菜单
      setMobileOpen(false);
      // 跳转首页
      navigate("/");
    }
  };

  return (
    // ✅ 修复5：flex-col + min-h-screen 让 footer 沉底
    <div className="layout-root">
      {/* ── 导航栏 ── */}
      {/* ✅ 修复2：sticky + z-50 确保下拉菜单浮在页面内容之上。
          背景和页脚一样用浅灰（primary-light），页面上下两端统一 */}
      <header
        className="sticky top-0 z-50 border-b border-border-strong bg-primary-light shadow-sm"
      >
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6">
          {/* 左侧：Logo + 主导航 */}
          <div className="flex items-center gap-8">
            <NavLink to="/" className="flex items-center gap-2 group">
              <div
                className="flex h-8 w-8 items-center justify-center rounded-sm transition-opacity group-hover:opacity-90 bg-accent"
              >
                <CarFront className="h-4 w-4 text-white" />
              </div>
              <span
                className="text-lg tracking-tight text-accent font-display"
              >
                UUcars
              </span>
            </NavLink>

            {/* 桌面端导航：每个链接前面一个 16px 的品牌红小图标，
                和右侧 Sell a Car 按钮的图标风格一致 */}
            <nav className="hidden items-center gap-6 md:flex">
              <NavLink to="/cars" className={navLinkClass} end>
                <Search className="h-4 w-4 text-accent" aria-hidden="true" />
                Browse Cars
              </NavLink>
              {isAuthenticated() && !isAdmin && (
                <NavLink to="/profile/listings" className={navLinkClass}>
                  <List className="h-4 w-4 text-accent" aria-hidden="true" />
                  My Listings
                </NavLink>
              )}
              {isAdmin && (
                <NavLink to="/admin" className={navLinkClass}>
                  <ShieldCheck className="h-4 w-4 text-accent" aria-hidden="true" />
                  Admin Panel
                </NavLink>
              )}
            </nav>
          </div>

          {/* 右侧 */}
          <div className="flex items-center gap-3">
            {/* 会话恢复期间还不知道是否已登录：先放一个和头像同样大小的占位，
                避免先闪出 "Sign in" 再变成头像 */}
            {isInitializing ? (
              <div
                className="h-9 w-9 animate-pulse rounded-full bg-border"
                aria-hidden="true"
              />
            ) : isAuthenticated() ? (
              <>
                {/* 普通用户：Sell a Car 按钮。放在最左边单独成组，
                    右边的铃铛和头像都属于"我的账户"，挨在一起 */}
                {!isAdmin && (
                  <Button
                    variant="accent"
                    size="sm"
                    className="hidden sm:inline-flex gap-1.5"
                    onClick={() => navigate("/cars/new")}
                  >
                    <PlusCircle className="h-3.5 w-3.5" />
                    Sell a Car
                  </Button>
                )}
                {/* 普通用户的 Messages 图标：未读总数和最近对话的小列表。Admin 没有对话功能 */}
                {!isAdmin && <MessagesMenu />}
                {/* 通知铃铛组件*/}
                <NotificationBell />

                {/* 用户下拉菜单 */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    {/* ✅ 修复4：明确 text-white */}
                    <button
                      className="flex h-9 w-9 items-center justify-center rounded-full text-sm font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 bg-primary"
                      aria-label="User menu"
                    >
                      {user?.username?.charAt(0).toUpperCase()}
                    </button>
                  </DropdownMenuTrigger>

                  {/* ✅ 修复2：z-[100] 确保在 sticky header 之上 */}
                  <DropdownMenuContent
                    align="end"
                    className="z-[100] w-52 p-1.5 shadow-lg"
                  >
                    <DropdownMenuLabel className="px-2 py-1.5">
                      <p
                        className="text-sm font-semibold text-text-primary"
                      >
                        {user?.username}
                      </p>
                      <p
                        className="truncate text-xs text-text-muted"
                      >
                        {user?.email}
                      </p>
                    </DropdownMenuLabel>
                    <DropdownMenuSeparator className="bg-border"
                    />

                    {isAdmin ? (
                      // Admin 菜单
                      <DropdownMenuItem
                        onClick={() => navigate("/admin")}
                        className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
                      >
                        <LayoutDashboard
                          className="h-4 w-4 text-text-muted"
                        />
                        Admin Panel
                      </DropdownMenuItem>
                    ) : (
                      // 普通用户菜单
                      <>
                        <DropdownMenuItem
                          onClick={() => navigate("/profile")}
                          className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
                        >
                          <User
                            className="h-4 w-4 text-text-muted"
                          />
                          My Profile
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => navigate("/profile/listings")}
                          className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
                        >
                          <ListFilter
                            className="h-4 w-4 text-text-muted"
                          />
                          My Listings
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => navigate("/messages")}
                          className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
                        >
                          <MessageSquare
                            className="h-4 w-4 text-text-muted"
                          />
                          Messages
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => navigate("/profile/purchases")}
                          className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
                        >
                          <ShoppingBag
                            className="h-4 w-4 text-text-muted"
                          />
                          My Purchases
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => navigate("/profile/favorites")}
                          className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
                        >
                          <Heart
                            className="h-4 w-4 text-text-muted"
                          />
                          Saved Cars
                        </DropdownMenuItem>
                      </>
                    )}

                    <DropdownMenuSeparator className="bg-border"
                    />
                    <DropdownMenuItem
                      onClick={handleLogout}
                      className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-danger"
                    >
                      <LogOut className="h-4 w-4" />
                      Sign out
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : (
              <>
                <NavLink
                  to="/login"
                  className="text-sm font-medium text-text-secondary"
                >
                  Sign in
                </NavLink>
                {/* 未登录时导航栏最关键的操作：注册，用品牌红（accent） */}
                <Button asChild size="sm" variant="accent">
                  <NavLink to="/register" className="text-white">
                    Get started
                  </NavLink>
                </Button>
              </>
            )}

            {/* 移动端汉堡 */}
            <button
              className="flex h-9 w-9 items-center justify-center rounded-md transition-colors md:hidden text-text-secondary"
              onClick={() => setMobileOpen(!mobileOpen)}
              aria-label="Toggle menu"
            >
              {mobileOpen ? (
                <X className="h-5 w-5" />
              ) : (
                <Menu className="h-5 w-5" />
              )}
            </button>
          </div>
        </div>

        {/* 移动端展开菜单 */}
        {mobileOpen && (
          <div
            className="border-t px-4 py-3 md:hidden bg-surface border-border"
          >
            <div className="space-y-1">
              <MobileNavLink to="/cars" onClick={() => setMobileOpen(false)} end>
                Browse Cars
              </MobileNavLink>
              {/* 和桌面端一样：会话恢复完成前不显示登录相关入口 */}
              {isInitializing ? null : isAuthenticated() ? (
                <>
                  {!isAdmin && (
                    <>
                      <MobileNavLink
                        to="/cars/new"
                        onClick={() => setMobileOpen(false)}
                      >
                        Sell a Car
                      </MobileNavLink>
                      <MobileNavLink
                        to="/profile"
                        onClick={() => setMobileOpen(false)}
                      >
                        My Profile
                      </MobileNavLink>
                    </>
                  )}
                  {isAdmin && (
                    <MobileNavLink
                      to="/admin"
                      onClick={() => setMobileOpen(false)}
                    >
                      Admin Panel
                    </MobileNavLink>
                  )}
                  <button
                    onClick={handleLogout}
                    className="flex w-full items-center rounded-md px-3 py-2.5 text-sm font-medium transition-colors text-danger"
                  >
                    Sign out
                  </button>
                </>
              ) : (
                <>
                  <MobileNavLink
                    to="/login"
                    onClick={() => setMobileOpen(false)}
                  >
                    Sign in
                  </MobileNavLink>
                  <MobileNavLink
                    to="/register"
                    onClick={() => setMobileOpen(false)}
                  >
                    Get started
                  </MobileNavLink>
                </>
              )}
            </div>
          </div>
        )}
      </header>

      {/* ✅ 修复5：layout-main = flex-1，撑开高度 */}
      {/* 页面宽度只有两种：浏览类页面直接使用这里的 max-w-7xl；
          表单类页面（发布、编辑车辆）在页面内再收窄到 max-w-3xl */}
      <main className="layout-main mx-auto w-full max-w-7xl px-4 py-8 sm:px-6">
        <Outlet />
      </main>

      {/* Footer 永远在底部。浅灰背景和白色的页面内容区分开；
          顶部一条品牌红细线标出页面结尾 */}
      <footer className="mt-16 border-t-2 border-accent bg-primary-light">
        <div className="mx-auto max-w-7xl space-y-8 px-4 py-10 sm:px-6">
          {/* 三列站内链接：全部指向已有的页面；需要登录的页面会先跳到登录页 */}
          <div className="grid grid-cols-2 gap-8 sm:grid-cols-4">
            <div className="col-span-2 space-y-3 sm:col-span-1">
              {/* Logo：和导航栏的 Logo 同样大小 */}
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-sm bg-accent">
                  <CarFront className="h-4 w-4 text-white" aria-hidden="true" />
                </div>
                <span className="text-lg tracking-tight text-accent font-display">
                  UUcars
                </span>
              </div>
              <p className="text-sm text-text-secondary">
                The trusted marketplace for Kiwi car buyers and sellers.
              </p>
            </div>
            {FOOTER_COLUMNS.map((column) => (
              <div key={column.title} className="space-y-3">
                <h3 className="text-sm font-semibold text-text-primary">{column.title}</h3>
                <ul className="space-y-2">
                  {column.links.map(({ label, to, icon: Icon }) => (
                    <li key={to}>
                      <NavLink
                        to={to}
                        className="inline-flex items-center gap-1.5 text-sm text-text-secondary transition-colors hover:text-accent"
                      >
                        <Icon className="h-4 w-4 text-accent" aria-hidden="true" />
                        {label}
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          <p className="border-t border-border-strong pt-6 text-xs text-text-secondary">
            © {new Date().getFullYear()} UUcars
          </p>
        </div>
      </footer>

      {/* 右下角的对话小窗：在任何页面打开对话，当前页面都保留。没有打开的对话时不渲染 */}
      {!isAdmin && <ChatWindow />}
    </div>
  );
}

function MobileNavLink({
  to,
  onClick,
  children,
  end,
}: {
  to: string;
  onClick: () => void;
  children: React.ReactNode;
  end?: boolean;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onClick}
      className={({ isActive }) =>
        cn(
          "flex items-center rounded-md px-3 py-2.5 text-sm font-medium transition-colors",
          isActive
            ? "bg-primary-light text-primary"
            : "text-text-secondary hover:bg-bg hover:text-text-primary",
        )
      }
    >
      {children}
    </NavLink>
  );
}
