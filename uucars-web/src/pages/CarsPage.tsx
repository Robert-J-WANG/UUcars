// src/pages/CarsPage.tsx
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Car, ChevronRight } from "lucide-react";
import { carsApi } from "@/api";
import CarCard from "@/components/CarCard";
import CarCardSkeleton from "@/components/CarCardSkeleton";
import CarFilters from "@/components/CarFilters";
import CarGrid from "@/components/CarGrid";
import CarSortSelect from "@/components/CarSortSelect";
import EmptyState from "@/components/EmptyState";
import LoadingState from "@/components/LoadingState";
import Pagination from "@/components/Pagination";
import useDebounce from "@/hooks/useDebounce";
import { readCarSort } from "@/lib/carSort";

const PAGE_SIZE = 12;

// 车辆列表页（/cars）：筛选、排序、分页都在这里。
// 所有条件都保存在 URL 参数里，例如 /cars?brand=Toyota&sort=price-asc，
// 刷新、分享链接、从详情页返回时都能恢复原来的结果
export default function CarsPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const brand = searchParams.get("brand") ?? "";
  const minPrice = searchParams.get("minPrice") ?? "";
  const maxPrice = searchParams.get("maxPrice") ?? "";
  const minYear = searchParams.get("minYear") ?? "";
  const maxYear = searchParams.get("maxYear") ?? "";
  const page = Number(searchParams.get("page") ?? "1");
  // 排序是一次选择而不是连续输入，不需要防抖
  const sort = readCarSort(searchParams.get("sort"));

  // 筛选输入框每输入一个字都会更新 URL；防抖后再请求，避免每个字都发一次请求
  const debouncedBrand = useDebounce(brand, 800);
  const debouncedMinPrice = useDebounce(minPrice, 800);
  const debouncedMaxPrice = useDebounce(maxPrice, 800);
  const debouncedMinYear = useDebounce(minYear, 800);
  const debouncedMaxYear = useDebounce(maxYear, 800);

  const { data, isLoading, error } = useQuery({
    queryKey: [
      "cars",
      {
        page,
        pageSize: PAGE_SIZE,
        brand: debouncedBrand,
        minPrice: debouncedMinPrice,
        maxPrice: debouncedMaxPrice,
        minYear: debouncedMinYear,
        maxYear: debouncedMaxYear,
        sort,
      },
    ],
    queryFn: () =>
      carsApi.getPaged({
        page,
        pageSize: PAGE_SIZE,
        brand: debouncedBrand || undefined,
        minPrice: debouncedMinPrice ? Number(debouncedMinPrice) : undefined,
        maxPrice: debouncedMaxPrice ? Number(debouncedMaxPrice) : undefined,
        minYear: debouncedMinYear ? Number(debouncedMinYear) : undefined,
        maxYear: debouncedMaxYear ? Number(debouncedMaxYear) : undefined,
        sort,
      }),
  });

  if (error) {
    return (
      <div className="py-12 text-center text-text-secondary">
        Failed to load cars. Please try again.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* 面包屑：告诉用户当前在哪个页面，并提供回到首页的入口 */}
      <nav aria-label="Breadcrumb" className="flex items-center gap-1 text-sm text-text-secondary">
        <Link to="/" className="hover:text-text-primary hover:underline">
          Home
        </Link>
        <ChevronRight className="h-4 w-4" aria-hidden="true" />
        <span aria-current="page" className="text-text-primary">
          Browse Cars
        </span>
      </nav>

      {/* 标题 + 结果数量（左）和排序（右） */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="page-title">Browse Cars</h1>
          {data && (
            <p className="text-sm text-text-secondary">
              <span className="font-semibold text-text-primary">
                {data.totalCount.toLocaleString("en-NZ")}
              </span>{" "}
              {data.totalCount === 1 ? "car" : "cars"} found
            </p>
          )}
        </div>
        <CarSortSelect />
      </div>

      <CarFilters />

      {/* 骨架屏已表示正在加载，等待超过几秒时再显示提示 */}
      {isLoading && <LoadingState delayed />}

      <CarGrid>
        {isLoading
          ? Array.from({ length: PAGE_SIZE }).map((_, i) => (
              <CarCardSkeleton key={i} />
            ))
          : data?.items.map((car, index) => (
              <CarCard
                key={car.id}
                car={car}
                highlightKeyword={debouncedBrand || undefined}
                // 第一行的图片马上加载，下面的等滚动到附近再加载
                imageLoading={index < 3 ? "eager" : "lazy"}
              />
            ))}
      </CarGrid>

      {!isLoading && data?.items.length === 0 && (
        <EmptyState
          icon={<Car className="h-8 w-8" />}
          title="No cars found"
          description="Try adjusting your filters."
          actionLabel="Clear filters"
          onAction={() => setSearchParams({})}
        />
      )}

      <Pagination totalPages={data?.totalPages ?? 0} />
    </div>
  );
}
