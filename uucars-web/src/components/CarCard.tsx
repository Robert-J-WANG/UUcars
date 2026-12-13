// src/components/CarCard.tsx
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Gauge, Calendar } from "lucide-react";
import type { Car } from "@/types";
import { Badge } from "@/components/ui/badge";
import CarThumbnail from "@/components/CarThumbnail";
import { highlight } from "@/lib/highlight";
import { cn } from "@/lib/utils";
import { formatMileage, formatPrice, formatRelativeTime } from "@/lib/format";

interface CarCardProps {
  car: Car;
  highlightKeyword?: string; // 可选：当前搜索词，有值时高亮匹配部分
  imageLoading?: "eager" | "lazy";
  // 两个插槽：卡片主体在所有页面都一样，页面只决定额外显示什么
  // badge   显示在图片左上角，例如 My Listings 的审核状态
  badge?: ReactNode;
  // actions 显示在卡片底部，例如 Edit / Submit，或 Remove
  actions?: ReactNode;
  // 详情页只公开 Published 的车（车主和 Admin 例外）。
  // 其他人看到的非在售车辆（例如收藏后已售出）传 false，避免点进去得到 "Car not found"
  linkToDetail?: boolean;
}

export default function CarCard({
  car,
  highlightKeyword,
  imageLoading = "eager",
  badge,
  actions,
  linkToDetail = true,
}: CarCardProps) {
  const body = (
    <>
      <div className="relative">
        <CarThumbnail
          src={car.coverImageUrl}
          alt={car.title}
          loading={imageLoading}
          className="aspect-[4/3]"
        />
        {badge && <div className="absolute left-3 top-3">{badge}</div>}
      </div>

      <div className="p-4">
        {/* 品牌 + 年份 */}
        <div className="mb-2 flex items-center justify-between">
          {/* capitalize：用户输入的小写品牌（如 "nissan"）显示为 "Nissan" */}
          <Badge variant="accent" className="text-xs capitalize">
            {highlightKeyword ? highlight(car.brand, highlightKeyword) : car.brand}
          </Badge>
          <span className="flex items-center gap-1 text-xs text-text-secondary">
            <Calendar className="h-3 w-3" aria-hidden="true" />
            {car.year}
          </span>
        </div>

        {/* 标题：单行，超出部分显示省略号 */}
        <h3 className="card-title mb-3 truncate transition-colors duration-150 group-hover:text-primary">
          {highlightKeyword ? highlight(car.title, highlightKeyword) : car.title}
        </h3>

        {/* 价格 */}
        <p className="price mb-3 text-xl">
          {formatPrice(car.price)}
        </p>

        {/* 里程 + 发布时间 */}
        <div className="flex items-center justify-between text-xs text-text-secondary">
          <span className="flex items-center gap-1">
            <Gauge className="h-3 w-3" aria-hidden="true" />
            {formatMileage(car.mileage)}
          </span>
          <span>{formatRelativeTime(car.createdAt)}</span>
        </div>
      </div>
    </>
  );

  return (
    // h-full + flex-col：同一行的卡片等高，操作区对齐在底部。
    // group 和 card-hover 只在可点击时加上：悬停动画是在提示“这里可以点”
    <article
      className={cn(
        "mx-auto flex h-full w-full max-w-sm flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-card",
        linkToDetail && "group card-hover",
      )}
    >
      {/* 链接只包住图片和信息区。
          操作按钮放在链接外面：按钮嵌在 <a> 里既不是合法的 HTML，
          点击按钮也会同时触发页面跳转。 */}
      {linkToDetail ? (
        <Link to={`/cars/${car.id}`} className="block flex-1">
          {body}
        </Link>
      ) : (
        <div className="flex-1">{body}</div>
      )}

      {actions && <div className="border-t border-border px-4 py-3">{actions}</div>}
    </article>
  );
}
