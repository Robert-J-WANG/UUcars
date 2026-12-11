// src/lib/format.ts
// 全站统一的显示格式（新西兰习惯）。
// 页面不再各自调用 toLocaleString()：不传地区参数时，结果取决于访问者的浏览器设置，
// 同一个价格在不同电脑上可能显示成不同格式。

// Intl 格式化器创建成本较高，在模块里创建一次，之后重复使用
const priceFormatter = new Intl.NumberFormat("en-NZ", {
  style: "currency",
  currency: "NZD",
  maximumFractionDigits: 0,
});
const numberFormatter = new Intl.NumberFormat("en-NZ");
const dateFormatter = new Intl.DateTimeFormat("en-NZ", {
  day: "numeric",
  month: "short",
  year: "numeric",
});
const relativeFormatter = new Intl.RelativeTimeFormat("en-NZ", {
  numeric: "auto", // 1 天前显示 "yesterday" 而不是 "1 day ago"
});

const DAY_MS = 24 * 60 * 60 * 1000;

// 18000 → "$18,000"
export function formatPrice(value: number): string {
  return priceFormatter.format(value);
}

// 110000 → "110,000 km"
export function formatMileage(km: number): string {
  return `${numberFormatter.format(km)} km`;
}

// "2026-12-12T00:30:00Z" → "12 Dec 2026"
export function formatDate(isoDate: string): string {
  return dateFormatter.format(new Date(isoDate));
}

// 发布时间：今天 → "today"，3 天前 → "3 days ago"，更早按月、年显示
// now 参数只为测试传入固定时间，页面里不需要传
export function formatRelativeTime(isoDate: string, now = Date.now()): string {
  const days = Math.floor((now - new Date(isoDate).getTime()) / DAY_MS);
  if (days < 30) return relativeFormatter.format(-days, "day");
  if (days < 365) return relativeFormatter.format(-Math.floor(days / 30), "month");
  return relativeFormatter.format(-Math.floor(days / 365), "year");
}
