// src/pages/CarDetailPage.tsx
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { carsApi, favoritesApi, ordersApi } from "@/api";
import { useAuthStore } from "@/stores/authStore";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import ImageGallery from "@/components/ImageGallery";
import LoadingState from "@/components/LoadingState";

export default function CarDetailPage() {
  const { id } = useParams();
  const carId = Number(id);
  const { user, isAuthenticated, isInitializing } = useAuthStore();
  const queryClient = useQueryClient();
  const [dialogOpen, setDialogOpen] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();

  // 本地收藏状态：控制按钮显示什么、点击时立即切换成什么
  const [isFavorited, setIsFavorited] = useState(false);

  /* ── 请求车辆详情 ── */
  const {
    data: car,
    isLoading,
    error,
  } = useQuery({
    queryKey: ["car", carId],
    queryFn: () => carsApi.getById(carId),
    // 卖家和 Admin 能看到未发布的车，但这需要请求带上 Token。
    // 会话恢复完成前请求不带 Token，会得到 404 并被缓存，
    // Token 到达后也不会重新请求，所以先等恢复结果。
    // 从未登录过的访客没有需要恢复的会话，isInitializing 会立即变成 false。
    enabled: !isNaN(carId) && !isInitializing,
  });

  // 查询当前用户是否已收藏这辆车（未登录用户不需要查）
  const { data: fetchedIsFavorited, isLoading: isCheckingFavorite } = useQuery({
    queryKey: ["favorite", carId],
    queryFn: () => favoritesApi.check(carId),
    enabled: !isNaN(carId) && isAuthenticated(),
  });

  // 服务器的值到达之后，才知道真实的收藏状态，这时候才同步进本地 state
  useEffect(() => {
    if (fetchedIsFavorited !== undefined) {
      setIsFavorited(fetchedIsFavorited);
    }
  }, [fetchedIsFavorited]);

  /* ------------- 乐观更新部分 ------------- */

  // 收藏列表缓存的 query key，快照/回滚/失效三处都要用到，
  // 抽成一个常量，避免手写三遍容易打错、以后改动漏改
  const FAVORITES_LIST_KEY = ["favorites", { page: 1, pageSize: 10 }];

  // onMutate 的公共逻辑：接收"这次要切换成什么状态"，返回一个可以直接赋给 onMutate 的函数
  const handleOnMutate = (targetState: boolean) => async () => {
    await queryClient.cancelQueries({ queryKey: ["favorites"] });

    const FavoritesBeforeThisAction =
      queryClient.getQueryData(FAVORITES_LIST_KEY);
    const isFavoritedBeforeThisAction = isFavorited;

    setIsFavorited(targetState);

    return { FavoritesBeforeThisAction, isFavoritedBeforeThisAction };
  };

  // onError 的公共逻辑：两个方向完全一样，直接复用
  const handleFavoriteError = (
    error: Error,
    context:
      | {
          FavoritesBeforeThisAction: unknown;
          isFavoritedBeforeThisAction: boolean;
        }
      | undefined,
  ) => {
    toast.error(error.message);
    if (context) setIsFavorited(context.isFavoritedBeforeThisAction);
    if (context?.FavoritesBeforeThisAction) {
      queryClient.setQueryData(
        FAVORITES_LIST_KEY,
        context.FavoritesBeforeThisAction,
      );
    }
  };

  // onSettled 的公共逻辑：两个方向完全一样
  const invalidateFavoriteQueries = () => {
    queryClient.invalidateQueries({ queryKey: ["favorites"] });
    queryClient.invalidateQueries({ queryKey: ["favorite", carId] });
  };

  /* ── 添加收藏 mutation ── */
  const addFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.add(carId),
    onMutate: handleOnMutate(true),
    onSuccess: () => toast.success("Added to favorites!"),
    onError: (error, _vars, context) => handleFavoriteError(error, context),
    onSettled: () => invalidateFavoriteQueries(),
  });

  /* ── 取消收藏 mutation ── */
  const removeFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.remove(carId),
    onMutate: handleOnMutate(false),
    onSuccess: () => toast.success("Removed from favorites."),
    onError: (error, _vars, context) => handleFavoriteError(error, context),
    onSettled: () => invalidateFavoriteQueries(),
  });

  /* ── 下单 mutation ── */
  const orderMutation = useMutation({
    mutationFn: () => ordersApi.create({ carId }),
    onSuccess: () => {
      setDialogOpen(false);
      toast.success("Order placed successfully!");
      queryClient.invalidateQueries({ queryKey: ["car", carId] });
      queryClient.invalidateQueries({ queryKey: ["cars"] });
      navigate("/profile/purchases");
    },
    onError: (error) => {
      setDialogOpen(false);
      toast.error(error.message);
    },
  });

  // 等待会话恢复时车辆请求还没有发出（isLoading 为 false），
  // 需要单独判断 isInitializing，否则会误显示 "Car not found"。
  if (isInitializing || isLoading) return <LoadingState />;
  if (error || !car) return <div className="p-8">Car not found.</div>;

  /* ── 权限判断 ── */
  const isAdmin = user?.role === "Admin";
  const isOwner = user?.id === car?.sellerId;
  const canBuy =
    isAuthenticated() && !isAdmin && !isOwner && car?.status === "Published";
  // 审核状态只对卖家本人和 Admin 有意义；
  // 买家能打开的车辆都已发布，显示 "Published" 只会增加干扰。
  const canSeeStatus = isOwner || isAdmin;

  const specs = [
    { label: "Year", value: car.year },
    { label: "Brand", value: car.brand },
    { label: "Model", value: car.model },
    { label: "Mileage", value: `${car.mileage.toLocaleString()} km` },
  ];

  return (
    <div className="mx-auto max-w-6xl">
      <div className="flex flex-col gap-8 lg:flex-row lg:items-start">
        {/* ══════════════════════════════════════
            左栏：图片画廊（55%）
            只负责展示图片，所有交互逻辑在 ImageGallery 内部
        ══════════════════════════════════════ */}
        <div className="flex-none lg:w-[55%]">
          <ImageGallery
            images={car.images ?? []}
            title={car.title}
            brand={car.brand}
          />
        </div>

        {/* ══════════════════════════════════════
            右栏：车辆信息 + 操作按钮（sticky）
            包含：标题/价格/状态、规格、描述、卖家、操作
        ══════════════════════════════════════ */}
        <div className="flex-1 lg:sticky lg:top-24">
          <div
            className="rounded-[var(--radius-xl)] border p-6 space-y-5"
            style={{
              backgroundColor: "var(--color-surface)",
              borderColor: "var(--color-border)",
              boxShadow: "var(--shadow-md)",
            }}
          >
            {/* ── 标题 + 状态 + 价格 ── */}
            <div>
              <div className="mb-1 flex items-start justify-between gap-3">
                <h1
                  className="text-lg "
                  style={{
                    color: "var(--color-text-primary)",
                  }}
                >
                  {car.title}
                </h1>
                {canSeeStatus && (
                  <span
                    className="shrink-0 inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
                    style={{
                      backgroundColor:
                        car.status === "Published"
                          ? "var(--color-success-light)"
                          : "var(--color-warning-light)",
                      color:
                        car.status === "Published"
                          ? "var(--color-success)"
                          : "var(--color-warning)",
                    }}
                  >
                    {car.status}
                  </span>
                )}
              </div>
              <p
                className="text-xl font-bold"
                style={{
                  color: "var(--color-accent)",
                }}
              >
                ${car.price.toLocaleString()}
              </p>
            </div>

            {/* ── 规格（原来在左栏底部，移到右栏） ── */}
            <div
              className="grid grid-cols-2 gap-3 rounded-[var(--radius-lg)] p-4"
              style={{
                backgroundColor: "var(--color-bg)",
                border: "1px solid var(--color-border)",
              }}
            >
              {specs.map((item) => (
                <div key={item.label}>
                  <p
                    className="text-xs uppercase tracking-wide"
                    style={{ color: "var(--color-text-muted)" }}
                  >
                    {item.label}
                  </p>
                  <p
                    className="mt-0.5 text-sm font-semibold"
                    style={{ color: "var(--color-text-primary)" }}
                  >
                    {item.value}
                  </p>
                </div>
              ))}
            </div>

            {/* ── 描述（原来在左栏底部，移到右栏） ── */}
            {car.description && (
              <div
                className="rounded-[var(--radius-lg)] p-4"
                style={{
                  backgroundColor: "var(--color-bg)",
                  border: "1px solid var(--color-border)",
                }}
              >
                <p
                  className="mb-1.5 text-xs font-semibold uppercase tracking-wide"
                  style={{ color: "var(--color-text-muted)" }}
                >
                  Description
                </p>
                <p
                  className="whitespace-pre-line text-sm leading-relaxed"
                  style={{ color: "var(--color-text-secondary)" }}
                >
                  {car.description}
                </p>
              </div>
            )}

            {/* ── 卖家信息 ── */}
            <div
              className="rounded-[var(--radius-md)] p-3"
              style={{
                backgroundColor: "var(--color-bg)",
                border: "1px solid var(--color-border)",
              }}
            >
              <p
                className="mb-0.5 text-xs uppercase tracking-wide"
                style={{ color: "var(--color-text-muted)" }}
              >
                Listed by
              </p>
              <p
                className="font-semibold text-sm"
                style={{ color: "var(--color-text-primary)" }}
              >
                {car.sellerUsername}
              </p>
            </div>

            {/* ── 操作按钮 ── */}
            <div
              className="space-y-2 border-t pt-4"
              style={{
                borderColor: "var(--color-border)",
                color: "var(--color-text-inverse)",
              }}
            >
              {!isAuthenticated() && (
                <Button asChild className="w-full" variant="default" size="lg">
                  <Link
                    to="/login"
                    state={{ from: { pathname: location.pathname } }}
                  >
                    Sign in to purchase
                  </Link>
                </Button>
              )}

              {isOwner && (
                <>
                  <Button asChild className="w-full">
                    <Link to={`/cars/${car.id}/edit`}>Edit Listing</Link>
                  </Button>
                  {car.status === "Draft" && (
                    <Button variant="outline" className="w-full">
                      Submit for Review
                    </Button>
                  )}
                </>
              )}

              {canBuy && (
                <div className="flex flex-col gap-6">
                  <Button
                    variant="outline"
                    className="w-full gap-2"
                    onClick={() =>
                      isFavorited
                        ? removeFavoriteMutation.mutate()
                        : addFavoriteMutation.mutate()
                    }
                    disabled={
                      addFavoriteMutation.isPending ||
                      removeFavoriteMutation.isPending ||
                      isCheckingFavorite
                    }
                  >
                    {isFavorited ? "♥ Saved" : "♡ Save Car"}
                  </Button>
                  <Button
                    className="w-full"
                    onClick={() => setDialogOpen(true)}
                  >
                    Buy Now
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── 下单确认弹窗 ── */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent
          style={{
            background: "var(--color-surface)",
          }}
        >
          <DialogHeader>
            <DialogTitle>Confirm Purchase</DialogTitle>
            <DialogDescription>
              You are about to purchase{" "}
              <span className="font-semibold">{car.title}</span> for{" "}
              <span
                className="font-semibold"
                style={{ color: "var(--color-accent)" }}
              >
                ${car.price.toLocaleString()}
              </span>
              . This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDialogOpen(false)}
              disabled={orderMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() => orderMutation.mutate()}
              disabled={orderMutation.isPending}
            >
              {orderMutation.isPending ? "Processing..." : "Confirm Purchase"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
