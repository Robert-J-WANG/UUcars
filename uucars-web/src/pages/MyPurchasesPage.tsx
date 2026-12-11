import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ordersApi } from "@/api";
import { Button } from "@/components/ui/button";
import EmptyState from "@/components/EmptyState";
import OrderRow, { OrderRowSkeleton } from "@/components/OrderRow";
import Pagination from "@/components/Pagination";
import { ShoppingBag } from "lucide-react";

const PAGE_SIZE = 10;

export default function MyPurchasesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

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
        icon={<ShoppingBag className="h-8 w-8" />}
        title="No purchases yet"
        description="Cars you purchase will appear here."
        actionLabel="Browse cars"
        onAction={() => navigate("/")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} order{data.totalCount !== 1 ? "s" : ""}
      </p>

      <div className="space-y-3">
        {data.items.map((order) => (
          <OrderRow
            key={order.id}
            order={order}
            perspective="buyer"
            // 买家只能取消还在进行中的订单
            actions={
              order.status === "Pending" && (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-danger text-danger hover:bg-danger-light hover:text-danger"
                  onClick={() => cancelMutation.mutate(order.id)}
                  disabled={cancelMutation.isPending}
                >
                  Cancel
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
