import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, MessageSquare } from "lucide-react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ordersApi } from "@/api";
import ConversationRow from "@/components/ConversationRow";
import EmptyState from "@/components/EmptyState";
import { OrderList, OrderRowSkeleton } from "@/components/OrderRow";
import Pagination from "@/components/Pagination";
import { Button } from "@/components/ui/button";
import { useAuthStore } from "@/stores/authStore";
import type { ConversationRole } from "@/types";

const PAGE_SIZE = 10;

const ROLE_FILTERS: { value: ConversationRole; label: string }[] = [
  { value: "all", label: "All" },
  { value: "buying", label: "Buying" },
  { value: "selling", label: "Selling" },
];

// 地址里的 role 参数只接受三个值，其余按 all 处理
function parseRole(value: string | null): ConversationRole {
  return value === "buying" || value === "selling" ? value : "all";
}

// Messages 收件箱（路径 /messages）：我参与的全部对话，不分买家和卖家，按最近一条消息的时间排序。
// 顶栏 Messages 图标下拉列表底部的 "See all" 和窄屏上的图标都进入这里。
// 买卖双方的沟通、关闭对话和确认成交都在对话页里完成，这里只负责找到对话
export default function MessagesPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const user = useAuthStore((state) => state.user);
  const [searchParams, setSearchParams] = useSearchParams();
  const role = parseRole(searchParams.get("role"));
  const page = Number(searchParams.get("page") ?? "1");

  const { data, isLoading } = useQuery({
    queryKey: ["my-conversations", { role, page, pageSize: PAGE_SIZE }],
    queryFn: () => ordersApi.getMyConversations(role, page, PAGE_SIZE),
  });

  // 是否能返回上一页：直接打开链接时，React Router 给第一个页面的 key 是 "default"，
  // 这时没有站内的上一页，改为回到车辆列表页（和车辆详情页、卖家主页的做法一致）
  const canGoBack = location.key !== "default";

  // 切换筛选时回到第 1 页：把 page 参数去掉，role 为 all 时也不留在地址里
  const selectRole = (next: ConversationRole) => {
    setSearchParams(next === "all" ? {} : { role: next });
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {canGoBack ? (
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="inline-flex items-center gap-1 text-sm text-text-secondary hover:text-text-primary"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back
        </button>
      ) : (
        <Link
          to="/cars"
          className="inline-flex items-center gap-1 text-sm text-text-secondary hover:text-text-primary"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Browse cars
        </Link>
      )}

      <h1 className="page-title">Messages</h1>

      {/* 筛选：三个按钮是一组，aria-pressed 告诉读屏软件哪一个被选中 */}
      <div role="group" aria-label="Filter conversations" className="flex gap-2">
        {ROLE_FILTERS.map((filter) => (
          <Button
            key={filter.value}
            size="sm"
            variant={role === filter.value ? "default" : "outline"}
            aria-pressed={role === filter.value}
            onClick={() => selectRole(filter.value)}
          >
            {filter.label}
          </Button>
        ))}
      </div>

      {isLoading ? (
        <OrderList>
          {Array.from({ length: 4 }).map((_, i) => (
            <OrderRowSkeleton key={i} />
          ))}
        </OrderList>
      ) : !data?.items.length ? (
        <EmptyState
          icon={<MessageSquare className="h-8 w-8" />}
          title={role === "all" ? "No messages yet" : "No conversations here"}
          description={
            role === "selling"
              ? "When buyers message you about your cars, the conversations will appear here."
              : "Message a seller from a car page and the conversation will appear here."
          }
          actionLabel="Browse cars"
          onAction={() => navigate("/cars")}
        />
      ) : (
        <>
          <p className="text-sm text-text-secondary">
            {data.totalCount} conversation{data.totalCount !== 1 ? "s" : ""}
          </p>

          <OrderList>
            {data.items.map((order) => (
              <ConversationRow key={order.id} order={order} currentUserId={user?.id} />
            ))}
          </OrderList>

          <Pagination totalPages={data.totalPages} />
        </>
      )}
    </div>
  );
}
