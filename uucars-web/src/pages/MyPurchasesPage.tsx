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
import { MessageSquare, Star } from "lucide-react";

const PAGE_SIZE = 10;

// 买家视角的询盘列表（路径仍是 /profile/purchases，界面上叫 My Enquiries）：
// 未关闭的询盘可以撤回；卖家确认成交后，买家可以评价卖家
export default function MyPurchasesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");
  // 正在评价的询盘：有值时显示评价弹窗，关闭时设回 null
  const [reviewOrder, setReviewOrder] = useState<Order | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["my-purchases", { page, pageSize: PAGE_SIZE }],
    queryFn: () => ordersApi.getMyPurchases(page, PAGE_SIZE),
  });

  const withdrawMutation = useMutation({
    mutationFn: (orderId: number) => ordersApi.cancel(orderId),
    onSuccess: () => {
      toast.success("Enquiry withdrawn.");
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
        icon={<MessageSquare className="h-8 w-8" />}
        title="No enquiries yet"
        description="Cars you contact sellers about will appear here."
        actionLabel="Browse cars"
        onAction={() => navigate("/cars")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} enquir{data.totalCount !== 1 ? "ies" : "y"}
      </p>

      <OrderList>
        {data.items.map((order) => (
          <OrderRow
            key={order.id}
            order={order}
            perspective="buyer"
            // 未关闭的询盘可以撤回；卖家确认成交且还没评价的，可以评价卖家
            actions={
              order.status === "Pending" ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-danger text-danger hover:bg-danger-light hover:text-danger"
                  onClick={() => withdrawMutation.mutate(order.id)}
                  disabled={withdrawMutation.isPending}
                >
                  Withdraw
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
