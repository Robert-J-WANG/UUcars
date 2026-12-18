using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.DTOs.Requests;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;

namespace UUcars.API.Repositories;

public class EfCarRepository : ICarRepository
{
    private readonly AppDbContext _context;

    public EfCarRepository(AppDbContext context)
    {
        _context = context;
    }

    public async Task<Car> AddAsync(Car car, CancellationToken cancellationToken = default)
    {
        _context.Add(car);
        await _context.SaveChangesAsync(cancellationToken);
        return car;
    }

    public async Task<Car?> GetByIdAsync(int id, CancellationToken cancellationToken = default)
    {
        return await _context.Cars
            .Include(c => c.Seller) // 同时加载 Seller 导航属性
            .FirstOrDefaultAsync(c => c.Id == id, cancellationToken);
    }

    public async Task<Car> UpdateAsync(Car car, CancellationToken cancellationToken = default)
    {
        _context.Cars.Update(car);
        await _context.SaveChangesAsync(cancellationToken);
        return car;
    }

    public async Task<(List<Car> Cars, int TotalCount)> GetPagedAsync(
        CarStatus status,
        CarQueryRequest request,
        CancellationToken cancellationToken = default)
    {
        // 构建基础查询（此时还没有执行 SQL，只是在构建 IQueryable）
        // 从 status 过滤开始构建 IQueryable
        // 后续每一个 Where 都是在已有的查询基础上追加条件，
        // 最终 EF Core 会把所有条件合并成一条 SQL 语句
        var query = _context.Cars
            .AsNoTracking() // ✅ 只读查询，关闭变更追踪
            // ✅ 不再用 Include，改用下面的 Select 投影
            .Where(c => c.Status == status);

        // 品牌过滤：只有传了 Brand 才追加这个条件
        // string.IsNullOrWhiteSpace：同时处理 null、空字符串、纯空格的情况
        if (!string.IsNullOrWhiteSpace(request.Brand))
            // Contains + ToLower：大小写不敏感的模糊匹配
            // 比如搜 "bmw" 能匹配 "BMW"、"Bmw"
            // EF Core 会把这个翻译成 SQL 的 LIKE '%bmw%'（在 SQL Server 里不区分大小写）
            query = query.Where(c => c.Brand.Contains(request.Brand.ToLower()));

        // 价格区间：MinPrice 和 MaxPrice 各自独立，可以只传其中一个
        if (request.MinPrice.HasValue) query = query.Where(c => c.Price >= request.MinPrice.Value);

        if (request.MaxPrice.HasValue) query = query.Where(c => c.Price <= request.MaxPrice.Value);

        if (request.MinYear.HasValue) query = query.Where(c => c.Year >= request.MinYear.Value);

        if (request.MaxYear.HasValue) query = query.Where(c => c.Year <= request.MaxYear.Value);


        // 到这里 query 还是 IQueryable，所有 Where 条件都还没有执行 SQL
        // CountAsync 触发第一次数据库查询：SELECT COUNT(*) WHERE ...（含所有过滤条件）
        var totalCount = await query.CountAsync(cancellationToken);

        // 在同一个 query 基础上加分页，执行第二次查询取数据
        // 两次查询共享同一个 WHERE 条件，保证 totalCount 和数据是一致的

        var page = request.Page;
        var pageSize = Math.Min(50, request.PageSize);

        // 排序：Sort 已经过白名单验证，这里只把每个值对应到一种排序。
        // 价格或年份相同时再按发布时间排序，保证分页时每一页的结果稳定、不重复
        var ordered = request.Sort switch
        {
            CarSortOptions.PriceAsc => query.OrderBy(c => c.Price).ThenByDescending(c => c.CreatedAt),
            CarSortOptions.PriceDesc => query.OrderByDescending(c => c.Price).ThenByDescending(c => c.CreatedAt),
            CarSortOptions.YearDesc => query.OrderByDescending(c => c.Year).ThenByDescending(c => c.CreatedAt),
            _ => query.OrderByDescending(c => c.CreatedAt) // 默认：最新发布的在前
        };

        var cars = await ordered
            .Skip((page - 1) * pageSize)
            .Take(pageSize)
            .Select(c => new Car // ✅ 投影，只取需要的字段
            {
                Id = c.Id,
                Title = c.Title,
                Brand = c.Brand,
                Model = c.Model,
                Year = c.Year,
                Price = c.Price,
                Mileage = c.Mileage,
                Status = c.Status,
                SellerId = c.SellerId,
                CreatedAt = c.CreatedAt,
                UpdatedAt = c.UpdatedAt,
                Seller = new User { Id = c.Seller.Id, Username = c.Seller.Username },
                Images = c.Images
                    .OrderBy(i => i.SortOrder)
                    .Take(1) // ✅ 只取封面图，不加载全部图片
                    .ToList()
            })
            .ToListAsync(cancellationToken);

        // C# 元组语法：(变量名: 值, 变量名: 值)
        return (cars, totalCount);
    }

