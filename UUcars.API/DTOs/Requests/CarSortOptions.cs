namespace UUcars.API.DTOs.Requests;

// 公开车辆列表允许的排序方式。
// 用固定的白名单而不是让客户端传任意字段名：
// 1. 不会按客户端指定的任意列排序（例如没有索引的列）；
// 2. 排序值是缓存 Key 的一部分，取值有限，缓存条目的数量也是有限的
public static class CarSortOptions
{
    public const string Newest = "newest";
    public const string PriceAsc = "price-asc";
    public const string PriceDesc = "price-desc";
    public const string YearDesc = "year-desc";
}
