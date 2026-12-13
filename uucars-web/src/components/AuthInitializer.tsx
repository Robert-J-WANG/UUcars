import { useEffect } from "react";
import { useAuthStore } from "@/stores/authStore";

// 应用启动时尝试用 Refresh Token Cookie 恢复登录状态。
// 这里只负责发起恢复，不拦截渲染：静态资源和页面布局不依赖服务器，
// 如果等 /auth/refresh 返回再渲染，API 冷启动时整页都会空白。
// 真正依赖登录结果的地方（路由守卫、导航栏右侧、车辆详情请求）
// 各自读取 isInitializing 决定是否等待。
export default function AuthInitializer({
  children,
}: {
  children: React.ReactNode;
}) {
  const initialize = useAuthStore((state) => state.initialize);

  useEffect(() => {
    initialize();
  }, [initialize]);

  return <>{children}</>;
}
