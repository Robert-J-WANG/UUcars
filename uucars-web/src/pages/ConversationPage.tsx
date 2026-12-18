// src/pages/ConversationPage.tsx
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Minimize2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { ordersApi } from "@/api";
import CarThumbnail from "@/components/CarThumbnail";
import ConversationThread from "@/components/ConversationThread";
import LoadingState from "@/components/LoadingState";
import StatusBadge from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatPrice } from "@/lib/format";
import { useAuthStore } from "@/stores/authStore";
import { useChatStore } from "@/stores/chatStore";

// 买家和卖家在同一辆车上的对话（路径 /messages/:id）。
// 页面分两部分：上面是对话的概况（车辆、对方、状态）和操作，下面是消息和输入框（ConversationThread，
// 右下角的小窗也用它）。关闭对话和确认成交只在这个页面里操作。
// 新消息通过 TanStack Query 刷新：发送后、重新聚焦窗口时会重新读取，
// 暂时没有实时推送，所以对方的新消息要等到重新读取才会出现。
export default function ConversationPage() {
  const { id } = useParams();
  const orderId = Number(id);
  const user = useAuthStore((state) => state.user);
  const openChat = useChatStore((state) => state.open);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  // 从小窗展开进入时，路由状态里记着展开之前所在的页面（见 ChatWindow）
  const from = (location.state as { from?: string } | null)?.from;
  // 正在确认的操作：有值时显示确认弹窗，关闭时设回 null
  const [pendingAction, setPendingAction] = useState<"close" | "sell" | null>(null);

  /* ── 对话概况：同时完成"是否是参与者"的检查 ── */
  const {
    data: order,
    isLoading: isOrderLoading,
    error: orderError,
  } = useQuery({
    queryKey: ["conversation", orderId],
    queryFn: () => ordersApi.getById(orderId),
    enabled: !isNaN(orderId),
    // 对话不存在或当前用户不是参与者（404、403）时，重试不会有不同的结果，
    // 全局默认会再重试一次，这里关掉，直接显示 "Conversation not found."
    retry: false,
  });

  // 在完整的对话页里打开同一个对话时，关闭右下角的小窗，避免同一个对话显示两份
  useEffect(() => {
    const chat = useChatStore.getState();
    if (chat.openConversationId === orderId) chat.close();
  }, [orderId]);

  /* ── 关闭对话：买家和卖家各自调用自己的接口，界面上是同一个按钮 ── */
  const closeMutation = useMutation({
    mutationFn: () =>
      user?.id === order?.buyerId ? ordersApi.cancel(orderId) : ordersApi.close(orderId),
    onSuccess: () => {
      toast.success("Conversation closed.");
      setPendingAction(null);
      queryClient.invalidateQueries({ queryKey: ["conversation", orderId] });
      queryClient.invalidateQueries({ queryKey: ["my-conversations"] });
      // 车辆详情页上的 "View conversation" 按钮要变回 "Contact seller"
      queryClient.invalidateQueries({ queryKey: ["open-conversation"] });
    },
    onError: (error) => {
      setPendingAction(null);
      toast.error(error.message);
    },
  });

  /* ── 确认成交（只有卖家）：车辆变为已售，同一辆车的其他对话自动关闭 ── */
  const sellMutation = useMutation({
    mutationFn: () => ordersApi.complete(orderId),
    onSuccess: () => {
      toast.success("Sale confirmed. The car is now marked as sold.");
      setPendingAction(null);
      queryClient.invalidateQueries({ queryKey: ["conversation", orderId] });
      queryClient.invalidateQueries({ queryKey: ["my-conversations"] });
      queryClient.invalidateQueries({ queryKey: ["my-sales"] });
      queryClient.invalidateQueries({ queryKey: ["my-purchases"] });
      queryClient.invalidateQueries({ queryKey: ["my-listings"] });
      queryClient.invalidateQueries({ queryKey: ["cars"] });
      // 车辆详情页缓存的状态也过期了
      queryClient.invalidateQueries({ queryKey: ["car"] });
      queryClient.invalidateQueries({ queryKey: ["open-conversation"] });
    },
    onError: (error) => {
      setPendingAction(null);
      toast.error(error.message);
    },
  });

  if (isOrderLoading) return <LoadingState />;
  if (orderError || !order) {
    return (
      <div className="space-y-4 p-8">
        <p>Conversation not found.</p>
        <Link to="/messages" className="text-primary hover:underline">
          Back to messages
        </Link>
      </div>
    );
  }

  const isBuyer = user?.id === order.buyerId;
  const isSeller = user?.id === order.sellerId;
  const counterpart = isBuyer
    ? `Seller: ${order.sellerUsername}`
    : `Buyer: ${order.buyerUsername}`;
  const badgeLabel = isBuyer && order.status === "Completed" ? "Purchased" : undefined;
  // 只有进行中（Pending）的对话可以关闭或确认成交
  const isOpen = order.status === "Pending";

  // 收回右下角的小窗：打开这个对话的小窗，并回到展开之前的页面；
  // 不是从小窗展开进入的（收件箱、通知、直接打开链接），没有"之前的页面"，回到收件箱。
  // 不用浏览器的后退：直接打开链接进入时，后退可能离开本站
  const minimise = () => {
    openChat(orderId);
    navigate(from ?? "/messages");
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div className="flex items-center justify-between gap-3">
        <Link
          to="/messages"
          className="inline-flex items-center gap-1.5 text-sm text-text-secondary hover:text-text-primary"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Messages
        </Link>
        {/* 窄屏没有小窗，不显示 */}
        <Button
          variant="outline"
          size="sm"
          className="hidden gap-1.5 md:inline-flex"
          onClick={minimise}
        >
          <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
          Minimise
        </Button>
      </div>

      {/* ── 对话概况和操作 ── */}
      <div className="space-y-4 rounded-lg border border-border bg-surface p-4 shadow-card">
        <div className="flex items-center gap-4">
          <CarThumbnail
            src={order.carCoverImageUrl}
            alt={order.carTitle}
            className="h-16 w-20 shrink-0 rounded-md sm:h-20 sm:w-28"
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <h1 className="card-title truncate">
              {order.carStatus === "Published" ? (
                <Link to={`/cars/${order.carId}`} className="hover:underline">
                  {order.carTitle}
                </Link>
              ) : (
                order.carTitle
              )}
            </h1>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={order.status} label={badgeLabel} />
              <span className="text-xs text-text-secondary">{counterpart}</span>
            </div>
          </div>
          <p className="price shrink-0 text-xl">{formatPrice(order.price)}</p>
        </div>

        {isOpen && (
          <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
            <Button variant="outline" size="sm" onClick={() => setPendingAction("close")}>
              Close conversation
            </Button>
            {isSeller && (
              <Button size="sm" onClick={() => setPendingAction("sell")}>
                Sell to this buyer
              </Button>
            )}
          </div>
        )}
      </div>

      {/* ── 消息和输入框（已关闭的对话只读，由 ConversationThread 处理） ── */}
      <ConversationThread order={order} />

      {/* ── 确认弹窗：关闭对话和确认成交都不能撤销，所以先让用户确认 ── */}
      {pendingAction && (
        <Dialog open onOpenChange={(open) => !open && setPendingAction(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {pendingAction === "sell"
                  ? `Sell to ${order.buyerUsername}?`
                  : "Close this conversation?"}
              </DialogTitle>
              <DialogDescription>
                {pendingAction === "sell" ? (
                  <>
                    <span className="font-semibold">{order.carTitle}</span> will be
                    marked as sold and removed from the listings, and every other
                    open conversation about this car will be closed. This cannot be
                    undone.
                  </>
                ) : (
                  <>
                    No new messages can be sent in this conversation after it is
                    closed. You can still read it. This cannot be undone.
                  </>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setPendingAction(null)}
                disabled={closeMutation.isPending || sellMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="accent"
                onClick={() =>
                  pendingAction === "sell" ? sellMutation.mutate() : closeMutation.mutate()
                }
                disabled={closeMutation.isPending || sellMutation.isPending}
              >
                {pendingAction === "sell" ? "Confirm sale" : "Close conversation"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
