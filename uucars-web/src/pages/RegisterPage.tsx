import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Link, useNavigate } from "react-router-dom";
import { authApi } from "@/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import PasswordInput from "@/components/PasswordInput";
import GoogleSignInButton from "@/components/GoogleSignInButton";
import AuthPageLayout from "@/components/AuthPageLayout";
import { useAuthStore } from "@/stores/authStore";
import type { LoginResponse } from "@/types";

const registerSchema = z.object({
  username: z
    .string()
    .min(2, "Username must be at least 2 characters")
    .max(50, "Username must not exceed 50 characters"),
  email: z
    .string()
    .min(1, "Email is required")
    .email("Please enter a valid email"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .regex(/(?=.*[a-z])/, "Must contain at least one lowercase letter")
    .regex(/(?=.*[A-Z])/, "Must contain at least one uppercase letter")
    .regex(/(?=.*\d)/, "Must contain at least one number"),
});

type RegisterForm = z.infer<typeof registerSchema>;

function RegisterPage() {
  const [serverError, setServerError] = useState<string | null>(null);
  const [isSuccess, setIsSuccess] = useState(false);
  const navigate = useNavigate();
  const { setAuth } = useAuthStore();

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<RegisterForm>({
    resolver: zodResolver(registerSchema),
  });

  const completeGoogleAuthentication = (result: LoginResponse) => {
    // Google 登录已经得到 UUcars User 和 Access Token。
    setAuth(result.user, result.token);

    // RegisterPage 没有来源页，成功后直接进入首页。
    navigate("/", { replace: true });
  };

  const onSubmit = async (data: RegisterForm) => {
    setServerError(null);
    try {
      await authApi.register(data);
      // 注册成功：显示"请检查邮箱"提示
      setIsSuccess(true);
    } catch (error) {
      if (error instanceof Error) {
        setServerError(error.message);
      }
    }
  };
  // 注册成功后显示提示
  if (isSuccess) {
    return (
      <AuthPageLayout
        title="Check your email"
        description="One more step to activate your account"
      >
        <p className="mb-6 text-center text-sm leading-6 text-text-secondary">
          We've sent a verification link to your email. Click the link to
          activate your account.
        </p>

        <Button
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => navigate("/login")}
        >
          Back to sign in
        </Button>
      </AuthPageLayout>
    );
  }

  // 注册表单
  return (
    <AuthPageLayout
      title="Create account"
      description="Join UUcars to buy and sell cars"
      footer={
        <>
          Already have an account?{" "}
          <Link
            to="/login"
            className="font-medium text-accent transition-colors hover:underline"
          >
            Sign in
          </Link>
        </>
      }
    >
      <form
        onSubmit={handleSubmit(onSubmit)}
        noValidate
        className="space-y-5"
      >
        {serverError && (
          <div
            className="rounded-md px-4 py-3 text-sm bg-danger-light text-danger border border-danger/20"
          >
            {serverError}
          </div>
        )}

        <div className="space-y-1.5">
          <Label
            htmlFor="username" className="text-text-primary"
          >
            Username
          </Label>
          <Input
            id="username"
            placeholder="johndoe"
            autoComplete="username"
            {...register("username")}
          />
          {errors.username && (
            <p
              className="text-xs text-danger"
            >
              {errors.username.message}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label
            htmlFor="email" className="text-text-primary"
          >
            Email
          </Label>
          <Input
            id="email"
            type="email"
            placeholder="you@example.com"
            autoComplete="email"
            {...register("email")}
          />
          {errors.email && (
            <p
              className="text-xs text-danger"
            >
              {errors.email.message}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label
            htmlFor="password" className="text-text-primary"
          >
            Password
          </Label>
          <PasswordInput
            id="password"
            placeholder="••••••••"
            autoComplete="new-password"
            {...register("password")}
          />
          {errors.password && (
            <p
              className="text-xs text-danger"
            >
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
          {isSubmitting ? "Creating account..." : "Create account"}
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
        <GoogleSignInButton
          onAuthenticated={completeGoogleAuthentication}
        />
      </div>
    </AuthPageLayout>
  );
}

export default RegisterPage;
