// src/pages/MyListingsPage.tsx
import { carsApi } from "@/api";
import { Button } from "@/components/ui/button";
import CarCard from "@/components/CarCard";
import CarCardSkeleton from "@/components/CarCardSkeleton";
import CarGrid from "@/components/CarGrid";
import EmptyState from "@/components/EmptyState";
import ListingActions from "@/components/ListingActions";
import Pagination from "@/components/Pagination";
import StatusBadge from "@/components/StatusBadge";
import { useQuery } from "@tanstack/react-query";
import { Car, PlusCircle } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";

const PAGE_SIZE = 10;

export default function MyListingsPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

  const { data, isLoading } = useQuery({
    queryKey: ["my-listings", { page, pageSize: PAGE_SIZE }],
    queryFn: () => carsApi.getMyListings({ page, pageSize: PAGE_SIZE }),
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
              // 草稿、已发布和在本站成交的车有各自的操作；其他情况整张卡片点击进入详情页
              actions={
                (car.status === "Draft" ||
                  car.status === "Published" ||
                  (car.status === "Sold" && car.saleConversationId != null)) && (
                  <ListingActions
                    carId={car.id}
                    status={car.status}
                    saleConversationId={car.saleConversationId}
                    inCard
                  />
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
