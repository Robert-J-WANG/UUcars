namespace UUcars.API.Entities;

// relatedId 对订单相关的通知是对话（订单）的 Id，点击后进入对应的对话页
public static class NotificationTypes
{
    public const string CarApproved = "CarApproved"; // → 车辆详情页
    public const string CarRejected = "CarRejected"; // → 车辆编辑页
    public const string NewOrder = "NewOrder"; // 买家发起了新对话 → 对话页
    public const string OrderCancelled = "OrderCancelled"; // 买家关闭了对话 → 对话页

    public const string ConversationClosed = "ConversationClosed"; // 对话被关闭（卖家关闭或车辆已售出）→ 对话页
    public const string ListingWithdrawn = "ListingWithdrawn"; // 卖家撤回车辆，对话随之关闭 → 对话页
    public const string ListingTakenDown = "ListingTakenDown"; // Admin 下架车辆，发给卖家 → 车辆编辑页
    public const string SaleConfirmed = "SaleConfirmed"; // 卖家确认把车卖给你 → 对话页
}
