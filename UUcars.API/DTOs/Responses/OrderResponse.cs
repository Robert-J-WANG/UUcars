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

    // 车辆的挂牌价：询盘时从车辆复制，卖家确认成交时更新为当时的挂牌价
    public decimal Price { get; set; }
    public string Status { get; set; } = string.Empty;
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }

    // 车辆当前的状态。前端据此判断能否打开车辆详情页（只有 Published 对所有人可见）
    public string CarStatus { get; set; } = string.Empty;

    // 买家发起询盘时写的第一条消息。只有订单列表和询盘详情会填充，其余接口返回 null
    public string? FirstMessage { get; set; }

    // 这个询盘里，当前用户还没读的消息条数（对方发的、ReadAt 为空）。
    // 只有订单列表和询盘详情会填充，其余接口返回 0
    public int UnreadCount { get; set; }

    // 这笔订单是否已有评价。前端据此决定是否显示评价入口；
    // 能否评价仍由 ReviewService 校验（买家本人、订单已完成、每单一次）
    public bool HasReview { get; set; }
}