// src/lib/carSort.ts
import { CarSort } from "@/types";

// URL 里的 sort 参数可能被手动改成任意值：不在白名单里就按默认排序处理，
// 避免把无效值发给 API（API 会返回 400）
export function readCarSort(value: string | null): CarSort {
  return Object.values(CarSort).includes(value as CarSort)
    ? (value as CarSort)
    : CarSort.Newest;
}
