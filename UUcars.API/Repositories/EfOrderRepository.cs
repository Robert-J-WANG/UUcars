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

    public async Task<Order> AddAsync(Order order, CancellationToken cancellationToken = default)
    {
        _context.Orders.Add(order);
        await _context.SaveChangesAsync(cancellationToken);
        return order;
    }

    public async Task<Order?> GetByIdAsync(int id, CancellationToken cancellationToken = default)
    {
        return await _context.Orders
            .Include(o => o.Car)
            .ThenInclude(c => c.Images) // 封面图：询盘详情和各操作的返回值都带上
            .Include(o => o.Buyer)
            .Include(o => o.Seller)
            .FirstOrDefaultAsync(o => o.Id == id, cancellationToken);
    }

    public async Task<Order> UpdateAsync(Order order, CancellationToken cancellationToken = default)
    {
        _context.Orders.Update(order);
        await _context.SaveChangesAsync(cancellationToken);
        return order;
    }

    public async Task<(List<Order> Orders, int TotalCount)> GetByBuyerAsync(
        int buyerId,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default)
    {
        var query = _context.Orders
            .AsNoTracking() // ✅ 只读
            //.Include(o => o.Car)
            //.Include(o => o.Seller)
            .Where(o => o.BuyerId == buyerId);

        var totalCount = await query.CountAsync(cancellationToken);

        var orders = await query
            .OrderByDescending(o => o.CreatedAt)
            .Skip((page - 1) * pageSize)
            .Take(pageSize)
            .Select(o => new Order // ✅ 投影
            {
                Id = o.Id,
                CarId = o.CarId,
                BuyerId = o.BuyerId,
                SellerId = o.SellerId,
                Price = o.Price,
                Status = o.Status,
                CreatedAt = o.CreatedAt,
                UpdatedAt = o.UpdatedAt,
                // Car：只取列表展示需要的字段（不含 Description）
                Car = new Car
                {
                    Id = o.Car.Id,
                    Title = o.Car.Title,
                    Brand = o.Car.Brand,
                    Year = o.Car.Year,
                    // 车辆状态：前端据此判断能否打开车辆详情页
                    Status = o.Car.Status,
                    Images = o.Car.Images
                        .OrderBy(i => i.SortOrder)
                        .Take(1)
                        .ToList()
                },
                // 买家查"我买的"，关心卖家是谁
                Seller = new User
                {
                    Id = o.Seller.Id,
                    Username = o.Seller.Username
                }
                // Buyer 不需要（就是自己）
            })
            .ToListAsync(cancellationToken);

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

    public async Task<(List<Order> Orders, int TotalCount)> GetBySellerAsync(
        int sellerId,
        int page,
        int pageSize,
        CancellationToken cancellationToken = default)
    {
        var query = _context.Orders
            .AsNoTracking() // ✅ 只读
            //.Include(o => o.Car)
            //.Include(o => o.Buyer)
            .Where(o => o.SellerId == sellerId);

        var totalCount = await query.CountAsync(cancellationToken);

        var orders = await query
            .OrderByDescending(o => o.CreatedAt)
            .Skip((page - 1) * pageSize)
            .Take(pageSize)
            .Select(o => new Order // ✅ 投影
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
                    // 车辆状态：前端据此判断能否打开车辆详情页
                    Status = o.Car.Status,
                    Images = o.Car.Images
                        .OrderBy(i => i.SortOrder)
                        .Take(1)
                        .ToList()
                },
                // 卖家查"我卖的"，关心买家是谁
                Buyer = new User
                {
                    Id = o.Buyer.Id,
                    Username = o.Buyer.Username
                }
                // Seller 不需要（就是自己）
            })
            .ToListAsync(cancellationToken);

        return (orders, totalCount);
    }

    public async Task<bool> HasOpenEnquiryAsync(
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

    public async Task<List<Order>> GetOpenByCarAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        // 不加 AsNoTracking：调用方要修改这些询盘的状态，并和车辆的变更一起保存
        return await _context.Orders
            .Where(o => o.CarId == carId && o.Status == OrderStatus.Pending)
            .ToListAsync(cancellationToken);
    }

    public async Task<Dictionary<int, string>> GetFirstMessagesAsync(
        List<int> orderIds,
        CancellationToken cancellationToken = default)
    {
        // 和 GetReviewedOrderIdsAsync 一样：一次查询取回这一页订单的数据，不逐条查询。
        // 按创建时间排序后，每个订单取最早的一条，就是买家发起询盘时写的那句话
        var messages = await _context.Messages
            .AsNoTracking()
            .Where(m => orderIds.Contains(m.OrderId))
            .OrderBy(m => m.CreatedAt)
            .ThenBy(m => m.Id)
            .Select(m => new { m.OrderId, m.Body })
            .ToListAsync(cancellationToken);

        return messages
            .GroupBy(m => m.OrderId)
            .ToDictionary(g => g.Key, g => g.First().Body);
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
}