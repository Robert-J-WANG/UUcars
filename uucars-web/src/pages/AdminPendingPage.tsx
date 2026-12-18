import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { adminApi } from "@/api";
import { Button } from "@/components/ui/button";
import EmptyState from "@/components/EmptyState";
import ReasonDialog from "@/components/ReasonDialog";
import { CheckCircle, ExternalLink } from "lucide-react";
import { formatMileage, formatPrice } from "@/lib/format";
import { Link } from "react-router-dom";
import type { Car } from "@/types";

export default function AdminPendingPage() {
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState<Car | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["admin-pending"],
    queryFn: () => adminApi.getPendingCars(),
  });

  const approveMutation = useMutation({
    mutationFn: (carId: number) => adminApi.approve(carId),
    onSuccess: () => {
      toast.success("Car approved and published!");
      queryClient.invalidateQueries({ queryKey: ["admin-pending"] });
      queryClient.invalidateQueries({ queryKey: ["cars"] });
    },
    onError: (error) => toast.error(error.message),
  });

  const rejectMutation = useMutation({
    mutationFn: ({ carId, reason }: { carId: number; reason: string }) =>
      adminApi.reject(carId, reason),
    onSuccess: () => {
      toast.success("Car returned to seller for revision.");
      setRejecting(null);
      queryClient.invalidateQueries({ queryKey: ["admin-pending"] });
      queryClient.invalidateQueries({ queryKey: ["admin-cars"] });
    },
    // 出错时保留对话框和已写的原因
    onError: (error) => toast.error(error.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (carId: number) => adminApi.deleteCar(carId),
    onSuccess: () => {
      toast.success("Car removed.");
      queryClient.invalidateQueries({ queryKey: ["admin-pending"] });
    },
    onError: (error) => toast.error(error.message),
  });

  if (isLoading) {
    return (
      <div className="space-y-3">
        {Array.from({ length: 5 }).map((_, i) => (
          <div
            key={i}
            className="h-20 animate-pulse rounded-lg bg-border"
          />
        ))}
      </div>
    );
  }

  if (!data?.items.length) {
    return (
      <EmptyState
        icon={<CheckCircle className="h-8 w-8" />}
        title="All caught up!"
        description="No cars are waiting for review right now."
      />
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-text-muted">
        {data.totalCount} car{data.totalCount !== 1 ? "s" : ""} awaiting review
      </p>

      <div className="space-y-3">
        {data.items.map((car) => (
          <div
            key={car.id}
            /* ✅ 新增，供 E2E 测试定位 */
            data-testid={`pending-car-${car.id}`}
            className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between bg-surface border-border shadow-card"
          >
            <div className="space-y-1 flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <Link
                  to={`/cars/${car.id}`}
                  className="font-medium text-sm hover:text-primary transition-colors flex items-center gap-1 text-text-primary"
                >
                  {car.title}
                  <ExternalLink className="h-3 w-3 opacity-50" />
                </Link>
              </div>
              <p className="text-xs text-text-secondary">
                <span className="capitalize">{car.brand} {car.model}</span> · {car.year} ·{" "}
                {formatMileage(car.mileage)} ·{" "}
                <span className="font-semibold text-accent">
                  {formatPrice(car.price)}
                </span>{" "}
                · Seller:{" "}
                <span className="text-text-secondary">
                  {car.sellerUsername}
                </span>
              </p>
            </div>

            <div className="flex gap-2 shrink-0">
              <Button
                size="sm"
                onClick={() => approveMutation.mutate(car.id)}
                disabled={approveMutation.isPending}
                className="gap-1.5"
              >
                <CheckCircle className="h-3.5 w-3.5" />
                Approve
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setRejecting(car)}
                disabled={rejectMutation.isPending}
              >
                Reject
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-danger hover:bg-danger-light hover:text-danger"
                onClick={() => deleteMutation.mutate(car.id)}
                disabled={deleteMutation.isPending}
              >
                Remove
              </Button>
            </div>
          </div>
        ))}
      </div>

      {rejecting && (
        <ReasonDialog
          title="Reject this listing?"
          description={
            <>
              <span className="font-semibold">{rejecting.title}</span> goes back to draft. The
              seller receives your reason.
            </>
          }
          confirmLabel="Reject listing"
          isSubmitting={rejectMutation.isPending}
          onConfirm={(reason) => rejectMutation.mutate({ carId: rejecting.id, reason })}
          onClose={() => setRejecting(null)}
        />
      )}
    </div>
  );
}
