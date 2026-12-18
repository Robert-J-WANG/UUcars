import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ordersApi } from "@/api";
import { Button } from "@/components/ui/button";
import EmptyState from "@/components/EmptyState";
import OrderRow, { OrderList, OrderRowSkeleton } from "@/components/OrderRow";
import Pagination from "@/components/Pagination";
import ReviewDialog from "@/components/ReviewDialog";
import type { Order } from "@/types";
import { ShoppingBag, Star } from "lucide-react";

const PAGE_SIZE = 10;

// 我的购买：我买到的车，只展示已完成的交易（路径 /profile/purchases）。
// 这里不做沟通和成交相关的操作，它们都在 Messages 里；唯一的操作是评价卖家，
// 因为评价绑定在已完成的购买上
export default function MyPurchasesPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");
  // 正在评价的订单：有值时显示评价弹窗，关闭时设回 null
  const [reviewOrder, setReviewOrder] = useState<Order | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["my-purchases", { page, pageSize: PAGE_SIZE }],
    queryFn: () => ordersApi.getMyPurchases(page, PAGE_SIZE),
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
        icon={<ShoppingBag className="h-8 w-8" />}
        title="No purchases yet"
        description="Cars you buy will appear here once the seller confirms the sale."
        actionLabel="Browse cars"
        onAction={() => navigate("/cars")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} purchase{data.totalCount !== 1 ? "s" : ""}
      </p>

      <OrderList>
        {data.items.map((order) => (
          <OrderRow
            key={order.id}
            order={order}
            perspective="buyer"
            // 还没评价的成交，可以评价卖家
            actions={
              !order.hasReview && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5"
                  onClick={() => setReviewOrder(order)}
                >
                  <Star className="h-3.5 w-3.5" aria-hidden="true" />
                  Review seller
                </Button>
              )
            }
          />
        ))}
      </OrderList>

      <Pagination totalPages={data.totalPages} />

      {reviewOrder && (
        <ReviewDialog order={reviewOrder} onClose={() => setReviewOrder(null)} />
      )}
    </div>
  );
}
