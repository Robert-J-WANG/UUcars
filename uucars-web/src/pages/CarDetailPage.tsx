// src/pages/CarDetailPage.tsx
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { carsApi, favoritesApi } from "@/api";
import { useAuthStore } from "@/stores/authStore";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { useEffect, useState } from "react";
import ContactSellerButton from "@/components/ContactSellerButton";
import ImageGallery from "@/components/ImageGallery";
import ListingActions from "@/components/ListingActions";
import LoadingState from "@/components/LoadingState";
import StatusBadge from "@/components/StatusBadge";
import SellerRating from "@/components/SellerRating";
import { formatMileage, formatPrice } from "@/lib/format";
import SimilarCars from "@/components/SimilarCars";
import {
  ArrowLeft,
  ChevronRight,
  Heart,
  MessageSquare,
} from "lucide-react";
import { cn } from "@/lib/utils";

export default function CarDetailPage() {
  const { id } = useParams();
  const carId = Number(id);
  const { user, isAuthenticated, isInitializing } = useAuthStore();
  const queryClient = useQueryClient();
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

  // 等待会话恢复时车辆请求还没有发出（isLoading 为 false），
  // 需要单独判断 isInitializing，否则会误显示 "Car not found"。
  if (isInitializing || isLoading) return <LoadingState />;
  if (error || !car) return <div className="p-8">Car not found.</div>;

  /* ── 权限判断 ── */
  const isAdmin = user?.role === "Admin";
  const isOwner = user?.id === car?.sellerId;
  // 买家可以对在售车辆联系卖家（发起对话）；车主和 Admin 不能
  const canContactSeller =
    isAuthenticated() && !isAdmin && !isOwner && car?.status === "Published";
  // 审核状态只对卖家本人和 Admin 有意义；
  // 买家能打开的车辆都已发布，显示 "Published" 只会增加干扰。
  const canSeeStatus = isOwner || isAdmin;
  const canEditDraft = isOwner && car.status === "Draft";
  const canManageListing = isOwner && car.status === "Published";
  // 在本站成交的车，车主可以回到成交的对话
  const saleConversationId =
    isOwner && car.status === "Sold" ? (car.saleConversationId ?? null) : null;
  const hasActions =
    !isAuthenticated() ||
    canEditDraft ||
    canManageListing ||
    canContactSeller ||
    saleConversationId != null;

  // 品牌和型号是卖家自己输入的，可能是小写（如 "nissan"）。
  // capitalize 只在显示时把每个单词的首字母变成大写，不改数据；
  // 里程不加，否则 "km" 会变成 "Km"
  const specs = [
    { label: "Year", value: car.year, capitalize: false },
    { label: "Brand", value: car.brand, capitalize: true },
    { label: "Model", value: car.model, capitalize: true },
    { label: "Mileage", value: formatMileage(car.mileage), capitalize: false },
  ];

  // 是否能返回上一页：直接打开链接时，React Router 给第一个页面的 key 是 "default"，
  // 这时没有站内的上一页，改为回到车辆列表页。从列表进入时，返回上一页会保留原来的
  // 筛选、排序和页码（它们都在 URL 里）
  const canGoBack = location.key !== "default";

  return (
    <div className="space-y-10">
      <div className="space-y-4">
        {canGoBack ? (
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="inline-flex items-center gap-1 text-sm text-text-secondary hover:text-text-primary"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back
          </button>
        ) : (
          <Link
            to="/cars"
            className="inline-flex items-center gap-1 text-sm text-text-secondary hover:text-text-primary"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Browse cars
          </Link>
        )}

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
              // 信息卡片只保留外层这一个框；里面的规格、描述、卖家信息
              // 用分隔线区分，不再各自套一个带圆角的灰框
              className="rounded-lg border p-6 space-y-5 bg-surface border-border shadow-md"
            >
              {/* ── 标题 + 状态 + 价格 ── */}
              <div>
                <div className="mb-1 flex items-start justify-between gap-3">
                  <h1
                    className="page-title"
                  >
                    {car.title}
                  </h1>
                  {canSeeStatus && <StatusBadge status={car.status} />}
                </div>
                <p
                  className="price text-2xl"
                >
                  {formatPrice(car.price)}
                </p>
              </div>

              {/* ── 规格（原来在左栏底部，移到右栏） ── */}
              <div
                className="grid grid-cols-2 gap-3 border-t border-border pt-5"
              >
                {specs.map((item) => (
                  <div key={item.label}>
                    <p
                      className="text-xs uppercase tracking-wide text-text-secondary"
                    >
                      {item.label}
                    </p>
                    <p
                      className={`mt-0.5 text-sm font-semibold text-text-primary ${item.capitalize ? "capitalize" : ""}`}
                    >
                      {item.value}
                    </p>
                  </div>
                ))}
              </div>

              {/* ── 描述（原来在左栏底部，移到右栏） ── */}
              {car.description && (
                <div
                  className="border-t border-border pt-5"
                >
                  <p
                    className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-text-secondary"
                  >
                    Description
                  </p>
                  <p
                    className="whitespace-pre-line text-sm leading-relaxed text-text-secondary"
                  >
                    {car.description}
                  </p>
                </div>
              )}

              {/* ── 卖家信息 ── */}
              <div
                className="border-t border-border pt-5"
              >
                <p
                  className="mb-2 text-xs uppercase tracking-wide text-text-secondary"
                >
                  Listed by
                </p>
                {/* 整行链接到卖家主页。头像、右侧的 "View profile" 和箭头、
                    悬停时的背景色，都是在提示这一行可以点击 */}
                <Link
                  to={`/sellers/${car.sellerId}`}
                  className="group -mx-2 flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-primary-light"
                >
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-semibold text-white"
                    aria-hidden="true"
                  >
                    {car.sellerUsername.charAt(0).toUpperCase()}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold text-sm text-text-primary">
                      {car.sellerUsername}
                    </span>
                    {/* 卖家的平均评分和评价数量，来自已完成订单的买家评价 */}
                    <SellerRating sellerId={car.sellerId} />
                  </span>
                  <span className="flex shrink-0 items-center gap-0.5 text-xs font-medium text-accent">
                    View profile
                    <ChevronRight
                      className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </span>
                </Link>
              </div>

              {/* ── 操作按钮：没有可用操作时（如 Admin）不显示这一栏 ── */}
              {hasActions && (
                <div
                  className="space-y-2 border-t pt-5 border-border text-text-inverse"
                >
                  {/* 购买相关的按钮是这个页面最关键的操作，用品牌红（accent） */}
                  {!isAuthenticated() && (
                    <Button asChild variant="accent" size="sm" className="h-9 w-full gap-1.5">
                      <Link
                        to="/login"
                        state={{ from: { pathname: location.pathname } }}
                      >
                        <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                        Sign in to contact seller
                      </Link>
                    </Button>
                  )}

                  {/* 与后端规则一致：只有草稿可以编辑、提交审核和删除。
                      提交后车辆进入审核状态，卖家不再看到这一排按钮 */}
                  {canEditDraft && (
                    <ListingActions
                      carId={car.id}
                      status="Draft"
                      // 删除后这个页面的车辆已经不存在，回到 My Listings；replace 让后退不再回到这里
                      onDeleted={() => navigate("/profile/listings", { replace: true })}
                    />
                  )}

                  {canManageListing && <ListingActions carId={car.id} status="Published" />}

                  {saleConversationId != null && (
                    <ListingActions
                      carId={car.id}
                      status="Sold"
                      saleConversationId={saleConversationId}
                    />
                  )}

                  {canContactSeller && (
                    // 和车主的操作按钮同一套样式：小按钮、图标加文字、等宽排成一行。
                    // 联系卖家是买家的主要操作，用品牌红区分
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-9 flex-1 gap-1.5"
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
                        <Heart
                          className={cn("h-3.5 w-3.5", isFavorited && "fill-current")}
                          aria-hidden="true"
                        />
                        {isFavorited ? "Saved" : "Save car"}
                      </Button>
                      <ContactSellerButton car={car} />
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 同品牌推荐：只推荐在售车辆，当前这辆不重复出现 */}
      <SimilarCars brand={car.brand} excludeCarId={car.id} />
    </div>
  );
}
