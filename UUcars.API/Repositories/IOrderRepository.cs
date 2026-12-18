using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public interface IOrderRepository
{
    Task<Order> AddAsync(Order order, CancellationToken cancellationToken = default);
    Task<Order?> GetByIdAsync(int id, CancellationToken cancellationToken = default);
    Task<Order> UpdateAsync(Order order, CancellationToken cancellationToken = default);

    // 买家视角：查询某用户作为买家的订单列表
    Task<(List<Order> Orders, int TotalCount)> GetByBuyerAsync(
        int buyerId,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default);

    // 从给定的订单 Id 中找出已有评价的订单，用于订单列表的 HasReview
    Task<HashSet<int>> GetReviewedOrderIdsAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default);

    // 卖家视角：查询某用户作为卖家的订单列表
    Task<(List<Order> Orders, int TotalCount)> GetBySellerAsync(
        int sellerId,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default);

    // 这个买家对这辆车是否已有未关闭（Pending）的询盘
    Task<bool> HasOpenEnquiryAsync(
        int carId,
        int buyerId,
        CancellationToken cancellationToken = default);

    // 某辆车所有未关闭的询盘。返回被跟踪的实体，调用方修改状态后由同一个 DbContext 一起保存
    Task<List<Order>> GetOpenByCarAsync(
        int carId,
        CancellationToken cancellationToken = default);

    // 从给定的订单 Id 中取出各自的第一条消息（Id → 内容），用于订单列表的 FirstMessage
    Task<Dictionary<int, string>> GetFirstMessagesAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default);

    // 每个订单里 userId 还没读的消息条数（对方发的、ReadAt 为空），用于订单列表的 UnreadCount。
    // 没有未读消息的订单不在结果里
    Task<Dictionary<int, int>> GetUnreadCountsAsync(
        List<int> orderIds,
        int userId,
        CancellationToken cancellationToken = default);
}