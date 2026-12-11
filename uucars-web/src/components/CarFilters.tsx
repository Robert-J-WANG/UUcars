// src/components/CarFilters.tsx
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { SlidersHorizontal, X } from "lucide-react";

function CarFilters() {
  const [searchParams, setSearchParams] = useSearchParams();
  // 手机上筛选项默认收起，点 "Filters" 按钮再展开；桌面宽度下始终显示
  const [isOpen, setIsOpen] = useState(false);

  const brand = searchParams.get("brand") ?? "";
  const minPrice = searchParams.get("minPrice") ?? "";
  const maxPrice = searchParams.get("maxPrice") ?? "";

  // 新增年份
  const minYear = searchParams.get("minYear") ?? "";
  const maxYear = searchParams.get("maxYear") ?? "";

  const updateFilter = (key: string, value: string) => {
    const current = Object.fromEntries(searchParams.entries());
    if (value) {
      current[key] = value;
    } else {
      delete current[key];
    }
    delete current["page"];
    setSearchParams(current);
  };

  // 清除筛选条件，但保留排序方式：排序不属于“筛选”
  const clearFilters = () => {
    const sort = searchParams.get("sort");
    setSearchParams(sort ? { sort } : {});
  };

  // 当前生效的筛选条件数量，显示在手机端的 Filters 按钮上
  const activeCount = [brand, minPrice, maxPrice, minYear, maxYear].filter(Boolean).length;
  const hasFilters = activeCount > 0;

  return (
    <div className="mb-8">
      {/* 手机端的展开按钮：sm 及以上宽度隐藏 */}
      <Button
        variant="outline"
        className="w-full gap-2 sm:hidden"
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
        aria-controls="car-filters"
      >
        <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
        Filters{hasFilters && ` (${activeCount})`}
      </Button>

      {/* 横向布局：所有过滤项一行排列，小屏时自动换行。
          手机端收起时用 hidden 隐藏，sm 及以上宽度始终显示（sm:flex） */}
      <div
        id="car-filters"
        className={`${isOpen ? "mt-3 flex" : "hidden"} flex-wrap items-end gap-4 rounded-lg border p-4 pb-8 border-border bg-surface sm:mt-0 sm:flex`}
      >
        {/* 品牌搜索 */}
        <div className="flex flex-col gap-1 min-w-[160px] flex-1">
          <Label
            htmlFor="brand"
            className="text-xs text-text-secondary"
          >
            Brand
          </Label>
          <Input
            id="brand"
            placeholder="e.g. BMW, Toyota"
            value={brand}
            onChange={(e) => updateFilter("brand", e.target.value)}
          />
        </div>

        {/* 最低价格 */}
        <div className="flex flex-col gap-1 min-w-[100px] flex-1">
          <Label
            htmlFor="minPrice"
            className="text-xs text-text-secondary"
          >
            Min Price
          </Label>
          <Input
            id="minPrice"
            placeholder="Min"
            type="number"
            value={minPrice}
            onChange={(e) => updateFilter("minPrice", e.target.value)}
          />
        </div>

        {/* 最高价格 */}
        <div className="flex flex-col gap-1 min-w-[100px] flex-1">
          <Label
            htmlFor="maxPrice"
            className="text-xs text-text-secondary"
          >
            Max Price
          </Label>
          <Input
            id="maxPrice"
            placeholder="Max"
            type="number"
            value={maxPrice}
            onChange={(e) => updateFilter("maxPrice", e.target.value)}
          />
        </div>

        {/* 新增年份过滤 */}
        {/* 最小年份 */}
        <div className="flex flex-col gap-1 min-w-[100px] flex-1">
          <Label
            htmlFor="minYear"
            className="text-xs text-text-secondary"
          >
            Min Year
          </Label>
          <Input
            id="minYear"
            placeholder="e.g. 2015"
            type="number"
            value={minYear}
            onChange={(e) => updateFilter("minYear", e.target.value)}
          />
        </div>

        {/* 最大年份 */}
        <div className="flex flex-col gap-1 min-w-[100px] flex-1">
          <Label
            htmlFor="maxYear"
            className="text-xs text-text-secondary"
          >
            Max Year
          </Label>
          <Input
            id="maxYear"
            placeholder="e.g. 2023"
            type="number"
            value={maxYear}
            onChange={(e) => updateFilter("maxYear", e.target.value)}
          />
        </div>

        {/* 清除按钮：只在有过滤条件时显示，与输入框底部对齐 */}
        {hasFilters && (
          <Button
            variant="outline"
            onClick={clearFilters}
            className="flex items-center gap-1.5 self-end text-text-secondary"
          >
            <X className="h-3.5 w-3.5" />
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}

export default CarFilters;
