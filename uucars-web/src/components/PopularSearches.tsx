// src/components/PopularSearches.tsx
import { Link } from "react-router-dom";
import { CarFront, Tag } from "lucide-react";

// 新西兰二手车市场上常见的品牌
const BRANDS = ["Toyota", "Mazda", "Nissan", "Honda", "Subaru", "Suzuki"];

// 按预算浏览：使用车辆列表页现有的 maxPrice 筛选参数
const BUDGETS = [
  { label: "Under $5k", maxPrice: 5000 },
  { label: "Under $10k", maxPrice: 10000 },
  { label: "Under $20k", maxPrice: 20000 },
];

// 每个入口的样式：放在浅灰面板里，所以入口本身用白色区分；
// 悬停时边框变成品牌红，并轻微上浮
const TILE_CLASS =
  "flex items-center justify-center gap-2 rounded-lg border border-border bg-surface px-4 py-3 text-sm font-medium text-text-primary shadow-sm transition hover:-translate-y-0.5 hover:border-accent";

// 首页的快捷浏览：点击后直接打开带筛选条件的车辆列表页
export default function PopularSearches() {
  return (
    // 整个区块是一块浅灰面板，和上下区块分开
    <section className="space-y-6 rounded-lg border border-border bg-primary-light p-6 sm:p-8">
      <div className="space-y-1">
        <p className="eyebrow">Start here</p>
        <h2 className="section-title text-xl">Popular searches</h2>
        {/* 标题下的短红线：装饰，让区块标题更醒目 */}
        <div className="mt-2 h-1 w-10 rounded-full bg-accent" aria-hidden="true" />
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-medium text-text-secondary">Browse by brand</h3>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {BRANDS.map((brand) => (
            <Link key={brand} to={`/cars?brand=${brand}`} className={TILE_CLASS}>
              <CarFront className="h-4 w-4 text-accent" aria-hidden="true" />
              {brand}
            </Link>
          ))}
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-medium text-text-secondary">Browse by budget</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {BUDGETS.map(({ label, maxPrice }) => (
            <Link key={maxPrice} to={`/cars?maxPrice=${maxPrice}`} className={TILE_CLASS}>
              <Tag className="h-4 w-4 text-accent" aria-hidden="true" />
              {label}
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}
