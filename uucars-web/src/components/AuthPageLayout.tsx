// src/components/AuthPageLayout.tsx
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { CarFront } from "lucide-react";

interface AuthPageLayoutProps {
  // 卡片上方的标题和一句说明
  title: string;
  description: ReactNode;
  // 卡片里的内容（表单、提示文字、按钮）
  children: ReactNode;
  // 卡片下方的一行链接，例如 "Don't have an account? Create one free"
  footer?: ReactNode;
}

// 登录、注册、忘记密码、重置密码、邮箱验证五个页面共用的外壳：
// 背景装饰 + Logo + 标题 + 白色卡片 + 底部链接。
// 外壳只写一次，五个页面看起来一致，各页面只负责自己卡片里的内容
export default function AuthPageLayout({
  title,
  description,
  children,
  footer,
}: AuthPageLayoutProps) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-bg px-4 py-12">
      {/* 背景装饰 */}
      <div className="auth-backdrop pointer-events-none fixed inset-0 opacity-30" />

      <div className="relative w-full max-w-sm animate-fade-in-up">
        {/* Logo：和导航栏使用同一个 CarFront 图标 */}
        <div className="mb-8 text-center">
          <Link to="/" className="mb-3 inline-flex items-center gap-2">
            <div className="flex h-9 w-9 items-center justify-center rounded-sm bg-accent">
              <CarFront className="h-5 w-5 text-white" aria-hidden="true" />
            </div>
            <span className="text-xl text-accent font-display">UUcars</span>
          </Link>
          <h1 className="page-title">{title}</h1>
          <p className="mt-1 text-sm text-text-secondary">{description}</p>
        </div>

        {/* 内容卡片 */}
        <div className="rounded-lg border border-border bg-surface p-7 shadow-lg">
          {children}
        </div>

        {footer && (
          <p className="mt-5 text-center text-sm text-text-secondary">{footer}</p>
        )}
      </div>
    </div>
  );
}
