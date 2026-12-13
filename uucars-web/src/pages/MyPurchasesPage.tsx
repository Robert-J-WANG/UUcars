import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ordersApi } from "@/api";
import { Button } from "@/components/ui/button";
import EmptyState from "@/components/EmptyState";
import OrderRow, { OrderList, OrderRowSkeleton } from "@/components/OrderRow";
import Pagination from "@/components/Pagination";
import ReviewDialog from "@/components/ReviewDialog";
import type { Order } from "@/types";
import { ShoppingBag, Star } from "lucide-react";

const PAGE_SIZE = 10;

export default function MyPurchasesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");
  // 正在评价的订单：有值时显示评价弹窗，关闭时设回 null
  const [reviewOrder, setReviewOrder] = useState<Order | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["my-purchases", { page, pageSize: PAGE_SIZE }],
    queryFn: () => ordersApi.getMyPurchases(page, PAGE_SIZE),
  });

  const cancelMutation = useMutation({
    mutationFn: (orderId: number) => ordersApi.cancel(orderId),
    onSuccess: () => {
      toast.success("Order cancelled.");
      queryClient.invalidateQueries({ queryKey: ["my-purchases"] });
    },
    onError: (error) => toast.error(error.message),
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
        description="Cars you purchase will appear here."
        actionLabel="Browse cars"
        onAction={() => navigate("/cars")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} order{data.totalCount !== 1 ? "s" : ""}
      </p>

      <OrderList>
        {data.items.map((order) => (
          <OrderRow
            key={order.id}
            order={order}
            perspective="buyer"
            // 进行中的订单可以取消；已完成且还没评价的订单可以评价卖家
            actions={
              order.status === "Pending" ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-danger text-danger hover:bg-danger-light hover:text-danger"
                  onClick={() => cancelMutation.mutate(order.id)}
                  disabled={cancelMutation.isPending}
                >
                  Cancel
                </Button>
              ) : (
                order.status === "Completed" &&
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
