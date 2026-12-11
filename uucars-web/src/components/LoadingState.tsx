// src/components/LoadingState.tsx
import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";

interface LoadingStateProps {
  // 页面已经有骨架屏表示“正在加载”时传 true：
  // 前几秒不重复显示，只有等待变长时才出现提示。
  delayed?: boolean;
}

// 等待多久后把文字换成“还在加载”的说明
const SLOW_AFTER_MS = 5000;

// 统一的加载状态：只告诉用户“正在加载”，不暴露内部在做什么
// （恢复会话还是请求数据）。
// 生产环境的 API 在空闲后会缩容到 0，再次访问需要等待启动，
// 等待超过几秒时换一句说明，让用户知道页面没有卡死。
// 组件只在加载期间渲染：加载结束即卸载，计时器随之清除，
// 下次加载重新挂载时重新计时。
export default function LoadingState({ delayed = false }: LoadingStateProps) {
  const [isSlow, setIsSlow] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setIsSlow(true), SLOW_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, []);

  if (delayed && !isSlow) return null;

  return (
    <div className="flex justify-center py-8">
      <div
        role="status"
        className="flex items-center gap-3 rounded-[var(--radius-lg)] border px-5 py-3"
        style={{
          backgroundColor: "var(--color-surface)",
          borderColor: "var(--color-border)",
          boxShadow: "var(--shadow-sm)",
          color: "var(--color-text-primary)",
        }}
      >
        <Loader2
          className="h-5 w-5 shrink-0 animate-spin"
          style={{ color: "var(--color-accent)" }}
          aria-hidden="true"
        />
        <span>
          {isSlow
            ? "This is taking longer than usual. Please wait…"
            : "Loading..."}
        </span>
      </div>
    </div>
  );
}
