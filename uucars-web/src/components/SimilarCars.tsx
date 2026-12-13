// src/components/SimilarCars.tsx
import { useQuery } from "@tanstack/react-query";
import { carsApi } from "@/api";
import CarCard from "@/components/CarCard";

interface SimilarCarsProps {
  brand: string;
  // 当前正在看的车，不出现在推荐里
  excludeCarId: number;
}

// 详情页底部的同品牌推荐：用现有的公开列表接口按品牌筛选，
// 多取一辆，排除当前这辆后最多显示 4 辆
export default function SimilarCars({ brand, excludeCarId }: SimilarCarsProps) {
  const { data } = useQuery({
    queryKey: ["cars", { page: 1, pageSize: 5, brand }],
    queryFn: () => carsApi.getPaged({ page: 1, pageSize: 5, brand }),
  });

  const cars = (data?.items ?? []).filter((car) => car.id !== excludeCarId).slice(0, 4);

  // 推荐是辅助内容：加载中或没有其他同品牌车辆时整块不显示
  if (cars.length === 0) return null;

  return (
    // 用浅灰色面板（和首页面板同样的背景和边框）和更大的上边距，
    // 把推荐和当前车辆的信息分成两个区域
    <section className="mt-6 space-y-4 rounded-lg border border-border bg-primary-light p-6">
      <h2 className="section-title">Other listings you might like</h2>
      {/* 推荐是次要内容：大屏一行 4 张，卡片比列表页（一行 3 张）小一些 */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {cars.map((car) => (
          <CarCard key={car.id} car={car} imageLoading="lazy" />
        ))}
      </div>
    </section>
  );
}
