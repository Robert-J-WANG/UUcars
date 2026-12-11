namespace UUcars.API.DTOs.Responses;

public class OrderResponse
{
    public int Id { get; set; }
    public int CarId { get; set; }
    public string CarTitle { get; set; } = string.Empty;

    // 车辆封面图（排序第一的图片），车辆没有图片时为 null
    public string? CarCoverImageUrl { get; set; }
    public int BuyerId { get; set; }
    public string BuyerUsername { get; set; } = string.Empty;
    public int SellerId { get; set; }
    public string SellerUsername { get; set; } = string.Empty;

    // 锁定的成交价格（创建订单时从车辆复制过来）
    public decimal Price { get; set; }
    public string Status { get; set; } = string.Empty;
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }

    // 这笔订单是否已有评价。前端据此决定是否显示评价入口；
    // 能否评价仍由 ReviewService 校验（买家本人、订单已完成、每单一次）
    public bool HasReview { get; set; }
}