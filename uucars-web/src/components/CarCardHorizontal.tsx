// src/components/CarCardHorizontal.tsx
import { Link } from "react-router-dom";
import { Gauge, Calendar } from "lucide-react";
import type { Car } from "@/types";
import { Badge } from "@/components/ui/badge";
import CarThumbnail from "@/components/CarThumbnail";
import { formatMileage, formatPrice, formatRelativeTime } from "@/lib/format";

interface CarCardHorizontalProps {
  car: Car;
  imageLoading?: "eager" | "lazy";
}

// 首页轮播使用的横版卡片：信息、格式和缩略图与 CarCard 一致，只是左右排列
export default function CarCardHorizontal({
  car,
  imageLoading = "eager",
}: CarCardHorizontalProps) {
  return (
    <Link to={`/cars/${car.id}`} className="block group">
      <article className="flex h-72 overflow-hidden rounded-lg border border-border bg-surface shadow-card card-hover">
        {/* 左侧图片：h-full 撑满卡片高度，aspect-[4/3] 由高度反推宽度 */}
        <CarThumbnail
          src={car.coverImageUrl}
          alt={car.title}
          loading={imageLoading}
          className="h-full shrink-0 aspect-[4/3]"
        />

        {/* 右侧文字区域 */}
        <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
          {/* 上：品牌 + 年份 + 标题 */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <Badge variant="accent" className="text-xs">
                {car.brand}
              </Badge>
              <span className="flex items-center gap-1 text-xs text-text-secondary">
                <Calendar className="h-3 w-3" aria-hidden="true" />
                {car.year}
              </span>
            </div>
            <h3 className="card-title line-clamp-2 transition-colors duration-150 group-hover:text-primary">
              {car.title}
            </h3>
          </div>

          {/* 下：价格 + 里程 + 发布时间 */}
          <div>
            <span className="block text-lg font-bold text-accent font-display">
              {formatPrice(car.price)}
            </span>
            <div className="mt-1 flex items-center justify-between text-xs text-text-secondary">
              <span className="flex items-center gap-1">
                <Gauge className="h-3 w-3" aria-hidden="true" />
                {formatMileage(car.mileage)}
              </span>
              <span>{formatRelativeTime(car.createdAt)}</span>
            </div>
          </div>
        </div>
      </article>
    </Link>
  );
}
