// src/components/CarGrid.tsx
import type { ReactNode } from "react";

// 车辆卡片网格：首页、My Listings、Saved Cars 和它们的骨架屏共用，
// 保证卡片宽度、间距和断点在所有列表里一致。
// justify-items-center 配合 CarCard 的 max-w-sm：卡片在格子里居中，不会被拉伸；
// 中等宽度下整体限制在 max-w-3xl，避免两列卡片之间留出很大的空隙。
export default function CarGrid({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto grid w-full max-w-3xl grid-cols-1 justify-items-center gap-6 sm:grid-cols-2 xl:max-w-none xl:grid-cols-3">
      {children}
    </div>
  );
}
