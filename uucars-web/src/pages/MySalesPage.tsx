import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ordersApi } from "@/api";
import { Button } from "@/components/ui/button";
import EmptyState from "@/components/EmptyState";
import OrderRow, { OrderRowSkeleton } from "@/components/OrderRow";
import Pagination from "@/components/Pagination";
import { TrendingUp } from "lucide-react";

const PAGE_SIZE = 10;

export default function MySalesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

  const { data, isLoading } = useQuery({
    queryKey: ["my-sales", { page, pageSize: PAGE_SIZE }],
    queryFn: () => ordersApi.getMySales(page, PAGE_SIZE),
  });

  const completeMutation = useMutation({
    mutationFn: (orderId: number) => ordersApi.complete(orderId),
    onSuccess: () => {
      toast.success("Order marked as completed.");
      queryClient.invalidateQueries({ queryKey: ["my-sales"] });
    },
    onError: (error) => toast.error(error.message),
  });

  if (isLoading) {
    return (
      <div className="space-y-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <OrderRowSkeleton key={i} />
        ))}
      </div>
    );
  }

  if (!data?.items.length) {
    return (
      <EmptyState
        icon={<TrendingUp className="h-8 w-8" />}
        title="No sales yet"
        description="When buyers purchase your cars, the orders will appear here."
        actionLabel="My listings"
        onAction={() => navigate("/profile/listings")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} sale{data.totalCount !== 1 ? "s" : ""}
      </p>

      <div className="space-y-3">
        {data.items.map((order) => (
          <OrderRow
            key={order.id}
            order={order}
            perspective="seller"
            // 卖家在交易完成后把进行中的订单标记为完成
            actions={
              order.status === "Pending" && (
                <Button
                  size="sm"
                  onClick={() => completeMutation.mutate(order.id)}
                  disabled={completeMutation.isPending}
                >
                  Mark Complete
                </Button>
              )
            }
          />
        ))}
      </div>

      <Pagination totalPages={data.totalPages} />
    </div>
  );
}
