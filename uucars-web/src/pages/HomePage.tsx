// src/pages/HomePage.tsx
import HeroBanner from "@/components/HeroBanner";
import LatestCarousel from "@/components/LatestCarousel";
import PopularSearches from "@/components/PopularSearches";
import SellerBanner from "@/components/SellerBanner";
import WhyUUcars from "@/components/WhyUUcars";

// 首页：搜索入口（Hero）→ 快捷浏览 → 最新发布的车辆 → 平台卖点 → 卖车入口。
// 前三块都是找车的入口，从精准到宽泛排列：用户点 "View all" 离开首页之前，
// 已经看过按品牌、按预算浏览这些更快的入口。
// 完整的车辆列表、筛选和排序在 /cars 页面；三个入口都会跳到那里
export default function HomePage() {
  return (
    <div className="space-y-10 sm:space-y-14">
      <HeroBanner />
      <PopularSearches />
      <LatestCarousel />
      <WhyUUcars />
      <SellerBanner />
    </div>
  );
}
