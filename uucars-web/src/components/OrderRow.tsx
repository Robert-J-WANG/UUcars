// src/components/OrderRow.tsx
import type { ReactNode } from "react";
import type { Order } from "@/types";
import CarThumbnail from "@/components/CarThumbnail";
import StatusBadge from "@/components/StatusBadge";
import { formatDate, formatPrice } from "@/lib/format";

interface OrderRowProps {
  order: Order;
  // 同一笔订单，买家要看卖家是谁，卖家要看买家是谁；其余内容完全相同
  perspective: "buyer" | "seller";
  // 各页面自己的操作按钮，例如买家的 Cancel、卖家的 Mark Complete
  actions?: ReactNode;
}

// My Purchases 和 My Sales 共用的订单行。
// 订单行不链接到车辆详情页：下单后车辆变为 Sold，详情页只对车主和 Admin 开放，
// 买家点进去会得到 "Car not found"。所以这一行只展示订单记录，也不加悬停效果。
export default function OrderRow({ order, perspective, actions }: OrderRowProps) {
  const counterpart =
    perspective === "buyer"
      ? `Seller: ${order.sellerUsername}`
      : `Buyer: ${order.buyerUsername}`;

  return (
    <article className="flex items-center gap-4 rounded-lg border border-border bg-surface p-4 shadow-card">
      <CarThumbnail
        src={order.carCoverImageUrl}
        alt={order.carTitle}
        className="h-16 w-20 shrink-0 rounded-md sm:h-20 sm:w-28"
      />

      {/* 左栏：车辆和交易对方 */}
      <div className="min-w-0 flex-1 space-y-1.5">
        <h3 className="card-title truncate">{order.carTitle}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={order.status} />
          <span className="text-xs text-text-secondary">{counterpart}</span>
        </div>
      </div>

      {/* 右栏：金额、日期和操作，右对齐，占用行右侧的空间 */}
      <div className="flex shrink-0 flex-col items-end gap-1.5 text-right">
        <p className="text-lg font-bold text-accent">{formatPrice(order.price)}</p>
        <p className="text-xs text-text-secondary">
          Ordered {formatDate(order.createdAt)}
        </p>
        {actions && <div className="mt-1 flex gap-2">{actions}</div>}
      </div>
    </article>
  );
}

// 加载中的占位：与 OrderRow 的缩略图、左右两栏位置一致，数据到达时布局不跳动
export function OrderRowSkeleton() {
  return (
    <div
      className="flex items-center gap-4 rounded-lg border border-border bg-surface p-4 shadow-card"
      aria-hidden="true"
    >
      <div className="h-16 w-20 shrink-0 rounded-md skeleton-shimmer sm:h-20 sm:w-28" />
      <div className="flex-1 space-y-2">
        <div className="h-4 w-1/2 rounded skeleton-shimmer" />
        <div className="h-4 w-32 rounded skeleton-shimmer" />
      </div>
      <div className="flex flex-col items-end gap-2">
        <div className="h-5 w-20 rounded skeleton-shimmer" />
        <div className="h-3 w-28 rounded skeleton-shimmer" />
      </div>
    </div>
  );
}
