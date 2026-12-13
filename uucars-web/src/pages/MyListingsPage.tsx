// src/pages/MyListingsPage.tsx
import { carsApi } from "@/api";
import { Button } from "@/components/ui/button";
import CarCard from "@/components/CarCard";
import CarCardSkeleton from "@/components/CarCardSkeleton";
import CarGrid from "@/components/CarGrid";
import EmptyState from "@/components/EmptyState";
import Pagination from "@/components/Pagination";
import StatusBadge from "@/components/StatusBadge";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Car, PlusCircle, Trash2 } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";

const PAGE_SIZE = 10;

export default function MyListingsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

  const { data, isLoading } = useQuery({
    queryKey: ["my-listings", { page, pageSize: PAGE_SIZE }],
    queryFn: () => carsApi.getMyListings({ page, pageSize: PAGE_SIZE }),
  });

  const submitMutation = useMutation({
    mutationFn: (carId: number) => carsApi.submit(carId),
    onSuccess: () => {
      toast.success("Submitted for review!");
      queryClient.invalidateQueries({ queryKey: ["my-listings"] });
    },
    onError: (error) => toast.error(error.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (carId: number) => carsApi.delete(carId),
    onSuccess: () => {
      toast.success("Car deleted.");
      queryClient.invalidateQueries({ queryKey: ["my-listings"] });
    },
    onError: (error) => toast.error(error.message),
  });

  if (isLoading) {
    return (
      <CarGrid>
        {Array.from({ length: 6 }).map((_, i) => (
          <CarCardSkeleton key={i} />
        ))}
      </CarGrid>
    );
  }

  if (!data?.items.length) {
    return (
      <EmptyState
        icon={<Car className="h-8 w-8" />}
        title="No listings yet"
        description="List your first car and it will appear here."
        actionLabel="List a car"
        onAction={() => navigate("/cars/new")}
      />
    );
  }

  return (
    <div className="space-y-6">
      {/* 顶部统计 + 新建按钮 */}
      <div className="flex items-center justify-between">
        <p className="text-sm text-text-secondary">
          {data.totalCount} listing{data.totalCount !== 1 ? "s" : ""}
        </p>
        <Button size="sm" variant="accent" onClick={() => navigate("/cars/new")} className="gap-1.5">
          <PlusCircle className="h-3.5 w-3.5" />
          New Listing
        </Button>
      </div>

      <CarGrid>
        {data.items.map((car) => (
          // data-testid 供 E2E 测试定位这辆车的卡片
          <div key={car.id} data-testid={`listing-card-${car.id}`} className="w-full">
            <CarCard
              car={car}
              imageLoading="lazy"
              badge={<StatusBadge status={car.status} />}
              // 只有草稿可以编辑、提交或删除；其他状态整张卡片点击进入详情页
              actions={
                car.status === "Draft" && (
                  <div className="flex gap-2">
                    <Button asChild variant="outline" size="sm" className="flex-1">
                      <Link to={`/cars/${car.id}/edit`}>Edit</Link>
                    </Button>
                    <Button
                      size="sm"
                      className="flex-1"
                      onClick={() => submitMutation.mutate(car.id)}
                      disabled={submitMutation.isPending}
                    >
                      Submit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="px-2 text-danger hover:bg-danger-light hover:text-danger"
                      onClick={() => deleteMutation.mutate(car.id)}
                      disabled={deleteMutation.isPending}
                      aria-label="Delete draft"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                )
              }
            />
          </div>
        ))}
      </CarGrid>

      <Pagination totalPages={data.totalPages} />
    </div>
  );
}
