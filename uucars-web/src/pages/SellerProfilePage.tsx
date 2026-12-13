// src/pages/SellerProfilePage.tsx
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, MessageSquare, Star } from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { reviewsApi } from "@/api";
import EmptyState from "@/components/EmptyState";
import LoadingState from "@/components/LoadingState";
import RatingStars from "@/components/RatingStars";
import type { Review } from "@/types";
import { formatDate, formatMonthYear } from "@/lib/format";

// 卖家主页（参照 Trade Me 的会员页）：
// 页头是卖家信息和总评分，下面是评分分布和每一条评价。
// 公开页面，不需要登录；评价来自已完成订单的买家
export default function SellerProfilePage() {
  const { id } = useParams();
  const sellerId = Number(id);
  const navigate = useNavigate();
  const location = useLocation();

  // 与详情页的 SellerRating 使用同一个查询 Key：两处共享缓存，
  // 提交新评价后（ReviewDialog 让这个 Key 失效）两处都会刷新
  const { data, isLoading, error } = useQuery({
    queryKey: ["seller-rating", sellerId],
    queryFn: () => reviewsApi.getSellerRating(sellerId),
    enabled: !isNaN(sellerId),
  });

  if (isLoading) return <LoadingState />;
  if (error || !data) return <div className="p-8">Seller not found.</div>;

  // 和车辆详情页一样：直接打开链接时 location.key 是 "default"，没有站内的上一页，
  // 改为链接到车辆列表页；否则返回上一页（通常是车辆详情页）
  const canGoBack = location.key !== "default";

  return (
    <div className="mx-auto max-w-3xl space-y-8">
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

      {/* ── 页头：卖家信息 ── */}
      <div className="flex items-center gap-4">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-primary text-xl font-bold text-white">
          {data.sellerUsername.charAt(0).toUpperCase()}
        </div>
        <div className="space-y-1">
          <h1 className="page-title">{data.sellerUsername}</h1>
          <p className="flex flex-wrap items-center gap-x-2 text-sm text-text-secondary">
            {data.totalReviews > 0 ? (
              <span className="flex items-center gap-1">
                <Star className="h-4 w-4 fill-warning text-warning" aria-hidden="true" />
                <span className="font-semibold text-text-primary">
                  {data.averageRating.toFixed(1)}
                </span>
                · {data.totalReviews} review{data.totalReviews > 1 ? "s" : ""}
              </span>
            ) : (
              <span>No reviews yet</span>
            )}
            <span>· Member since {formatMonthYear(data.memberSince)}</span>
          </p>
        </div>
      </div>

      {data.totalReviews === 0 ? (
        <EmptyState
          icon={<MessageSquare className="h-8 w-8" />}
          title="No reviews yet"
          description="Reviews from buyers will appear here after their purchases are completed."
        />
      ) : (
        <>
          <RatingBreakdown reviews={data.reviews} />

          <section className="space-y-3">
            <h2 className="section-title">Reviews</h2>
            {/* 和订单列表一样：一个外框，条目之间用分隔线隔开 */}
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface shadow-card">
              {data.reviews.map((review) => (
                <li key={review.id} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-text-primary">
                        {review.reviewerUsername}
                      </span>
                      <RatingStars rating={review.rating} />
                    </div>
                    <span className="text-xs text-text-secondary">
                      {formatDate(review.createdAt)}
                    </span>
                  </div>
                  {review.comment && (
                    <p className="text-sm text-text-primary">{review.comment}</p>
                  )}
                  <p className="text-xs text-text-secondary">Bought {review.carTitle}</p>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}

// 评分分布：5 星到 1 星各有几条，对应 Trade Me 页面上的评价汇总。
// 直接用已返回的评价列表在前端计算，不需要额外的接口
function RatingBreakdown({ reviews }: { reviews: Review[] }) {
  return (
    <section className="space-y-2 rounded-lg border border-border bg-surface p-4 shadow-card">
      {[5, 4, 3, 2, 1].map((stars) => {
        const count = reviews.filter((r) => r.rating === stars).length;
        const percent = (count / reviews.length) * 100;
        return (
          <div key={stars} className="flex items-center gap-3 text-sm">
            <span className="w-12 shrink-0 text-text-secondary">{stars} star</span>
            <div className="h-2 flex-1 overflow-hidden rounded-full bg-primary-light">
              {/* 宽度是按比例算出来的值，只能用内联样式 */}
              <div className="h-full rounded-full bg-warning" style={{ width: `${percent}%` }} />
            </div>
            <span className="w-6 shrink-0 text-right text-text-secondary">{count}</span>
          </div>
        );
      })}
    </section>
  );
}
