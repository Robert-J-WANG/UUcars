// src/components/RatingStars.tsx
import { Star } from "lucide-react";
import { cn } from "@/lib/utils";

// 只读的星级显示（例如一条评价是 4 星）。
// 五个图标只是视觉效果，读屏软件读的是 aria-label 里的文字
export default function RatingStars({
  rating,
  className,
}: {
  rating: number;
  className?: string;
}) {
  return (
    <span
      role="img"
      aria-label={`${rating} out of 5 stars`}
      className={cn("inline-flex items-center gap-0.5", className)}
    >
      {[1, 2, 3, 4, 5].map((value) => (
        <Star
          key={value}
          aria-hidden="true"
          className={cn(
            "h-3.5 w-3.5",
            value <= rating ? "fill-warning text-warning" : "text-border-strong",
          )}
        />
      ))}
    </span>
  );
}
