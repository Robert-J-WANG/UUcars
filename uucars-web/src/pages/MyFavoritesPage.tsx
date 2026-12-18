import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { favoritesApi } from "@/api";
import { Button } from "@/components/ui/button";
import CarCard from "@/components/CarCard";
import CarCardSkeleton from "@/components/CarCardSkeleton";
import CarGrid from "@/components/CarGrid";
import ContactSellerButton from "@/components/ContactSellerButton";
import EmptyState from "@/components/EmptyState";
import Pagination from "@/components/Pagination";
import StatusBadge from "@/components/StatusBadge";
import { useAuthStore } from "@/stores/authStore";
import { Heart } from "lucide-react";

const PAGE_SIZE = 10;

export default function MyFavoritesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

  const { data, isLoading } = useQuery({
    queryKey: ["favorites", { page, pageSize: PAGE_SIZE }],
    queryFn: () => favoritesApi.getMyFavorites(page, PAGE_SIZE),
  });

  const removeMutation = useMutation({
    mutationFn: (carId: number) => favoritesApi.remove(carId),
    onSuccess: () => {
      toast.success("Removed from saved.");
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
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
        icon={<Heart className="h-8 w-8" />}
        title="No saved cars"
        description="Save cars you're interested in and they'll appear here."
        actionLabel="Browse cars"
        onAction={() => navigate("/cars")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} saved car{data.totalCount !== 1 ? "s" : ""}
      </p>

      <CarGrid>
        {data.items.map(
          (item) =>
            // FavoriteResponse 的 car 在类型上可以为空，有车辆信息时才显示卡片
            item.car && (
              <CarCard
                key={item.carId}
                car={item.car}
                imageLoading="lazy"
                // 收藏的车可能已经售出或下架：不在售时显示标签，
                // 并且不链接到详情页（非车主看不到不在售的车）。
                // 撤回、下架、删除对收藏的人来说没有区别，统一显示 Unavailable
                linkToDetail={item.car.status === "Published"}
                badge={
                  item.car.status === "Sold" ? (
                    <StatusBadge status="Sold" />
                  ) : (
                    item.car.status !== "Published" && (
                      <StatusBadge status="Deleted" label="Unavailable" />
                    )
                  )
                }
                actions={
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1 gap-1.5 px-2"
                      aria-label="Remove from saved"
                      onClick={() => removeMutation.mutate(item.carId)}
                      disabled={removeMutation.isPending}
                    >
                      <Heart className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      Remove
                    </Button>
                    {/* 在售、且不是自己的车才能联系卖家；Admin 不参与交易 */}
                    {item.car.status === "Published" &&
                      user?.role !== "Admin" &&
                      user?.id !== item.car.sellerId && (
                        <ContactSellerButton car={item.car} inCard />
                      )}
                  </div>
                }
              />
            ),
        )}
      </CarGrid>

      <Pagination totalPages={data.totalPages} />
    </div>
  );
}