    public async Task<(List<Car> Cars, int TotalCount)> GetBySellerAsync(
        int sellerId,
        CarQueryRequest request,
        CancellationToken cancellationToken = default)
    {
        var query = _context.Cars
            .AsNoTracking() // ✅ 只读查询，关闭变更追踪
            //.Include(c => c.Seller)  // 使用投影select
            //.Include(c => c.Images)
            .Where(c => c.SellerId == sellerId);
        // 注意：这里没有过滤 Status，返回卖家所有状态的车辆
        // 但排除逻辑删除的车辆——卖家也不需要看到已删除的车
        // 如果将来需要显示已删除的车，可以单独加一个接口

        if (!string.IsNullOrWhiteSpace(request.Brand))
            query = query.Where(c => c.Brand.Contains(request.Brand.ToLower()));

        if (request.MinPrice.HasValue) query = query.Where(c => c.Price >= request.MinPrice.Value);

        if (request.MaxPrice.HasValue) query = query.Where(c => c.Price <= request.MaxPrice.Value);

        if (request.MinYear.HasValue) query = query.Where(c => c.Year >= request.MinYear.Value);

        if (request.MaxYear.HasValue) query = query.Where(c => c.Year <= request.MaxYear.Value);

        // 去掉逻辑删除的车（卖家视角也不需要看到已删除的车）
        query = query.Where(c => c.Status != CarStatus.Deleted);

        var totalCount = await query.CountAsync(cancellationToken);

        var page = request.Page;
        var pageSize = Math.Min(50, request.PageSize);

        var cars = await query
            .OrderByDescending(c => c.CreatedAt)
            .Skip((page - 1) * pageSize)
            .Take(pageSize)
            // 使用投影，只取需要的字段
            .Select(c => new Car
            {
                Id = c.Id,
                Title = c.Title,
                Brand = c.Brand,
                Model = c.Model,
                Year = c.Year,
                Price = c.Price,
                Mileage = c.Mileage,
                Status = c.Status,
                SellerId = c.SellerId,
                CreatedAt = c.CreatedAt,
                UpdatedAt = c.UpdatedAt,
                Seller = new User
                {
                    Id = c.Seller.Id,
                    Username = c.Seller.Username
                },
                Images = c.Images
                    .OrderBy(i => i.SortOrder)
                    .Take(1)
                    .ToList(),
                // 成交的对话：车主用它回看和买家的聊天。一辆车最多一个已完成的订单
                Orders = c.Orders
                    .Where(o => o.Status == OrderStatus.Completed)
                    .Select(o => new Order { Id = o.Id, Status = o.Status })
                    .ToList()
            })
            .ToListAsync(cancellationToken);

        return (cars, totalCount);
    }


    public async Task<Car?> GetDetailByIdAsync(int id, CancellationToken cancellationToken = default)
    {
        return await _context.Cars
            .Include(c => c.Seller)
            .Include(c => c.Images) // 同时加载图片列表
            // 只加载已完成的订单：车主查看已售车辆时要跳到成交的对话
            .Include(c => c.Orders.Where(o => o.Status == OrderStatus.Completed))
            .FirstOrDefaultAsync(c => c.Id == id, cancellationToken);
    }
}