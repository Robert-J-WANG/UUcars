// src/pages/HomePage.tsx
import { useQuery } from "@tanstack/react-query";
import { carsApi } from "@/api";
import CarCard from "@/components/CarCard";
import CarCardSkeleton from "@/components/CarCardSkeleton";
import CarGrid from "@/components/CarGrid";
import CarSortSelect from "@/components/CarSortSelect";
import { readCarSort } from "@/lib/carSort";
import { CarSort } from "@/types";
import { useSearchParams } from "react-router-dom";
import CarFilters from "@/components/CarFilters";
import useDebounce from "@/hooks/useDebounce";
import { Car } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import HeroBanner from "@/components/HeroBanner";
import LatestCarousel from "@/components/LatestCarousel";
import SellerBanner from "@/components/SellerBanner";
import Pagination from "@/components/Pagination";
import LoadingState from "@/components/LoadingState";

const PAGE_SIZE = 6;

export default function HomePage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const brand = searchParams.get("brand") ?? "";
  const minPrice = searchParams.get("minPrice") ?? "";
  const maxPrice = searchParams.get("maxPrice") ?? "";
  //读取 年份URL 参数
  const minYear = searchParams.get("minYear") ?? "";
  const maxYear = searchParams.get("maxYear") ?? "";
  const page = Number(searchParams.get("page") ?? "1");
  // 排序是一次选择而不是连续输入，不需要防抖
  const sort = readCarSort(searchParams.get("sort"));

  const debouncedBrand = useDebounce(brand, 800);
  const debouncedMinPrice = useDebounce(minPrice, 800);
  const debouncedMaxPrice = useDebounce(maxPrice, 800);
  // 年份防抖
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
        minYear: debouncedMinYear, // ✅ 新增
        maxYear: debouncedMaxYear, // ✅ 新增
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
        minYear: debouncedMinYear ? Number(debouncedMinYear) : undefined, // ✅ 新增
        maxYear: debouncedMaxYear ? Number(debouncedMaxYear) : undefined, // ✅ 新增
        sort,
      }),
  });

  // 选择了非默认排序，和设置了筛选条件一样，进入浏览模式（隐藏 Hero 等首页区块）
  const isHomepage =
    !brand &&
    !minPrice &&
    !maxPrice &&
    !minYear &&
    !maxYear &&
    page === 1 &&
    sort === CarSort.Newest;

  if (error) {
    return (
      <div
        className="py-12 text-center text-text-muted"
      >
        Failed to load cars. Please try again.
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {/* Hero + 轮播（首页状态显示） */}
      {isHomepage && <HeroBanner />}
      {isHomepage && <LatestCarousel />}
      {isHomepage && <SellerBanner />}

      {/* 车辆列表区域（单栏，filter 移至顶部） */}
      <div className="space-y-5">
        {/* 标题 + 统计 + 排序 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* 左边：标题和结果数量（描述“找到了什么”）；
              右边：排序控件（“怎么排列”）。两类信息分开放，数字加粗突出 */}
          <div className="flex items-baseline gap-3">
            {/* 首页的 h1 在 Hero 里，这里是区块标题；
                筛选后 Hero 隐藏，"Browse Cars" 成为页面标题 */}
            {isHomepage ? (
              <h2 className="section-title">All Listings</h2>
            ) : (
              <h1 className="page-title">Browse Cars</h1>
            )}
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

        {/* Filters：横向排列在列表上方 */}
        <CarFilters />

        {/* 骨架屏已表示正在加载，等待超过几秒时再显示提示 */}
        {isLoading && <LoadingState delayed />}

        {/* 车辆卡片网格 */}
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
                  imageLoading={isHomepage || index >= 3 ? "lazy" : "eager"}
                />
              ))}
        </CarGrid>

        {/* 空状态 */}
        {!isLoading && data?.items.length === 0 && (
          <EmptyState
            icon={<Car className="h-8 w-8" />}
            title="No cars found"
            description="Try adjusting your filters."
            actionLabel="Clear filters"
            onAction={() => setSearchParams({})}
          />
        )}

        {/* 分页 */}
        <Pagination totalPages={data?.totalPages ?? 0} />
      </div>
    </div>
  );
}
