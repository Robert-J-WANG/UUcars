using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;

namespace UUcars.API.Repositories;

public class EfOrderRepository : IOrderRepository
{
    private readonly AppDbContext _context;

    public EfOrderRepository(AppDbContext context)
    {
        _context = context;
    }

    public async Task<Order?> GetByIdAsync(int id, CancellationToken cancellationToken = default)
    {
        return await _context.Orders
            .Include(o => o.Car)
            .ThenInclude(c => c.Images) // 封面图：对话详情和各操作的返回值都带上
            .Include(o => o.Buyer)
            .Include(o => o.Seller)
            .FirstOrDefaultAsync(o => o.Id == id, cancellationToken);
    }

    public async Task<(List<Order> Orders, int TotalCount)> GetByBuyerAsync(
        int buyerId,
        OrderStatus? status,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default)
    {
        var query = _context.Orders
            .AsNoTracking() // 只读
            .Where(o => o.BuyerId == buyerId);

        if (status.HasValue)
            query = query.Where(o => o.Status == status.Value);

        var totalCount = await query.CountAsync(cancellationToken);
        var orders = await ProjectPageAsync(
            query.OrderByDescending(o => o.CreatedAt), page, pageSize, cancellationToken);

        return (orders, totalCount);
    }

    public async Task<(List<Order> Orders, int TotalCount)> GetBySellerAsync(
        int sellerId,
        OrderStatus? status,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default)
    {
        var query = _context.Orders
            .AsNoTracking() // 只读
            .Where(o => o.SellerId == sellerId);

        if (status.HasValue)
            query = query.Where(o => o.Status == status.Value);

        var totalCount = await query.CountAsync(cancellationToken);
        var orders = await ProjectPageAsync(
            query.OrderByDescending(o => o.CreatedAt), page, pageSize, cancellationToken);

        return (orders, totalCount);
    }

    public async Task<(List<Order> Orders, int TotalCount)> GetByParticipantAsync(
        int userId,
        string role,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default)
    {
        IQueryable<Order> query = _context.Orders.AsNoTracking();

        // 按角色筛选：用 switch 在查询之外决定条件，EF 只需要翻译被选中的那一个
        query = role switch
        {
            ConversationRoles.Buying => query.Where(o => o.BuyerId == userId),
            ConversationRoles.Selling => query.Where(o => o.SellerId == userId),
            _ => query.Where(o => o.BuyerId == userId || o.SellerId == userId)
        };

        var totalCount = await query.CountAsync(cancellationToken);

        // 按最近一条消息的时间排序；还没有消息的对话用创建时间。
        // 子查询取这个对话里最大的消息时间，一次查询完成排序，不逐条读取
        var ordered = query
            .OrderByDescending(o => _context.Messages
                .Where(m => m.OrderId == o.Id)
                .Max(m => (DateTime?)m.CreatedAt) ?? o.CreatedAt)
            .ThenByDescending(o => o.Id);

        var orders = await ProjectPageAsync(ordered, page, pageSize, cancellationToken);

        return (orders, totalCount);
    }

