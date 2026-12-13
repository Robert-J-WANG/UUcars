// src/components/SellerBanner.tsx
import { Link } from "react-router-dom";
import { ArrowRight, BadgeCheck, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
// 静态图片：放在 src/assets/seller-banner.jpg
// Vite 构建时会在文件名里加上 hash（如 seller-banner.a3f2c1.jpg），但不会压缩图片
import sellerImg from "@/assets/seller-banner.jpg";

export default function SellerBanner() {
  return (
    <div
      className="overflow-hidden rounded-lg flex flex-col sm:flex-row bg-accent-light border border-border"
    >
      {/* ── 左侧：图片 ──
          固定高度，图片用 object-cover 填满，不变形
          sm 以下隐藏图片，只显示文字（小屏空间有限）     */}
      <div className="relative hidden sm:block sm:w-[42%] shrink-0">
        <img
          src={sellerImg}
          alt="Sell your car"
          loading="lazy"
          fetchPriority="low"
          // 高度撑满右侧内容区，由右侧 padding 决定
          className="h-full min-h-[200px] w-full object-cover"
        />
        {/* 蒙层：从左到右渐变成面板的浅粉色，图片和右侧文字区自然衔接，
            不再是一条生硬的分界线 */}
        <div
          className="absolute inset-0 bg-linear-to-r from-transparent via-transparent to-accent-light"
          aria-hidden="true"
        />
      </div>

      {/* ── 右侧：说明文字 + CTA ──
          文案只描述 UUcars 已实现的卖车流程：
          免费发布、可保存草稿、Admin 审核通过后才公开。
          不写无法证明的数字（如买家数量），也不套用其他平台的宣传语。 */}
      <div className="flex flex-col justify-center gap-8 px-8 py-8">
        <div>
          <h2
            className="section-title mb-2 text-xl"
          >
            Selling your car? List it on UUcars.
          </h2>
          <p
            className="text-sm leading-relaxed text-text-secondary"
          >
            Add the details and photos, save a draft whenever you need to, and
            submit when you are ready. Every listing is reviewed before it goes
            live, so buyers can browse with confidence.
          </p>
        </div>

        {/* 两个亮点：与上面的流程说明对应 */}
        <div className="flex flex-wrap gap-10">
          {[
            { icon: BadgeCheck, text: "Free to list" },
            { icon: ShieldCheck, text: "Reviewed before publishing" },
          ].map(({ icon: Icon, text }) => (
            <span
              key={text}
              className="flex items-center gap-1.5 text-sm font-medium text-text-secondary"
            >
              <Icon
                className="h-4 w-4 text-accent"
              />
              {text}
            </span>
          ))}
        </div>

        {/* CTA 按钮：和导航栏的 "Sell a Car" 一样，卖车相关的操作用品牌红（accent） */}
        <div>
          <Button asChild variant="accent">
            <Link to="/cars/new">
              Start a listing
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
