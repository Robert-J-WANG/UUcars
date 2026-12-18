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
  // 订单状态：订单表同时承担询盘，界面上显示为 Open（未关闭）、Sold（已成交）、Closed（已关闭）
  Pending: { label: "Open", className: "bg-warning-light text-warning" },
  Completed: { label: "Sold", className: "bg-success-light text-success" },
  Cancelled: { label: "Closed", className: "bg-border text-text-secondary" },
};

interface StatusBadgeProps {
  status: CarStatus | OrderStatus;
  // 个别场景需要换一种说法，比如买家看到自己成交的询盘显示 Purchased；样式仍由 status 决定
  label?: string;
  className?: string;
}

export default function StatusBadge({ status, label, className }: StatusBadgeProps) {
  const style = STATUS_STYLES[status];

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium",
        style.className,
        className,
      )}
    >
      {label ?? style.label}
    </span>
  );
}
