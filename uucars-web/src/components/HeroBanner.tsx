// src/components/HeroBanner.tsx
// 职责：品牌定位 + 搜索框（品牌、价格等快捷入口在 PopularSearches 区块）
// 背景：用户提供的图片 + 主题色蒙层压在上面，文字在最顶层

import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
// 背景图：放在 src/assets/hero-bg.jpg
// 替换成你自己的图片文件名即可，支持 .jpg / .png / .webp
import heroBg from "@/assets/hero-bg.jpg";

export default function HeroBanner() {
  const navigate = useNavigate();
  const [input, setInput] = useState("");

  // 搜索跳到车辆列表页：输入了品牌就按品牌筛选，没有输入就查看全部车辆。
  // URLSearchParams 负责把输入转成合法的 URL 参数（例如空格、特殊字符）
  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const brand = input.trim();
    if (brand) {
      const params = new URLSearchParams({ brand });
      navigate(`/cars?${params}`);
    } else {
      navigate("/cars");
    }
  };

  return (
    // 手机端 Hero 左右铺满屏幕（-mx-4），-mt-8 抵消 main 的上内边距，
    // 否则导航栏和 Hero 之间会露出一条页面底色
    <div className="relative -mx-4 -mt-8 overflow-hidden sm:mx-0 sm:mt-0 sm:rounded-lg">
      {/* ── 第一层：背景图片 ── */}
      <img
        src={heroBg}
        alt=""
        aria-hidden="true"
        loading="eager"
        fetchPriority="high"
        // object-bottom：图片底部对齐 Hero 底部。车在原图底部正中间，
        // 居中裁剪会把车裁掉；换图时根据图片内容调整（如 object-center）
        className="absolute inset-0 h-full w-full object-cover object-bottom"
      />

      {/* ── 第二层：蒙层 ──
          中间深、上下浅：中间是标题和说明文字，需要足够的对比度；
          顶部和底部浅一些，让海水的颜色和搜索框下方沙滩上的车露出来。
          整块均匀压暗会让画面发灰 */}
      <div className="absolute inset-0 bg-linear-to-b from-primary/30 via-primary/55 to-primary/20" />

      {/* ── 第四层：内容（文字 / 搜索框 / 标签） ── */}
      <div className="relative px-4 pb-24 pt-12 text-text-inverse">
        <div className="mx-auto max-w-2xl text-center">
          {/* 小标签 */}
          <div
            className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-primary/40 px-3 py-1 text-xs font-medium text-white/90"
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
            {/* 白字 + 品牌红的粗下划线，突出 "in New Zealand" */}
            <em
              className="not-italic underline decoration-accent decoration-4 underline-offset-8"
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
              {/* 首页最关键的操作，用品牌红（accent） */}
              <Button type="submit" variant="accent" className="shrink-0">
                Search
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
