// src/components/CarThumbnail.tsx
import { Car as CarIcon } from "lucide-react";
import { cn } from "@/lib/utils";

interface CarThumbnailProps {
  src?: string | null;
  alt: string;
  // 首屏图片用 eager，列表下方的图片用 lazy，滚动到附近时再加载
  loading?: "eager" | "lazy";
  // 尺寸和比例由使用方决定，例如 "aspect-[4/3]" 或 "h-20 w-28"
  className?: string;
}

// 车辆封面图：车辆卡片、订单行等地方共用，没有图片时显示统一的占位图标
export default function CarThumbnail({
  src,
  alt,
  loading = "lazy",
  className,
}: CarThumbnailProps) {
  return (
    <div className={cn("relative overflow-hidden bg-border", className)}>
      {src ? (
        <img
          src={src}
          alt={alt}
          loading={loading}
          fetchPriority={loading === "lazy" ? "low" : "auto"}
          // group-hover：放在带 group 类的卡片里时，悬停卡片会轻微放大图片
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center">
          <CarIcon className="h-1/3 w-1/3 text-text-muted opacity-40" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}
