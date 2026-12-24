import * as signalR from "@microsoft/signalr";
import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { notificationApi } from "@/api";
import { Bell } from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/authStore";
import type { Notification } from "@/types";
import { useNavigate } from "react-router-dom";

// 辅助函数，用于生成一个根据`userId`动态变化的query key
const notificationKeys = {
  unread: (userId: number | undefined) =>
    ["notifications", "unread", userId] as const,
};

// 辅助函数, 根据通知类型决定点击后跳转到哪里
function getNotificationUrl(notification: Notification): string {
  switch (notification.type) {
    case "CarApproved":
      return `/cars/${notification.relatedId}`;
    // 被拒绝或被下架的车回到草稿，卖家去编辑页按原因修改
    case "CarRejected":
    case "ListingTakenDown":
      return `/cars/${notification.relatedId}/edit`;
    // 对话相关的通知：relatedId 是对话（订单）的 Id，直接进入这个对话页。
    // 卖家收到新消息、买家关闭了对话；买家收到对话被关闭、车辆被撤回、卖家确认把车卖给你
    case "NewOrder":
    case "OrderCancelled":
    case "ConversationClosed":
    case "ListingWithdrawn":
    case "SaleConfirmed":
      return `/messages/${notification.relatedId}`;
    default:
      return "/";
  }
}

export default function NotificationBell() {
  const queryClient = useQueryClient();
  // 当前用户的id
  const userId = useAuthStore((state) => state.user?.id);
  const [isOpen, setIsOpen] = useState(false);
  // 当前标签页是否正在显示。切到别的标签页或最小化窗口时为 false
  const [isPageVisible, setIsPageVisible] = useState(!document.hidden);
  const navigate = useNavigate();

  // 1. 获取未读消息列表（自动托管 loading / error / data 状态）
  const { data: notifications = [] } = useQuery({
    queryKey: notificationKeys.unread(userId),
    queryFn: () => notificationApi.getAll(),
    retry: false, // 通知拉取失败不影响主流程，无需反复重试
  });

  // 派生状态：不需要额外的 unreadCount State，直接算就行，效率更高！
  const unreadCount = notifications.length;

  // 2. 标记单条已读 Mutation
  const readMutation = useMutation({
    mutationFn: (id: number) => notificationApi.read(id),
    onSuccess: () => {
      // 操作成功后统一作废 key，让 TanStack Query 重新同步后台数据
      queryClient.invalidateQueries({
        queryKey: notificationKeys.unread(userId),
      });
    },
    onError: (error) => toast.error(error.message),
  });

  // 3. 全部标记已读 Mutation
  const readAllMutation = useMutation({
    mutationFn: () => notificationApi.readAll(),
    onSuccess: () => {
      toast.success("All notifications marked as read.");
      queryClient.invalidateQueries({
        queryKey: notificationKeys.unread(userId),
      });
    },
    onError: (error) => toast.error(error.message),
  });

  // 4. 记录标签页是否可见，供下面的 SignalR 连接使用
  useEffect(() => {
    const handleVisibilityChange = () => setIsPageVisible(!document.hidden);

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, []);

  // 5. SignalR 监听逻辑（只在标签页可见时保持连接）
  // 连接只要存在，后端就不会休眠，数据库也会一直消耗免费额度，
  // 所以标签页切到后台时断开，切回来时重新建立
  useEffect(() => {
    if (userId === undefined || !isPageVisible) return;

    /*
     * queryKey 定义在 Effect 内部，不需要放进依赖数组。
     * userId 改变时，Effect 会重新执行并生成新用户的 Query Key。
     */
    const queryKey = notificationKeys.unread(userId);
    const connection = new signalR.HubConnectionBuilder()
      .withUrl(`${import.meta.env.VITE_API_BASE_URL}/hubs/notification`, {
        // 告诉 SignalR 建立连接时带上 Token
        accessTokenFactory: () => useAuthStore.getState().accessToken ?? "",
      })
      .withAutomaticReconnect()
      .build();

    // 收到实时消息时，让 query 缓存失效，自动拉取最新的通知列表
    connection.on("ReceiveNotification", () => {
      queryClient.invalidateQueries({ queryKey: queryKey });
      // 弹出 Toast 提示
      toast.info("You have received a new notification!", {
        duration: 5000,
      });
    });

    // 请求还没回来时标签页可能又切到后台，这时不能再建立连接
    let isCancelled = false;

    const connect = async () => {
      // 先拉取一次通知，再建立连接：
      // 1. 补上标签页在后台期间错过的通知
      // 2. 离开太久时 Access Token 已过期，这个请求会通过 Axios 拦截器换到新 Token，
      //    SignalR 自己不会刷新 Token
      // cancelRefetch: false 表示已有相同请求在进行时直接等它，不重复发送
      await queryClient.invalidateQueries(
        { queryKey: queryKey },
        { cancelRefetch: false },
      );
      if (isCancelled) return;
      await connection.start();
    };

    connect().catch((err) => console.error(err));

    return () => {
      isCancelled = true;
      connection.stop();
    };
  }, [queryClient, userId, isPageVisible]);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        className="relative flex h-9 w-9 items-center justify-center rounded-full transition-colors text-text-secondary"
        aria-label={`Notifications (${unreadCount} unread)`}
      >
        <Bell className="h-5 w-5" />
        {unreadCount > 0 && (
          <span
            className="absolute -right-0.5 -top-0.5 flex h-4 w-4 items-center
                       justify-center rounded-full text-[10px] font-bold text-white bg-danger"
          >
            {unreadCount}
          </span>
        )}
      </button>

      {isOpen && (
        <>
          <div
            className="fixed inset-0 z-10"
            onClick={() => setIsOpen(false)}
          />

          <div className="absolute right-0 top-10 z-20 w-80 rounded-lg border shadow-lg bg-warning-light border-border">
            <div className="flex items-center justify-between border-b px-4 py-3 border-border">
              <span className="text-sm font-semibold text-text-primary">
                Notifications
              </span>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => readAllMutation.mutate()}
                  className="text-xs text-primary"
                >
                  Mark all as read
                </button>
              )}
            </div>

            <div className="max-h-80 overflow-y-auto">
              {notifications.length === 0 ? (
                <p className="px-4 py-6 text-center text-sm text-text-muted">
                  No unread notifications
                </p>
              ) : (
                notifications.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      readMutation.mutate(n.id);
                      setIsOpen(false);
                      navigate(getNotificationUrl(n));
                    }}
                    className="w-full border-b px-4 py-3 text-left transition-colors last:border-b-0 border-border bg-transparent"
                  >
                    <p className="text-sm text-text-primary">{n.message}</p>
                    <p className="mt-0.5 text-xs text-text-muted">
                      {new Date(n.createdAt).toLocaleDateString()}
                    </p>
                  </button>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
