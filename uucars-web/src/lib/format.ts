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
const monthYearFormatter = new Intl.DateTimeFormat("en-NZ", {
  month: "long",
  year: "numeric",
});
const dateTimeFormatter = new Intl.DateTimeFormat("en-NZ", {
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});
const shortDateFormatter = new Intl.DateTimeFormat("en-NZ", {
  day: "numeric",
  month: "short",
});
const relativeFormatter = new Intl.RelativeTimeFormat("en-NZ", {
  numeric: "auto", // 1 天前显示 "yesterday" 而不是 "1 day ago"
});

const DAY_MS = 24 * 60 * 60 * 1000;

// API 返回的时间是 UTC，但从数据库读出后没有时区标记，例如 "2026-12-11T20:33:06"。
// 浏览器会把没有标记的字符串当成本地时间，在新西兰会差 13 小时；
// 所以末尾没有 "Z" 时先补上，按 UTC 解析（与 AdminDashboardPage 的做法一致）
export function parseApiDate(isoDate: string): Date {
  return new Date(isoDate.endsWith("Z") ? isoDate : `${isoDate}Z`);
}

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
  return dateFormatter.format(parseApiDate(isoDate));
}

// "2026-12-12T00:30:00Z" → "12 Dec, 1:30 pm"（对话里每条消息的发送时间，按浏览器所在时区显示）
export function formatDateTime(isoDate: string): string {
  return dateTimeFormatter.format(parseApiDate(isoDate));
}

// 消息列表里的短时间：刚刚 → "now"，5 分钟前 → "5 min"，2 小时前 → "2 h"，3 天前 → "3 d"，
// 一周以上显示日期 "12 Dec"。now 参数只为测试传入固定时间，页面里不需要传
export function formatShortRelativeTime(isoDate: string, now = Date.now()): string {
  const sent = parseApiDate(isoDate);
  const minutes = Math.floor((now - sent.getTime()) / 60_000);
  // 小于 1 分钟，或者电脑时钟比服务器稍慢导致时间为负
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} d`;
  return shortDateFormatter.format(sent);
}

// "2026-08-01T00:00:00Z" → "August 2026"（卖家主页的 Member since）
export function formatMonthYear(isoDate: string): string {
  return monthYearFormatter.format(parseApiDate(isoDate));
}

// 发布时间：今天 → "today"，3 天前 → "3 days ago"，更早按月、年显示
// now 参数只为测试传入固定时间，页面里不需要传
export function formatRelativeTime(isoDate: string, now = Date.now()): string {
  const days = Math.floor((now - parseApiDate(isoDate).getTime()) / DAY_MS);
  if (days < 30) return relativeFormatter.format(-days, "day");
  if (days < 365) return relativeFormatter.format(-Math.floor(days / 30), "month");
  return relativeFormatter.format(-Math.floor(days / 365), "year");
}