    public async Task<HashSet<int>> GetReviewedOrderIdsAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default)
    {
        // Order 实体没有指向 Review 的导航属性，这里直接查 Reviews 表：
        // 一次查询拿到这一页订单里有评价的 OrderId，不需要修改表结构
        var reviewedIds = await _context.Reviews
            .AsNoTracking()
            .Where(r => orderIds.Contains(r.OrderId))
            .Select(r => r.OrderId)
            .ToListAsync(cancellationToken);

        return reviewedIds.ToHashSet();
    }

    public async Task<bool> HasOpenConversationAsync(
        int carId,
        int buyerId,
        CancellationToken cancellationToken = default)
    {
        return await _context.Orders
            .AsNoTracking()
            .AnyAsync(o => o.CarId == carId
                           && o.BuyerId == buyerId
                           && o.Status == OrderStatus.Pending, cancellationToken);
    }

    public async Task<int?> GetOpenConversationIdAsync(
        int carId,
        int buyerId,
        CancellationToken cancellationToken = default)
    {
        // 只取 Id：用 (int?) 转换，没有匹配的行时返回 null，而不是 0
        return await _context.Orders
            .AsNoTracking()
            .Where(o => o.CarId == carId
                        && o.BuyerId == buyerId
                        && o.Status == OrderStatus.Pending)
            .Select(o => (int?)o.Id)
            .FirstOrDefaultAsync(cancellationToken);
    }

    public async Task<List<Order>> GetOpenByCarAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        // 不加 AsNoTracking：调用方要修改这些对话的状态，并和车辆的变更一起保存
        return await _context.Orders
            .Where(o => o.CarId == carId && o.Status == OrderStatus.Pending)
            .ToListAsync(cancellationToken);
    }

    public async Task<Dictionary<int, LastMessageInfo>> GetLastMessagesAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default)
    {
        // 和 GetReviewedOrderIdsAsync 一样：一次查询取回这一页订单的数据，不逐条查询。
        // 按时间从新到旧排序后，每个订单取最前面的一条，就是对话里最新的消息
        var messages = await _context.Messages
            .AsNoTracking()
            .Where(m => orderIds.Contains(m.OrderId))
            .OrderByDescending(m => m.CreatedAt)
            .ThenByDescending(m => m.Id)
            .Select(m => new { m.OrderId, m.Body, m.CreatedAt, m.SenderId })
            .ToListAsync(cancellationToken);

        return messages
            .GroupBy(m => m.OrderId)
            .ToDictionary(
                g => g.Key,
                g => new LastMessageInfo(g.First().Body, g.First().CreatedAt, g.First().SenderId));
    }

    public async Task<Dictionary<int, int>> GetUnreadCountsAsync(
        List<int> orderIds,
        int userId,
        CancellationToken cancellationToken = default)
    {
        // 一次分组统计取回这一页所有订单的未读数，不逐条查询
        var rows = await _context.Messages
            .AsNoTracking()
            .Where(m => orderIds.Contains(m.OrderId) && m.SenderId != userId && m.ReadAt == null)
            .GroupBy(m => m.OrderId)
            .Select(g => new { OrderId = g.Key, Count = g.Count() })
            .ToListAsync(cancellationToken);

        return rows.ToDictionary(r => r.OrderId, r => r.Count);
    }

    public async Task<int> CountUnreadMessagesAsync(
        int userId,
        CancellationToken cancellationToken = default)
    {
        // 我参与的对话（作为买家或卖家）里，对方发的、还没读的消息总数
        return await _context.Messages
            .AsNoTracking()
            .CountAsync(m => m.SenderId != userId
                             && m.ReadAt == null
                             && (m.Order.BuyerId == userId || m.Order.SellerId == userId),
                cancellationToken);
    }

    // 三种列表共用的分页和投影。
    // 只取列表展示需要的字段（车辆不含 Description，用户只取 Id 和用户名，车辆只取排序第一的一张图片）；
    // 买家和卖家的用户名都投影出来，调用方不需要区分当前用户是哪一方
    private static async Task<List<Order>> ProjectPageAsync(
        IOrderedQueryable<Order> ordered,
        int page,
        int pageSize,
        CancellationToken cancellationToken)
    {
        return await ordered
            .Skip((page - 1) * pageSize)
            .Take(pageSize)
            .Select(o => new Order
            {
                Id = o.Id,
                CarId = o.CarId,
                BuyerId = o.BuyerId,
                SellerId = o.SellerId,
                Price = o.Price,
                Status = o.Status,
                CreatedAt = o.CreatedAt,
                UpdatedAt = o.UpdatedAt,
                Car = new Car
                {
                    Id = o.Car.Id,
                    Title = o.Car.Title,
                    Brand = o.Car.Brand,
                    Year = o.Car.Year,
                    Price = o.Car.Price, // 未结束的对话显示它
                    // 车辆状态：前端据此判断能否打开车辆详情页
                    Status = o.Car.Status,
                    Images = o.Car.Images
                        .OrderBy(i => i.SortOrder)
                        .Take(1)
                        .ToList()
                },
                Buyer = new User
                {
                    Id = o.Buyer.Id,
                    Username = o.Buyer.Username
                },
                Seller = new User
                {
                    Id = o.Seller.Id,
                    Username = o.Seller.Username
                }
            })
            .ToListAsync(cancellationToken);
    }
}
