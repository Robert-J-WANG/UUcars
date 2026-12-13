// src/components/StatusBadge.tsx
import type { CarStatus, OrderStatus } from "@/types";
import { cn } from "@/lib/utils";

// 车辆状态和订单状态共用一个标签组件，同一种含义在全站只有一种颜色：
// 进行中 = warning，成功 = success，结束或无效 = 灰色
const STATUS_STYLES: Record<CarStatus | OrderStatus, { label: string; className: string }> = {
  // 车辆状态
  Draft: { label: "Draft", className: "bg-primary-light text-text-secondary" },
  // 后端值是 PendingReview，显示成更短的 "Pending"，避免两个单词在标签里换行
  PendingReview: { label: "Pending", className: "bg-warning-light text-warning" },
  Published: { label: "Published", className: "bg-success-light text-success" },
  Sold: { label: "Sold", className: "bg-danger-light text-danger" },
  Deleted: { label: "Deleted", className: "bg-border text-text-secondary" },
  // 订单状态
  Pending: { label: "Pending", className: "bg-warning-light text-warning" },
  Completed: { label: "Completed", className: "bg-success-light text-success" },
  Cancelled: { label: "Cancelled", className: "bg-border text-text-secondary" },
};

interface StatusBadgeProps {
  status: CarStatus | OrderStatus;
  className?: string;
}

export default function StatusBadge({ status, className }: StatusBadgeProps) {
  const style = STATUS_STYLES[status];

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium",
        style.className,
        className,
      )}
    >
      {style.label}
    </span>
  );
}
