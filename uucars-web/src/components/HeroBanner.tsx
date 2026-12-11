// src/components/HeroBanner.tsx
// 职责：品牌定位 + 搜索框 + 热门品牌标签
// 背景：用户提供的图片 + 主题色蒙层压在上面，文字在最顶层

import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
// 背景图：放在 src/assets/hero-bg.jpg
// 替换成你自己的图片文件名即可，支持 .jpg / .png / .webp
import heroBg from "@/assets/hero-bg.jpg";

const POPULAR_BRANDS = [
  "Toyota",
  "Honda",
  "BMW",
  "Mercedes",
  "Mazda",
  "Nissan",
  "Ford",
  "Subaru",
];

// 价格快捷入口：按预算浏览，写入现有的 maxPrice 筛选参数
const PRICE_SHORTCUTS = [
  { label: "Under $5k", maxPrice: 5000 },
  { label: "Under $10k", maxPrice: 10000 },
  { label: "Under $20k", maxPrice: 20000 },
];

// 品牌标签和价格标签共用的样式
const TAG_CLASS =
  "rounded-full border border-white/20 bg-white/15 px-3 py-1 text-xs font-medium text-white/90 transition-all duration-150 hover:scale-105";

export default function HeroBanner() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [input, setInput] = useState("");

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    const current = Object.fromEntries(searchParams.entries());
    delete current["page"];
    setSearchParams({ ...current, brand: input.trim() });
    setInput("");
  };

  // Hero 只在没有任何筛选条件的首页显示，选了品牌后 Hero 就隐藏了，
  // 所以这里不需要“选中”样式，也不需要“再点一次取消”
  const handleBrandTag = (brand: string) => {
    const current = Object.fromEntries(searchParams.entries());
    delete current["page"];
    current["brand"] = brand;
    setSearchParams(current);
  };

  const handlePriceTag = (maxPrice: number) => {
    const current = Object.fromEntries(searchParams.entries());
    delete current["page"];
    current["maxPrice"] = String(maxPrice);
    setSearchParams(current);
  };

  return (
    <div className="relative -mx-4 overflow-hidden sm:mx-0 sm:rounded-xl">
      {/* ── 第一层：背景图片 ── */}
      <img
        src={heroBg}
        alt=""
        aria-hidden="true"
        loading="eager"
        fetchPriority="high"
        // object-center 控制图片焦点，根据图片内容调整
        // 比如人物在右侧就用 object-right
        className="absolute inset-0 h-full w-full object-cover object-center"
      />

      {/* ── 第二层：蒙层 ──
          用原来的渐变背景色作为蒙层，opacity 控制透明度
          opacity 越高图片越暗/越被遮住；越低图片越清晰
          这里设 0.5，让图片隐约可见但文字对比度仍然足够  */}
      <div className="absolute inset-0 bg-linear-135 from-primary to-primary-light opacity-50" />

      {/* ── 第四层：内容（文字 / 搜索框 / 标签） ── */}
      <div className="relative px-4 py-14 text-text-inverse">
        <div className="mx-auto max-w-2xl text-center">
          {/* 小标签 */}
          <div
            className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/12 px-3 py-1 text-xs font-medium text-white/90"
          >
            <span>↗</span>
            New Zealand's trusted car marketplace
          </div>

          {/* 主标题 */}
          <h1
            className="mb-3 text-3xl leading-tight sm:text-4xl"
          >
            {/* JSX 会删掉跨行的空白；小屏隐藏 <br> 后，没有这个空格
                两段文字会连成 "Carin"，所以显式保留一个空格。 */}
            Find Your Perfect Car{" "}
            <br className="hidden sm:block" />
            <em
              className="not-italic text-accent-hover"
            >
              in New Zealand
            </em>
          </h1>

          <p
            className="mb-8 text-base text-white/85 sm:text-lg"
          >
            Browse quality pre-owned vehicles from trusted sellers across NZ.
            Simple, secure, and transparent.
          </p>

          {/* 搜索框 */}
          <form onSubmit={handleSearch} className="mx-auto max-w-xl">
            <div
              className="flex overflow-hidden rounded-lg bg-white/95 p-1.5 shadow-lg"
            >
              <div className="flex flex-1 items-center gap-2 px-3">
                <Search
                  className="h-4 w-4 shrink-0 text-text-muted"
                />
                <input
                  type="text"
                  placeholder="Search by brand..."
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  className="flex-1 bg-transparent text-sm outline-none placeholder:opacity-60 text-text-primary"
                />
                {input && (
                  <button
                    type="button"
                    onClick={() => setInput("")}
                    className="shrink-0 opacity-40 hover:opacity-70 transition-opacity"
                  >
                    <X
                      className="h-3.5 w-3.5 text-text-muted"
                    />
                  </button>
                )}
              </div>
              <Button
                type="submit"
                size="sm"
                className="shrink-0 rounded-lg"
              >
                Search
              </Button>
            </div>
          </form>

          {/* 热门品牌标签 */}
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {POPULAR_BRANDS.map((brand) => (
              <button
                key={brand}
                onClick={() => handleBrandTag(brand)}
                className={TAG_CLASS}
              >
                {brand}
              </button>
            ))}
          </div>

          {/* 价格快捷入口 */}
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            {PRICE_SHORTCUTS.map(({ label, maxPrice }) => (
              <button
                key={maxPrice}
                onClick={() => handlePriceTag(maxPrice)}
                className={TAG_CLASS}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
