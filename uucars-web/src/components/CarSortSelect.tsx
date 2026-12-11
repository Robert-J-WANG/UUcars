// src/components/CarSortSelect.tsx
import { ChevronDown } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { CarSort } from "@/types";
import { readCarSort } from "@/lib/carSort";

const SORT_LABELS: Record<CarSort, string> = {
  [CarSort.Newest]: "Newest listed",
  [CarSort.PriceAsc]: "Price: low to high",
  [CarSort.PriceDesc]: "Price: high to low",
  [CarSort.YearDesc]: "Year: newest first",
};

// 车辆列表的排序控件：和筛选条件一样保存在 URL 参数里，
// 刷新页面或分享链接时排序方式不会丢失
export default function CarSortSelect() {
  const [searchParams, setSearchParams] = useSearchParams();
  const sort = readCarSort(searchParams.get("sort"));

  const handleChange = (value: CarSort) => {
    const next = new URLSearchParams(searchParams);
    // 默认排序不写进 URL，保持链接简洁
    if (value === CarSort.Newest) next.delete("sort");
    else next.set("sort", value);
    // 排序变了，结果的顺序也变了：回到第 1 页
    next.delete("page");
    setSearchParams(next);
  };

  return (
    // 用原生 select：键盘操作、手机上的系统选择器都不需要额外代码
    <label className="flex items-center gap-2 text-sm text-text-secondary">
      Sort by
      <span className="relative">
        {/* appearance-none 隐藏浏览器自带的箭头（它的位置无法调整、离右边框太近），
            改用下面的图标，pr-9 给图标留出空间。
            焦点只改变边框颜色、不加外圈：浏览器把 select 的鼠标焦点也当作需要显示焦点样式，
            外圈会在选择完成后一直留着 */}
        <select
          value={sort}
          onChange={(e) => handleChange(e.target.value as CarSort)}
          className="h-9 appearance-none rounded-md border border-border-strong bg-surface pl-3 pr-9 text-sm text-text-primary
                     focus-visible:border-primary focus-visible:outline-none"
        >
          {Object.values(CarSort).map((value) => (
            <option key={value} value={value}>
              {SORT_LABELS[value]}
            </option>
          ))}
        </select>
        <ChevronDown
          className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-secondary"
          aria-hidden="true"
        />
      </span>
    </label>
  );
}
