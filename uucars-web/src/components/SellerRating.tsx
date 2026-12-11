// src/components/SellerRating.tsx
import { useQuery } from "@tanstack/react-query";
import { Star } from "lucide-react";
import { reviewsApi } from "@/api";

// 卖家评分摘要：平均分 + 评价数量。
// 查询 Key 与 ReviewDialog 提交后失效的 Key 相同，新评价提交后这里会自动刷新。
// 根元素用 span：它放在详情页卖家链接里的 <span> 中，而 <p> 不能放在 <span> 里
export default function SellerRating({ sellerId }: { sellerId: number }) {
  const { data } = useQuery({
    queryKey: ["seller-rating", sellerId],
    queryFn: () => reviewsApi.getSellerRating(sellerId),
  });

  // 评分是辅助信息：加载期间不占位，避免卖家信息区域闪烁
  if (!data) return null;

  if (data.totalReviews === 0) {
    return <span className="block text-xs text-text-secondary">No reviews yet</span>;
  }

  return (
    <span className="flex items-center gap-1 text-xs text-text-secondary">
      <Star className="h-3.5 w-3.5 fill-warning text-warning" aria-hidden="true" />
      <span className="font-semibold text-text-primary">
        {data.averageRating.toFixed(1)}
      </span>
      · {data.totalReviews} review{data.totalReviews > 1 ? "s" : ""}
    </span>
  );
}
