using UUcars.API.Entities;
using UUcars.API.Entities.Enums;

namespace UUcars.API.Repositories;

// 一个对话里最新的一条消息：正文、发送时间和发送人（界面据此在预览里给自己发的消息加 "You:"）
public record LastMessageInfo(string Body, DateTime CreatedAt, int SenderId);

public interface IOrderRepository
{
    // 读取对话时带上车辆（含图片）、买家和卖家。返回被跟踪的实体：
    // 调用方修改状态后由同一个 DbContext 保存，不需要单独的 Update；新对话也由服务层直接添加并保存
    Task<Order?> GetByIdAsync(int id, CancellationToken cancellationToken = default);

    // 买家视角：查询某用户作为买家的订单列表。status 不为 null 时只返回该状态的订单
    Task<(List<Order> Orders, int TotalCount)> GetByBuyerAsync(
        int buyerId,
        OrderStatus? status,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default);

    // 卖家视角：查询某用户作为卖家的订单列表。status 不为 null 时只返回该状态的订单
    Task<(List<Order> Orders, int TotalCount)> GetBySellerAsync(
        int sellerId,
        OrderStatus? status,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default);

    // 对话收件箱：某用户参与的全部对话（作为买家或卖家）。
    // role 是 ConversationRoles 里的 all、buying 或 selling；按最近一条消息的时间从新到旧排序，
    // 还没有消息的对话按创建时间排序
    Task<(List<Order> Orders, int TotalCount)> GetByParticipantAsync(
        int userId,
        string role,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default);

    // 从给定的订单 Id 中找出已有评价的订单，用于订单列表的 HasReview
    Task<HashSet<int>> GetReviewedOrderIdsAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default);

    // 这个买家对这辆车是否已有未关闭（Pending）的对话
    Task<bool> HasOpenConversationAsync(
        int carId,
        int buyerId,
        CancellationToken cancellationToken = default);

    // 这个买家在这辆车上未关闭对话的 Id；没有则为 null。
    // 同一个买家在同一辆车上最多一个未关闭对话（唯一索引保证），所以结果是确定的
    Task<int?> GetOpenConversationIdAsync(
        int carId,
        int buyerId,
        CancellationToken cancellationToken = default);

    // 某辆车所有未关闭的对话。返回被跟踪的实体，调用方修改状态后由同一个 DbContext 一起保存
    Task<List<Order>> GetOpenByCarAsync(
        int carId,
        CancellationToken cancellationToken = default);

    // 从给定的订单 Id 中取出各自最新的一条消息（Id → 消息），用于订单列表的 LastMessage。
    // 还没有消息的订单不在结果里
    Task<Dictionary<int, LastMessageInfo>> GetLastMessagesAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default);

    // 每个订单里 userId 还没读的消息条数（对方发的、ReadAt 为空），用于订单列表的 UnreadCount。
    // 没有未读消息的订单不在结果里
    Task<Dictionary<int, int>> GetUnreadCountsAsync(
        List<int> orderIds,
        int userId,
        CancellationToken cancellationToken = default);

    // userId 参与的所有对话里还没读的消息总数，用于顶栏 Messages 图标上的红标
    Task<int> CountUnreadMessagesAsync(
        int userId,
        CancellationToken cancellationToken = default);
}
