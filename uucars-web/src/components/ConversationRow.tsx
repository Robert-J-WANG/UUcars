// src/components/ConversationRow.tsx
import type { MouseEvent } from "react";
import { Link } from "react-router-dom";
import type { Order } from "@/types";
import CarThumbnail from "@/components/CarThumbnail";
import StatusBadge from "@/components/StatusBadge";
import { formatShortRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";

interface ConversationRowProps {
  order: Order;
  // 当前登录用户的 Id：用来判断我在这个对话里是买家还是卖家，以及最新消息是不是我发的
  currentUserId: number | undefined;
  // 顶栏 Messages 下拉面板里使用紧凑的样式：小一点的缩略图，不显示角色和状态
  compact?: boolean;
  // 传入时，点击这一行不再跳转到对话页，而是调用它（顶栏下拉面板用它在右下角小窗里打开对话）。
  // 按住 Ctrl/Cmd/Shift 点击，或者用中键，仍然按普通链接处理，可以在新标签页里打开
  onOpen?: (conversationId: number) => void;
}

// 一个关于某辆车的对话，放在列表里使用（Messages 收件箱页和顶栏下拉面板共用）。
// 整行是一个链接，点击进入对话页。格式参照聊天类产品的消息列表：
//   第一行：对方的用户名 · 车辆标题
//   第二行：最新消息的预览（自己发的前面加 "You:"）和距今多久
//   有未读消息时，第一行加粗，右边显示一个圆点；具体条数只给读屏软件读
export default function ConversationRow({
  order,
  currentUserId,
  compact = false,
  onOpen,
}: ConversationRowProps) {
  const isBuying = order.buyerId === currentUserId;
  const counterpartName = isBuying ? order.sellerUsername : order.buyerUsername;
  const badgeLabel = isBuying && order.status === "Completed" ? "Purchased" : undefined;
  const hasUnread = order.unreadCount > 0;
  // 还没有消息的旧对话用创建时间
  const time = formatShortRelativeTime(order.lastMessageAt ?? order.createdAt);
  const sentByMe = order.lastMessageSenderId !== null && order.lastMessageSenderId === currentUserId;

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onOpen) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    onOpen(order.id);
  };

  return (
    <li>
      <Link
        to={`/messages/${order.id}`}
        onClick={handleClick}
        className={cn(
          "flex items-center transition-colors hover:bg-primary-light",
          compact ? "gap-3 px-4 py-2.5" : "gap-4 p-4",
        )}
      >
        <CarThumbnail
          src={order.carCoverImageUrl}
          alt=""
          className={cn(
            "shrink-0 rounded-md",
            compact ? "h-12 w-16" : "h-16 w-20 sm:h-20 sm:w-28",
          )}
        />

        <div className="min-w-0 flex-1 space-y-0.5">
          <p className={cn("truncate text-sm", hasUnread ? "font-semibold" : "font-medium")}>
            {counterpartName} · {order.carTitle}
          </p>
          <p
            className={cn(
              "flex items-center gap-1.5 text-sm",
              hasUnread ? "font-semibold text-text-primary" : "text-text-secondary",
            )}
          >
            {order.lastMessage && (
              <span className="truncate">
                {sentByMe ? "You: " : ""}
                {order.lastMessage}
              </span>
            )}
            <span className="shrink-0 text-xs text-text-secondary">· {time}</span>
          </p>
          {!compact && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <StatusBadge status={order.status} label={badgeLabel} />
              <span className="text-xs text-text-secondary">
                {isBuying ? "Buying" : "Selling"}
              </span>
            </div>
          )}
        </div>

        {hasUnread && (
          <span className="shrink-0">
            <span aria-hidden="true" className="block h-2.5 w-2.5 rounded-full bg-primary" />
            <span className="sr-only">{order.unreadCount} unread</span>
          </span>
        )}
      </Link>
    </li>
  );
}
