// src/pages/AdminCarsPage.tsx
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Car as CarIcon, ExternalLink } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { adminApi } from "@/api";
import EmptyState from "@/components/EmptyState";
import Pagination from "@/components/Pagination";
import ReasonDialog from "@/components/ReasonDialog";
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
import { formatMileage, formatPrice } from "@/lib/format";
import { CarStatus, type Car } from "@/types";

const PAGE_SIZE = 10;

const STATUS_FILTERS: { value: CarStatus; label: string }[] = [
  { value: CarStatus.Published, label: "Published" },
  { value: CarStatus.PendingReview, label: "Pending review" },
  { value: CarStatus.Draft, label: "Draft" },
  { value: CarStatus.Sold, label: "Sold" },
];

// 地址里的 status 参数只接受上面几个值，其余按 Published 处理
function parseStatus(value: string | null): CarStatus {
  return STATUS_FILTERS.find((filter) => filter.value === value)?.value ?? CarStatus.Published;
}

// Admin 按状态查看车辆（路径 /admin/cars）。已发布的车可以下架，任何一辆都可以删除
export default function AdminCarsPage() {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const status = parseStatus(searchParams.get("status"));
  const page = Number(searchParams.get("page") ?? "1");

  const [takingDown, setTakingDown] = useState<Car | null>(null);
  const [removing, setRemoving] = useState<Car | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["admin-cars", { status, page, pageSize: PAGE_SIZE }],
    queryFn: () => adminApi.getCars(status, page, PAGE_SIZE),
  });

  // 下架和删除都会改变后台列表、公开列表、车辆详情和统计
  const refresh = () => {
    for (const key of ["admin-cars", "admin-pending", "admin", "cars", "car"]) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
  };

  const takeDownMutation = useMutation({
    mutationFn: ({ carId, reason }: { carId: number; reason: string }) =>
      adminApi.takeDown(carId, reason),
    onSuccess: () => {
      toast.success("Listing taken down. The seller has been notified.");
      setTakingDown(null);
      refresh();
    },
    // 出错时保留对话框和已写的原因
    onError: (error) => toast.error(error.message),
  });

  const removeMutation = useMutation({
    mutationFn: (carId: number) => adminApi.deleteCar(carId),
    onSuccess: () => {
      toast.success("Car removed.");
      setRemoving(null);
      refresh();
    },
    onError: (error) => {
      toast.error(error.message);
      setRemoving(null);
    },
  });

  // 切换状态时回到第 1 页
  const selectStatus = (next: CarStatus) => {
    setSearchParams(next === CarStatus.Published ? {} : { status: next });
  };

  return (
    <div className="space-y-4">
      <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((filter) => (
          <Button
            key={filter.value}
            size="sm"
            variant={status === filter.value ? "default" : "outline"}
            aria-pressed={status === filter.value}
            onClick={() => selectStatus(filter.value)}
          >
            {filter.label}
          </Button>
        ))}
      </div>

      {isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-20 animate-pulse rounded-lg bg-border" />
          ))}
        </div>
      ) : !data?.items.length ? (
        <EmptyState
          icon={<CarIcon className="h-8 w-8" />}
          title="No cars"
          description="There are no cars with this status."
        />
      ) : (
        <>
          <p className="text-sm text-text-muted">
            {data.totalCount} car{data.totalCount !== 1 ? "s" : ""}
          </p>

          <div className="space-y-3">
            {data.items.map((car) => (
              <div
                key={car.id}
                data-testid={`admin-car-${car.id}`}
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
                    <StatusBadge status={car.status} />
                  </div>
                  <p className="text-xs text-text-secondary">
                    <span className="capitalize">{car.brand} {car.model}</span> · {car.year} ·{" "}
                    {formatMileage(car.mileage)} ·{" "}
                    <span className="font-semibold text-accent">{formatPrice(car.price)}</span> ·
                    Seller: {car.sellerUsername}
                  </p>
                </div>

                <div className="flex gap-2 shrink-0">
                  {car.status === CarStatus.Published && (
                    <Button size="sm" variant="outline" onClick={() => setTakingDown(car)}>
                      Take down
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger hover:bg-danger-light hover:text-danger"
                    onClick={() => setRemoving(car)}
                  >
                    Remove
                  </Button>
                </div>
              </div>
            ))}
          </div>

          <Pagination totalPages={data.totalPages} />
        </>
      )}

      {takingDown && (
        <ReasonDialog
          title="Take down this listing?"
          description={
            <>
              <span className="font-semibold">{takingDown.title}</span> goes back to draft and its
              open conversations are closed. The seller receives your reason.
            </>
          }
          confirmLabel="Take down"
          isSubmitting={takeDownMutation.isPending}
          onConfirm={(reason) => takeDownMutation.mutate({ carId: takingDown.id, reason })}
          onClose={() => setTakingDown(null)}
        />
      )}

      {removing && (
        <Dialog open onOpenChange={(open) => !open && setRemoving(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove this car?</DialogTitle>
              <DialogDescription>
                <span className="font-semibold">{removing.title}</span> is removed permanently and
                its open conversations are closed. This cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setRemoving(null)}
                disabled={removeMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="accent"
                onClick={() => removeMutation.mutate(removing.id)}
                disabled={removeMutation.isPending}
              >
                Remove car
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
