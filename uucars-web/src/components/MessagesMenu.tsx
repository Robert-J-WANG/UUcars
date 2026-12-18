// src/components/MessagesMenu.tsx
import { useQuery } from "@tanstack/react-query";
import { MessageSquare } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ordersApi } from "@/api";
import ConversationRow from "@/components/ConversationRow";
import { useOpenConversation } from "@/hooks/useOpenConversation";
import { useAuthStore } from "@/stores/authStore";

// 下拉面板里最多显示最近的几个对话，更多的去完整的 Messages 页
const MENU_SIZE = 8;

// 顶栏的 Messages 图标：显示我还没读的消息总数，点开是最近对话的小列表，底部可以进入完整的 Messages 页。
// 点列表里的一个对话，在右下角的小窗里打开，当前页面保留（见 ChatWindow）。
// 和铃铛分工不同：铃铛是系统通知（审核结果、对话被关闭、成交确认等），这里是买卖双方的对话。
// 小屏幕上没有地方放浮层，图标直接是进入 Messages 页的链接。
// 暂时没有实时推送：未读总数在重新加载页面、读完一个对话（标记已读）之后刷新；
// 对方新发来的消息，要等到数据过期后重新聚焦页面或重新加载才会反映在红标上
export default function MessagesMenu() {
  const user = useAuthStore((state) => state.user);
  const openConversation = useOpenConversation();
  const [isOpen, setIsOpen] = useState(false);

  // 红标：未读消息总数。未登录时不请求
  const { data: unreadTotal = 0 } = useQuery({
    queryKey: ["unread-count", user?.id],
    queryFn: () => ordersApi.getUnreadCount(),
    enabled: !!user,
    retry: false, // 红标拉取失败不影响主流程，无需反复重试
  });

  // 面板里的列表：和 Messages 页用同一个接口的第一页，只在面板打开时才请求
  const { data, isLoading } = useQuery({
    queryKey: ["my-conversations", { role: "all", page: 1, pageSize: MENU_SIZE }],
    queryFn: () => ordersApi.getMyConversations("all", 1, MENU_SIZE),
    enabled: !!user && isOpen,
  });

  // 面板打开时按 Esc 关闭
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen]);

  const label = unreadTotal > 0 ? `Messages (${unreadTotal} unread)` : "Messages";
  const badge = unreadTotal > 99 ? "99+" : String(unreadTotal);
  const iconClass =
    "relative flex h-9 w-9 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-primary-light hover:text-primary";
  const badgeClass =
    "absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-bold leading-4 text-white";

  return (
    <>
      {/* 小屏幕：直接进入完整的 Messages 页 */}
      <Link to="/messages" className={`${iconClass} md:hidden`} aria-label={label}>
        <MessageSquare className="h-5 w-5" />
        {unreadTotal > 0 && <span className={badgeClass}>{badge}</span>}
      </Link>

      {/* 大屏幕：点开是最近对话的小列表。
          这个容器不加 relative：面板的定位基准是 sticky 的导航栏（整行宽度），
          right-4 和右下角对话小窗的 right-4 在同一条竖线上，两个窗口的右边缘对齐 */}
      <div className="hidden md:block">
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          className={iconClass}
          aria-label={label}
          aria-expanded={isOpen}
        >
          <MessageSquare className="h-5 w-5" />
          {unreadTotal > 0 && <span className={badgeClass}>{badge}</span>}
        </button>

        {isOpen && (
          <>
            {/* 点击面板外面关闭 */}
            <div className="fixed inset-0 z-10" onClick={() => setIsOpen(false)} />

            {/* 宽度和对话小窗相同（w-96）；顶部用中灰（border-strong），标题用全站统一的 card-title */}
            <div className="absolute right-4 top-full z-20 mt-2 w-96 max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-border-strong bg-surface shadow-lg">
              <div className="flex items-center justify-between bg-border-strong px-4 py-3">
                <span className="card-title">Messages</span>
                <Link
                  to="/messages"
                  onClick={() => setIsOpen(false)}
                  className="text-xs text-text-primary hover:underline"
                >
                  See all in Messages
                </Link>
              </div>

              <div className="max-h-96 overflow-y-auto">
                {isLoading ? (
                  <p className="px-4 py-6 text-center text-sm text-text-muted">Loading...</p>
                ) : !data?.items.length ? (
                  <p className="px-4 py-6 text-center text-sm text-text-muted">No messages yet</p>
                ) : (
                  <ul className="divide-y divide-border">
                    {data.items.map((order) => (
                      <ConversationRow
                        key={order.id}
                        order={order}
                        currentUserId={user?.id}
                        compact
                        onOpen={(conversationId) => {
                          setIsOpen(false);
                          openConversation(conversationId);
                        }}
                      />
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}
