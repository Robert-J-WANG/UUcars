// src/components/ChatWindow.tsx
import { useQuery } from "@tanstack/react-query";
import { Maximize2, X } from "lucide-react";
import { useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { ordersApi } from "@/api";
import CarThumbnail from "@/components/CarThumbnail";
import ConversationThread from "@/components/ConversationThread";
import { useAuthStore } from "@/stores/authStore";
import { useChatStore } from "@/stores/chatStore";

// 小窗开着时每隔多少毫秒重新读取一次对话和消息。
// 暂时没有实时推送，对方的回复要靠定时读取才会出现
const REFRESH_MS = 15_000;

// 右下角的对话小窗：在任何页面点开一个对话，当前页面都原样保留。
// 只用来阅读和回复；关闭对话、确认成交这些影响车辆的操作留在完整的对话页，
// 顶部的"展开"按钮可以直接进入。窄屏放不下小窗，由 useOpenConversation 改为直接进入对话页
export default function ChatWindow() {
  const conversationId = useChatStore((state) => state.openConversationId);
  const closeChat = useChatStore((state) => state.close);
  const user = useAuthStore((state) => state.user);
  const location = useLocation();

  // 退出登录后关闭小窗，避免下一个登录的用户看到上一个用户的对话 Id
  useEffect(() => {
    if (!user) closeChat();
  }, [user, closeChat]);

  const { data: order, error } = useQuery({
    queryKey: ["conversation", conversationId],
    queryFn: () => ordersApi.getById(conversationId!),
    enabled: conversationId !== null && !!user,
    // 对话不存在或当前用户不是参与者时，重试不会有不同的结果，直接显示错误
    retry: false,
    refetchInterval: REFRESH_MS,
  });

  if (conversationId === null || !user) return null;

  const counterpart = order
    ? user.id === order.buyerId
      ? order.sellerUsername
      : order.buyerUsername
    : "";

  return (
    <section
      aria-label="Conversation"
      // hidden md:flex：窄屏不显示，即使窗口开着时又把浏览器缩小也不会遮住页面。
      // 宽度和顶栏的 Messages 下拉面板相同（w-96），right-4 和下拉面板的右边缘对齐
      className="fixed bottom-4 right-4 z-30 hidden h-[28rem] w-96 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border border-border-strong bg-surface shadow-lg md:flex"
    >
      {/* 顶部用中灰（border-strong），标题用全站统一的 card-title */}
      <header className="flex items-center gap-2 bg-border-strong px-3 py-2">
        {order && (
          <CarThumbnail
            src={order.carCoverImageUrl}
            alt=""
            className="h-9 w-12 shrink-0 rounded"
          />
        )}
        <div className="min-w-0 flex-1">
          {order ? (
            <>
              <p className="card-title truncate">{counterpart}</p>
              <p className="truncate text-xs text-text-primary">
                {order.carStatus === "Published" ? (
                  <Link to={`/cars/${order.carId}`} className="hover:underline">
                    {order.carTitle}
                  </Link>
                ) : (
                  order.carTitle
                )}
              </p>
            </>
          ) : (
            <p className="card-title">Conversation</p>
          )}
        </div>
        <Link
          to={`/messages/${conversationId}`}
          // 记下展开之前所在的页面，对话页的 Minimise 按钮据此回到这个页面
          state={{ from: location.pathname + location.search }}
          aria-label="Open full conversation"
          title="Open full conversation"
          className="flex h-8 w-8 items-center justify-center rounded-full text-text-primary transition-colors hover:bg-border"
        >
          <Maximize2 className="h-4 w-4" aria-hidden="true" />
        </Link>
        <button
          type="button"
          onClick={closeChat}
          aria-label="Close chat window"
          title="Close chat window"
          className="flex h-8 w-8 items-center justify-center rounded-full text-text-primary transition-colors hover:bg-border"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </header>

      {error ? (
        <p className="p-4 text-sm text-text-secondary">Conversation not found.</p>
      ) : !order ? (
        <p className="p-4 text-sm text-text-secondary">Loading...</p>
      ) : (
        // key：切换到另一个对话时重新创建，不把上一个对话没发出的草稿带过来
        <ConversationThread key={order.id} order={order} compact refreshMs={REFRESH_MS} />
      )}
    </section>
  );
}
