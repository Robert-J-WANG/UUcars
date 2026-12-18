using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Repositories;

namespace UUcars.Tests.Fakes;

public class FakeOrderRepository : IOrderRepository
{
    private readonly Dictionary<int, Order> _store = new();
    private int _nextId = 1;

    public Task<Order> AddAsync(Order order, CancellationToken cancellationToken = default)
    {
        order.Id = _nextId++;
        _store[order.Id] = order;
        return Task.FromResult(order);
    }

    public Task<Order?> GetByIdAsync(int id, CancellationToken cancellationToken = default)
    {
        _store.TryGetValue(id, out var order);
        return Task.FromResult(order);
    }

    public Task<Order> UpdateAsync(Order order, CancellationToken cancellationToken = default)
    {
        _store[order.Id] = order;
        return Task.FromResult(order);
    }

    public Task<(List<Order> Orders, int TotalCount)> GetByBuyerAsync(
        int buyerId, int page, int pageSize,
        CancellationToken cancellationToken = default)
    {
        var result = _store.Values
            .Where(o => o.BuyerId == buyerId)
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

    public Task<(List<Order> Orders, int TotalCount)> GetBySellerAsync(
        int sellerId, int page, int pageSize,
        CancellationToken cancellationToken = default)
    {
        var result = _store.Values
            .Where(o => o.SellerId == sellerId)
            .ToList();
        return Task.FromResult((result, result.Count));
    }

    public Task<bool> HasOpenEnquiryAsync(
        int carId, int buyerId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_store.Values.Any(o =>
            o.CarId == carId && o.BuyerId == buyerId && o.Status == OrderStatus.Pending));
    }

    public Task<List<Order>> GetOpenByCarAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_store.Values
            .Where(o => o.CarId == carId && o.Status == OrderStatus.Pending)
            .ToList());
    }

    // 测试中用 SeedFirstMessage 给订单设置第一条消息
    private readonly Dictionary<int, string> _firstMessages = new();

    public void SeedFirstMessage(int orderId, string body) => _firstMessages[orderId] = body;

    public Task<Dictionary<int, string>> GetFirstMessagesAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_firstMessages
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

    public void Seed(Order order)
    {
        if (order.Id == 0) order.Id = _nextId++;
        _store[order.Id] = order;
    }
}