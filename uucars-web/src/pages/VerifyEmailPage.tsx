import { useEffect, useRef, useState } from "react";
import { useSearchParams, Link } from "react-router-dom";
import { authApi } from "@/api";
import { Button } from "@/components/ui/button";
import AuthPageLayout from "@/components/AuthPageLayout";

type VerifyStatus = "loading" | "success" | "error";

export default function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const [status, setStatus] = useState<VerifyStatus>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const hasAlreadyVerified = useRef(false);

  useEffect(() => {
    if (hasAlreadyVerified.current) return;
    hasAlreadyVerified.current = true;
    const verify = async () => {
      const token = searchParams.get("token");
      if (!token) {
        setStatus("error");
        setErrorMessage("Invalid verification link.");
        return;
      }

      try {
        await authApi.verifyEmail(token);
        setStatus("success");
      } catch (error) {
        setStatus("error");
        if (error instanceof Error) {
          setErrorMessage(error.message);
        }
      }
    };

    verify();
  }, [searchParams]);
  if (status === "loading") {
    return (
      <AuthPageLayout
        title="Verifying your email..."
        description="Please wait a moment."
      >
        <p className="text-center text-sm text-text-secondary">
          This usually takes a few seconds.
        </p>
      </AuthPageLayout>
    );
  }

  if (status === "success") {
    return (
      <AuthPageLayout
        title="Email verified!"
        description="Your account is now active. You can sign in."
      >
        {/*
          Button asChild 是 shadcn 的特殊用法：
          把 Button 的样式应用到子元素（Link）上
          而不是渲染一个 <button> 标签包着 <a> 标签
          （button 包 a 是不合法的 HTML 写法）
        */}
        <Button asChild variant="accent" size="lg" className="w-full">
          <Link to="/login">Sign in</Link>
        </Button>
      </AuthPageLayout>
    );
  }

  return (
    <AuthPageLayout
      title="Verification failed"
      description={
        <span className="text-danger">
          {errorMessage ?? "The link is invalid or has expired."}
        </span>
      }
    >
      <Button asChild variant="outline" size="lg" className="w-full">
        <Link to="/login">Back to sign in</Link>
      </Button>
    </AuthPageLayout>
  );
}
