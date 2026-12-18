using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Repositories;

namespace UUcars.Tests.Fakes;

public class FakeOrderRepository : IOrderRepository
{
    private readonly Dictionary<int, Order> _store = new();
    private int _nextId = 1;

    public Task<Order?> GetByIdAsync(int id, CancellationToken cancellationToken = default)
    {
        _store.TryGetValue(id, out var order);
        return Task.FromResult(order);
    }

    public Task<(List<Order> Orders, int TotalCount)> GetByBuyerAsync(
        int buyerId, OrderStatus? status, int page, int pageSize,
        CancellationToken cancellationToken = default)
    {
        var result = _store.Values
            .Where(o => o.BuyerId == buyerId && (!status.HasValue || o.Status == status.Value))
            .ToList();
        return Task.FromResult((result, result.Count));
    }

    public Task<(List<Order> Orders, int TotalCount)> GetBySellerAsync(
        int sellerId, OrderStatus? status, int page, int pageSize,
        CancellationToken cancellationToken = default)
    {
        var result = _store.Values
            .Where(o => o.SellerId == sellerId && (!status.HasValue || o.Status == status.Value))
            .ToList();
        return Task.FromResult((result, result.Count));
    }

    public Task<(List<Order> Orders, int TotalCount)> GetByParticipantAsync(
        int userId, string role, int page, int pageSize,
        CancellationToken cancellationToken = default)
    {
        var result = _store.Values
            .Where(o => role switch
            {
                ConversationRoles.Buying => o.BuyerId == userId,
                ConversationRoles.Selling => o.SellerId == userId,
                _ => o.BuyerId == userId || o.SellerId == userId
            })
            .ToList();
        return Task.FromResult((result, result.Count));
    }

    // 测试中用 MarkReviewed 标记已评价的订单
    private readonly HashSet<int> _reviewedOrderIds = new();

    public void MarkReviewed(int orderId) => _reviewedOrderIds.Add(orderId);

    public Task<HashSet<int>> GetReviewedOrderIdsAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(orderIds.Where(id => _reviewedOrderIds.Contains(id)).ToHashSet());
    }

    public Task<bool> HasOpenConversationAsync(
        int carId, int buyerId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_store.Values.Any(o =>
            o.CarId == carId && o.BuyerId == buyerId && o.Status == OrderStatus.Pending));
    }

    public Task<int?> GetOpenConversationIdAsync(
        int carId, int buyerId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_store.Values
            .Where(o => o.CarId == carId && o.BuyerId == buyerId && o.Status == OrderStatus.Pending)
            .Select(o => (int?)o.Id)
            .FirstOrDefault());
    }

    public Task<List<Order>> GetOpenByCarAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_store.Values
            .Where(o => o.CarId == carId && o.Status == OrderStatus.Pending)
            .ToList());
    }

    // 测试中用 SeedLastMessage 给订单设置最新的一条消息
    private readonly Dictionary<int, LastMessageInfo> _lastMessages = new();

    public void SeedLastMessage(int orderId, string body, DateTime createdAt, int senderId) =>
        _lastMessages[orderId] = new LastMessageInfo(body, createdAt, senderId);

    public Task<Dictionary<int, LastMessageInfo>> GetLastMessagesAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_lastMessages
            .Where(pair => orderIds.Contains(pair.Key))
            .ToDictionary(pair => pair.Key, pair => pair.Value));
    }

    // 测试中用 SeedUnreadCount 设置某个订单的未读消息数
    private readonly Dictionary<int, int> _unreadCounts = new();

    public void SeedUnreadCount(int orderId, int count) => _unreadCounts[orderId] = count;

    public Task<Dictionary<int, int>> GetUnreadCountsAsync(
        List<int> orderIds,
        int userId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_unreadCounts
            .Where(pair => orderIds.Contains(pair.Key))
            .ToDictionary(pair => pair.Key, pair => pair.Value));
    }

    public Task<int> CountUnreadMessagesAsync(
        int userId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_unreadCounts.Values.Sum());
    }

    public void Seed(Order order)
    {
        if (order.Id == 0) order.Id = _nextId++;
        _store[order.Id] = order;
    }
}
