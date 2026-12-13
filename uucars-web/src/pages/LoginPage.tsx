import { useState } from "react";
import { z } from "zod";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { authApi } from "@/api";
import { useAuthStore } from "@/stores/authStore";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import PasswordInput from "@/components/PasswordInput";
import { Car } from "lucide-react";
import type { LoginResponse } from "@/types";
import GoogleSignInButton from "@/components/GoogleSignInButton";

// 定义验证规则
const loginSchema = z.object({
  email: z.email("Invalid email").min(1, "Email is required"),
  password: z.string().min(1, "Password is required"),
});
// 从 Schema 推导类型
type LoginForm = z.infer<typeof loginSchema>;

// 定义location state数据类型
interface LocationState {
  from?: { pathname: string };
}

export default function LoginPage() {
  // 路由跳转
  const navigate = useNavigate();
  // 路由来源
  const loction = useLocation();
  const { setAuth } = useAuthStore();
  // const [isLoading, setIsLoading] = useState<boolean>(false);
  // 服务端错误信息（密码错误、邮箱未验证等）
  const [serverError, setServerError] = useState<string | null>(null);

  // 初始化 RHF，连接 Zod
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
  });

  // 获取路由跳转来源页路径信息
  const state = loction.state as LocationState | null;
  const from = state?.from?.pathname;

  const completeAuthentication = (result: LoginResponse) => {
    // 保存后端返回的 UUcars User 和 Access Token
    setAuth(result.user, result.token);

    // // 回到受保护页面；没有来源页时按角色进入默认页面
    if (from) {
      navigate(from, { replace: true });
    } else if (result.user.role === "Admin") {
      navigate("/admin", { replace: true });
    } else {
      navigate("/", { replace: true });
    }
  };

  // onSubmit 只在 RHF 验证通过后才会被调用
  // data 是表单所有字段的值，类型是 LoginForm
  const onSubmit = async (data: LoginForm) => {
    // 清除上次的服务端错误
    setServerError(null);

    try {
      // 调用登录 API
      const result = await authApi.login(data);
      completeAuthentication(result);
    } catch (error) {
      // Axios 拦截器已经把错误提取成 Error 对象
      // 直接读 message 显示给用户
      if (error instanceof Error) {
        setServerError(error.message);
      }
    }
  };

  return (
    <div
      className="flex min-h-screen items-center justify-center px-4 py-12 bg-bg"
    >
      {/* 背景装饰 */}
      <div
        className="auth-backdrop pointer-events-none fixed inset-0 opacity-30"
      />

      <div className="relative w-full max-w-sm animate-fade-in-up">
        {/* Logo */}
        <div className="mb-8 text-center">
          <Link to={"/"} className="mb-3 inline-flex items-center gap-2">
            <div
              className="flex h-9 w-9 items-center justify-center rounded-md bg-accent"
            >
              <Car className="h-5 w-5 text-white" />
            </div>
            <span
              className="text-xl text-accent font-display"
            >
              UUcars
            </span>
          </Link>
          <h1
            className="page-title"
          >
            Welcome back
          </h1>
          <p
            className="mt-1 text-sm text-text-secondary"
          >
            Sign in to your account
          </p>
        </div>

        {/* 表单卡片 */}
        <div
          className="rounded-lg border p-7 bg-surface border-border shadow-lg"
        >
          {/* 本地登录表格 */}
          <form
            onSubmit={handleSubmit(onSubmit)}
            noValidate
            className="space-y-5"
          >
            {/* 服务端错误 */}
            {serverError && (
              <div
                className="rounded-md px-4 py-3 text-sm bg-danger-light text-danger border border-danger/20"
              >
                {serverError}
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="email"
                className="text-sm font-medium text-text-primary"
              >
                Email
              </label>
              <Input
                id="email"
                type="email"
                placeholder="you@example.com"
                autoComplete="email"
                {...register("email")}
              />
              {errors.email && (
                <p className="text-xs text-danger">
                  {errors.email.message}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="password"
                  className="text-sm font-medium text-text-primary"
                >
                  Password
                </label>
                <Link
                  to="/forgot-password"
                  className="text-xs transition-colors hover:underline text-primary"
                >
                  Forgot password?
                </Link>
              </div>
              <PasswordInput
                id="password"
                placeholder="••••••••"
                autoComplete="current-password"
                {...register("password")}
              />
              {errors.password && (
                <p className="text-xs text-danger">
                  {errors.password.message}
                </p>
              )}
            </div>

            <Button
              type="submit"
              variant="accent"
              className="w-full"
              size="lg"
              disabled={isSubmitting}
            >
              {isSubmitting ? (
                <span className="flex items-center gap-2">
                  <svg
                    className="h-4 w-4 animate-spin"
                    viewBox="0 0 24 24"
                    fill="none"
                  >
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="4"
                    />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                    />
                  </svg>
                  Signing in...
                </span>
              ) : (
                "Sign in"
              )}
            </Button>
          </form>

          {/* 分割线 */}
          <div className="my-6 flex items-center gap-3">
            <div className="h-px flex-1 bg-border-strong" />

            <span className="shrink-0 text-sm text-muted-foreground">
              Or continue with
            </span>

            <div className="h-px flex-1 bg-border-strong" />
          </div>

          {/* Google登录 */}
          <div className="flex justify-center">
            <GoogleSignInButton onAuthenticated={completeAuthentication} />
          </div>
        </div>

        <p
          className="mt-5 text-center text-sm text-text-secondary"
        >
          Don't have an account?{" "}
          <Link
            to="/register"
            className="font-medium transition-colors hover:underline text-accent"
          >
            Create one free
          </Link>
        </p>
      </div>
    </div>
  );
}
