// src/components/WhyUUcars.tsx
import { Heart, ShieldCheck, Star } from "lucide-react";

// 只写 UUcars 已经实现的功能，不写无法证明的数字或还没有的服务。
// "免费发布" 已经在下方的卖车横幅里，这里不重复
const REASONS = [
  {
    icon: ShieldCheck,
    title: "Every listing is reviewed",
    description: "Listings are checked by our team before they go live.",
  },
  {
    icon: Star,
    title: "Sellers rated by real buyers",
    description: "Only buyers who completed a purchase can review the seller.",
  },
  {
    icon: Heart,
    title: "Save cars you like",
    description: "Keep a shortlist of saved cars and come back to it any time.",
  },
];

// 首页的 "Why UUcars"：三个卖点。
// 上面的 Popular searches 是白色面板，下面的卖车横幅是浅粉色面板，
// 这里用浅灰色面板（和详情页的相似车辆区块同一种背景），三块面板颜色不同，边界清楚。
// 首页的面板一律用纯色；渐变只用在图片的蒙层上（Hero、卖车横幅）
export default function WhyUUcars() {
  return (
    <section className="space-y-8 rounded-lg border border-border bg-primary-light p-6 sm:p-8">
      {/* 标题和其他区块一样左对齐 */}
      <div className="space-y-1">
        <p className="eyebrow">Why UUcars</p>
        <h2 className="section-title text-xl">Buy and sell with confidence</h2>
        {/* 标题下的短红线：装饰，让区块标题更醒目 */}
        <div className="mt-2 h-1 w-10 rounded-full bg-accent" aria-hidden="true" />
      </div>

      <div className="grid grid-cols-1 gap-8 sm:grid-cols-3">
        {REASONS.map(({ icon: Icon, title, description }) => (
          <div key={title} className="space-y-3">
            {/* 圆形白底图标：和页面里其他直角方块区分开 */}
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface shadow-sm">
              <Icon className="h-5 w-5 text-accent" aria-hidden="true" />
            </div>
            <h3 className="card-title">{title}</h3>
            <p className="text-sm text-text-secondary">{description}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
