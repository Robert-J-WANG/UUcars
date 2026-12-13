// src/components/EmptyState.tsx
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

interface EmptyStateProps {
  /** 图标（lucide-react 的 SVG 组件） */
  icon?: React.ReactNode;
  title: string;
  description?: string;
  /** 操作按钮文字 */
  actionLabel?: string;
  /** 操作按钮点击回调 */
  onAction?: () => void;
  className?: string;
}

export default function EmptyState({
  icon,
  title,
  description,
  actionLabel,
  onAction,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center rounded-lg",
        "border-2 border-dashed border-border-strong px-6 py-16 text-center",
        className,
      )}
    >
      {/* 图标容器 */}
      {icon && (
        <div
          className="mb-4 flex h-16 w-16 items-center justify-center rounded-lg bg-primary-light"
        >
          <div className="text-primary">{icon}</div>
        </div>
      )}

      {/* 标题 */}
      <h3
        className="card-title mb-2"
      >
        {title}
      </h3>

      {/* 描述 */}
      {description && (
        <p
          className="mb-6 max-w-xs text-sm leading-relaxed text-text-secondary"
        >
          {description}
        </p>
      )}

      {/* 操作按钮 */}
      {actionLabel && onAction && (
        <Button onClick={onAction} size="sm">
          {actionLabel}
        </Button>
      )}
    </div>
  );
}
