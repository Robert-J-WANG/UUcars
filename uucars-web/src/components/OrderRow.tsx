// src/components/OrderRow.tsx
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { MessageSquare } from "lucide-react";
import type { Order } from "@/types";
import CarThumbnail from "@/components/CarThumbnail";
import StatusBadge from "@/components/StatusBadge";
import { formatDate, formatPrice } from "@/lib/format";

interface OrderRowProps {
  order: Order;
  // 同一笔成交，买家要看卖家是谁，卖家要看买家是谁；其余内容完全相同
  perspective: "buyer" | "seller";
  // 各页面自己的操作按钮，例如买家的 Review seller
  actions?: ReactNode;
}

// 列表的外框：整个列表只有一个带圆角的框，行与行之间用分隔线隔开，
// 不再让每一行各自成为一张卡片。My Purchases、My Sales 和 Messages 收件箱共用
export function OrderList({ children }: { children: ReactNode }) {
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface shadow-card">
      {children}
    </ul>
  );
}

// My Purchases 和 My Sales 共用的成交记录行，放在 OrderList 里使用。
// 这两个页面只展示已完成的交易：车辆已经卖出，详情页只对车主和 Admin 开放，所以标题不是链接；
// 想回看当时的聊天记录，可以通过 Conversation 链接进入对话页
export default function OrderRow({ order, perspective, actions }: OrderRowProps) {
  const counterpart =
    perspective === "buyer"
      ? `Seller: ${order.sellerUsername}`
      : `Buyer: ${order.buyerUsername}`;

  // 买家看到 Purchased，卖家看到 Sold
  const badgeLabel = perspective === "buyer" ? "Purchased" : undefined;

  return (
    <li className="flex items-center gap-4 p-4">
      <CarThumbnail
        src={order.carCoverImageUrl}
        alt={order.carTitle}
        className="h-16 w-20 shrink-0 rounded-md sm:h-20 sm:w-28"
      />

      {/* 左栏：车辆、交易对方和对话入口 */}
      <div className="min-w-0 flex-1 space-y-1.5">
        <h3 className="card-title truncate">{order.carTitle}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={order.status} label={badgeLabel} />
          <span className="text-xs text-text-secondary">{counterpart}</span>
        </div>
        <Link
          to={`/messages/${order.id}`}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
        >
          <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
          Conversation
        </Link>
      </div>

      {/* 右栏：成交价、成交日期和操作，右对齐，占用行右侧的空间 */}
      <div className="flex shrink-0 flex-col items-end gap-1.5 text-right">
        <p className="price text-xl">{formatPrice(order.price)}</p>
        <p className="text-xs text-text-secondary">
          Completed {formatDate(order.updatedAt)}
        </p>
        {actions && <div className="mt-1 flex gap-2">{actions}</div>}
      </div>
    </li>
  );
}

// 加载中的占位：与列表行的缩略图、左右两栏位置一致，数据到达时布局不跳动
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
