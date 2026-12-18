// src/components/OrderRow.tsx
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Order } from "@/types";
import CarThumbnail from "@/components/CarThumbnail";
import StatusBadge from "@/components/StatusBadge";
import { formatDate, formatPrice } from "@/lib/format";

interface OrderRowProps {
  order: Order;
  // 同一条询盘，买家要看卖家是谁，卖家要看买家是谁；其余内容完全相同
  perspective: "buyer" | "seller";
  // 各页面自己的操作按钮，例如买家的 Withdraw、卖家的 Sell to this buyer
  actions?: ReactNode;
}

// 询盘列表的外框：整个列表只有一个带圆角的框，行与行之间用分隔线隔开，
// 不再让每一行各自成为一张卡片
export function OrderList({ children }: { children: ReactNode }) {
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface shadow-card">
      {children}
    </ul>
  );
}

// My Enquiries 和 My Sales 共用的询盘行，放在 OrderList 里使用。
// 询盘期间车辆仍在售（Published），标题可以点进车辆详情页；
// 车辆卖出、被撤下或被删除后，详情页只对车主和 Admin 开放，所以这时标题不是链接，
// 避免买家点进去得到 "Car not found"。
export default function OrderRow({ order, perspective, actions }: OrderRowProps) {
  const counterpart =
    perspective === "buyer"
      ? `Seller: ${order.sellerUsername}`
      : `Buyer: ${order.buyerUsername}`;

  // 买家自己成交的询盘显示 Purchased，比 Sold 更直接；其余沿用默认的 Open / Sold / Closed
  const badgeLabel =
    perspective === "buyer" && order.status === "Completed" ? "Purchased" : undefined;

  return (
    <li className="flex items-center gap-4 p-4">
      <CarThumbnail
        src={order.carCoverImageUrl}
        alt={order.carTitle}
        className="h-16 w-20 shrink-0 rounded-md sm:h-20 sm:w-28"
      />

      {/* 左栏：车辆、交易对方和第一条消息 */}
      <div className="min-w-0 flex-1 space-y-1.5">
        <h3 className="card-title truncate">
          {order.carStatus === "Published" ? (
            <Link to={`/cars/${order.carId}`} className="hover:underline">
              {order.carTitle}
            </Link>
          ) : (
            order.carTitle
          )}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={order.status} label={badgeLabel} />
          <span className="text-xs text-text-secondary">{counterpart}</span>
        </div>
        {order.firstMessage && (
          <p className="line-clamp-2 text-sm text-text-secondary">
            &ldquo;{order.firstMessage}&rdquo;
          </p>
        )}
      </div>

      {/* 右栏：挂牌价、日期和操作，右对齐，占用行右侧的空间 */}
      <div className="flex shrink-0 flex-col items-end gap-1.5 text-right">
        <p className="price text-xl">{formatPrice(order.price)}</p>
        <p className="text-xs text-text-secondary">
          Enquired {formatDate(order.createdAt)}
        </p>
        {actions && <div className="mt-1 flex gap-2">{actions}</div>}
      </div>
    </li>
  );
}

// 加载中的占位：与 OrderRow 的缩略图、左右两栏位置一致，数据到达时布局不跳动
export function OrderRowSkeleton() {
  return (
    <li className="flex items-center gap-4 p-4" aria-hidden="true">
      <div className="h-16 w-20 shrink-0 rounded-md skeleton-shimmer sm:h-20 sm:w-28" />
      <div className="flex-1 space-y-2">
        <div className="h-4 w-1/2 rounded skeleton-shimmer" />
        <div className="h-4 w-32 rounded skeleton-shimmer" />
      </div>
      <div className="flex flex-col items-end gap-2">
        <div className="h-5 w-20 rounded skeleton-shimmer" />
        <div className="h-3 w-28 rounded skeleton-shimmer" />
      </div>
    </li>
  );
}
