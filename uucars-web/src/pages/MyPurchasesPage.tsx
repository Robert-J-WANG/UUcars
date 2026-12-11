import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { ordersApi } from "@/api";
import { Button } from "@/components/ui/button";
import EmptyState from "@/components/EmptyState";
import { ShoppingBag } from "lucide-react";

const PAGE_SIZE = 10;

const ORDER_STATUS: Record<
  string,
  { className: string; label: string }
> = {
  Pending: {
    className: "text-warning bg-warning-light",
    label: "Pending",
  },
  Completed: {
    className: "text-success bg-success-light",
    label: "Completed",
  },
  Cancelled: {
    className: "text-text-muted bg-border",
    label: "Cancelled",
  },
};

function OrderStatusBadge({ status }: { status: string }) {
  const cfg = ORDER_STATUS[status] ?? ORDER_STATUS.Pending;
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${cfg.className}`}
    >
      {cfg.label}
    </span>
  );
}

export default function MyPurchasesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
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
          <div
            key={i}
            className="h-24 animate-pulse rounded-lg bg-border"
          />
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
      <p className="text-sm text-text-muted">
        {data.totalCount} order{data.totalCount !== 1 ? "s" : ""}
      </p>

      <div className="space-y-3">
        {data.items.map((order) => (
          <div
            key={order.id}
            className="flex items-center justify-between rounded-lg border p-4 bg-surface border-border shadow-card"
          >
            <div className="space-y-1 flex-1 min-w-0 pr-4">
              <div className="flex items-center gap-2">
                <p
                  className="font-medium text-sm truncate text-text-primary"
                >
                  {order.carTitle}
                </p>
                <OrderStatusBadge status={order.status} />
              </div>
              <p
                className="text-lg font-bold text-accent"
              >
                ${order.price.toLocaleString()}
              </p>
              <p
                className="text-xs text-text-muted"
              >
                Seller: {order.sellerUsername}
              </p>
            </div>

            {order.status === "Pending" && (
              <Button
                variant="outline"
                size="sm"
                className="shrink-0 text-danger border-danger hover:bg-danger-light"
                onClick={() => cancelMutation.mutate(order.id)}
                disabled={cancelMutation.isPending}
              >
                Cancel
              </Button>
            )}
          </div>
        ))}
      </div>

      {data.totalPages > 1 && (
        <div className="flex items-center justify-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setSearchParams({ page: String(page - 1) })}
            disabled={page === 1}
          >
            ← Prev
          </Button>
          <span
            className="text-sm text-text-secondary"
          >
            {page} / {data.totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setSearchParams({ page: String(page + 1) })}
            disabled={page === data.totalPages}
          >
            Next →
          </Button>
        </div>
      )}
    </div>
  );
}
