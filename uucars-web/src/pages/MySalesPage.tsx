import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ordersApi } from "@/api";
import EmptyState from "@/components/EmptyState";
import OrderRow, { OrderList, OrderRowSkeleton } from "@/components/OrderRow";
import Pagination from "@/components/Pagination";
import { TrendingUp } from "lucide-react";

const PAGE_SIZE = 10;

// 我的销售：我卖出的车，只展示已完成的交易（路径 /profile/sales），只读。
// 对话、关闭和确认成交都在 Messages 里
export default function MySalesPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

  const { data, isLoading } = useQuery({
    queryKey: ["my-sales", { page, pageSize: PAGE_SIZE }],
    queryFn: () => ordersApi.getMySales(page, PAGE_SIZE),
  });

  if (isLoading) {
    return (
      <OrderList>
        {Array.from({ length: 4 }).map((_, i) => (
          <OrderRowSkeleton key={i} />
        ))}
      </OrderList>
    );
  }

  if (!data?.items.length) {
    return (
      <EmptyState
        icon={<TrendingUp className="h-8 w-8" />}
        title="No sales yet"
        description="Cars you sell will appear here once you confirm a sale in Messages."
        actionLabel="Open messages"
        onAction={() => navigate("/messages")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} sale{data.totalCount !== 1 ? "s" : ""}
      </p>

      <OrderList>
        {data.items.map((order) => (
          <OrderRow key={order.id} order={order} perspective="seller" />
        ))}
      </OrderList>

      <Pagination totalPages={data.totalPages} />
    </div>
  );
}
