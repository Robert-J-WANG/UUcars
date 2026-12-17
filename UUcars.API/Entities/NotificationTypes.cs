namespace UUcars.API.Entities;

public static class NotificationTypes
{
    public const string CarApproved = "CarApproved"; // → 车辆详情页
    public const string CarRejected = "CarRejected"; // → 车辆编辑页
    public const string NewOrder = "NewOrder"; // 新询盘 → 销售列表
    public const string OrderCancelled = "OrderCancelled"; // 买家撤回询盘 → 销售列表

    public const string EnquiryClosed = "EnquiryClosed"; // 询盘被关闭（卖家关闭或车辆已售给他人）→ 购买列表
    public const string SaleConfirmed = "SaleConfirmed"; // 卖家确认把车卖给你 → 购买列表
}