## Step 57 · 数据库查询诊断与索引优化

### 这一步做什么

现在进入 V3——让系统在真实负载下表现得更好。

V3 的第一步不是加新功能，而是**先把地基打牢**：找出现有查询的性能瓶颈，用正确的索引修复它。

为什么从这里开始？

因为现在 `Cars` 表还很小（几十条数据），查询快不快没有感知。但数据量涨到几万条之后，没有索引的查询会从几毫秒劣化到几秒。这种问题越晚发现越难改——等到用户投诉再加索引，已经损失了信任。在 V3 开始时解决，是正确的时机。



### 1. 切出 V3 的第一个功能分支

```bash
git checkout develop
git checkout -b feature/v3-query-optimization
git push -u origin feature/v3-query-optimization
```



### 2. 先理解：查询为什么会变慢

在写任何代码之前，先把"查询变慢的本质原因"想清楚。

数据库里的表，本质上就是一堆行存在磁盘上。当你执行：

```sql
SELECT * FROM Cars WHERE Brand = 'BMW'
```

如果没有索引，数据库只能做一件事：**从第一行读到最后一行，逐行检查 Brand 是不是 BMW**。这叫 **Table Scan（全表扫描）**。1000 行扫 1000 次，10 万行扫 10 万次，线性增长。

**索引是什么?**

-  索引就像一本书的目录。是一张"附加的映射表"，存的是 **值 → 行位置** 的对应关系，查询时先查这张映射表，拿到行号，再直接跳过去取数据。

有了索引，数据库会维护一个额外的数据结构（B-Tree），按 Brand 排好序，查询时直接跳到 BMW 的位置。这叫 **Index Seek（索引查找）**。10 万行也只需要几次比较，时间复杂度从 O(n) 变成 O(log n)。

**数字感受：**

```
Table Scan  10万行  ≈  50-500ms
Index Seek  10万行  ≈  0.1-1ms
```

差距是 100 倍量级。



### 3. 找出 UUcars 里的慢查询

现在来看我们的具体代码，找出哪些查询在数据量大时会出问题。

打开 `UUcars.API/Repositories/EfCarRepository.cs`，看 `GetPagedAsync` 方法：

```csharp
var query = _context.Cars
    .Include(c => c.Seller)
    .Include(c => c.Images)
    .Where(c => c.Status == status);      // ← 过滤 Status

// 搜索过滤
if (!string.IsNullOrWhiteSpace(request.Brand))
{
    query = query.Where(c => c.Brand.Contains(request.Brand));  // ← 品牌搜索
}
if (request.MinPrice.HasValue)
{
    query = query.Where(c => c.Price >= request.MinPrice.Value); // ← 价格过滤
}
if (request.MaxPrice.HasValue)
{
    query = query.Where(c => c.Price <= request.MaxPrice.Value);
}
```

**问题一：`Status` 字段没有索引**

`GET /cars` 每次都要过滤 `Status = 'Published'`，是系统最高频的查询。但 `Status` 字段目前只有一个普通列，查询时全表扫描。

**问题二：`Brand` 用了 `Contains`（即 SQL `LIKE '%bmw%'`）**

`LIKE '%xxx%'` 前面有通配符，索引无法利用，必须全表扫描。这是一个暂时接受的权衡——V3 的 Step 65 会用全文搜索彻底解决，现在先加前缀索引。

**问题三：`Price` 区间查询没有索引**

`Price >= X AND Price <= Y` 这类范围查询，有了索引可以快很多。

**问题四：`GetBySellerAsync` 按 `SellerId` 过滤也没有索引**

卖家查自己的车辆列表，`WHERE SellerId = X`，如果卖家多了，这个查询也会慢。



### 4. 什么是复合索引，为什么顺序重要

在加索引之前，先理解一个关键概念：**复合索引（Composite Index）**。

```sql
-- 单列索引
CREATE INDEX IX_Cars_Status ON Cars (Status)

-- 复合索引
CREATE INDEX IX_Cars_Status_CreatedAt ON Cars (Status, CreatedAt DESC)
```

复合索引的字段顺序非常重要，遵循一个原则：

**等值查询的字段放前面，范围查询和排序的字段放后面。**

为什么？因为 B-Tree 索引是按顺序排的。如果把 `Status` 放第一位（等值：`= 'Published'`），`CreatedAt` 放第二位（排序：`ORDER BY CreatedAt DESC`），那么 `Status = 'Published'` 的所有行已经按 `CreatedAt` 排好了序，查询可以直接利用索引排序，不需要额外的排序操作。

如果顺序反过来（`CreatedAt, Status`），等值查询就必须扫整个索引。

**UUcars 的查询模式：**

```
最常见查询：WHERE Status = 'Published' ORDER BY CreatedAt DESC
→ 复合索引：(Status, CreatedAt DESC)

带品牌过滤：WHERE Status = 'Published' AND Brand LIKE 'BMW%'
→ 复合索引：(Status, Brand)

价格范围：WHERE Status = 'Published' AND Price >= X AND Price <= Y
→ 复合索引：(Status, Price)

卖家查询：WHERE SellerId = X AND Status != 'Deleted' ORDER BY CreatedAt DESC
→ 复合索引：(SellerId, Status, CreatedAt DESC)
```



### 5. 用 EF Core Fluent API 添加索引

EF Core 里添加索引有两种方式：Data Annotations（`[Index]` attribute）和 Fluent API。我们用 Fluent API，原因和 Step 06 一样：保持实体类干净，配置集中管理。

打开 `UUcars.API/Configurations/CarConfiguration.cs`，在现有代码末尾添加索引配置：

```csharp
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using UUcars.API.Entities;

namespace UUcars.API.Configurations;

public class CarConfiguration : IEntityTypeConfiguration<Car>
{
    public void Configure(EntityTypeBuilder<Car> builder)
    {
        // ── 原有字段配置（不变）──────────────────────────────────────
        builder.Property(c => c.Title)
            .IsRequired()
            .HasMaxLength(100);

        builder.Property(c => c.Brand)
            .IsRequired()
            .HasMaxLength(50);

        builder.Property(c => c.Model)
            .IsRequired()
            .HasMaxLength(50);

        builder.Property(c => c.Year)
            .IsRequired();

        builder.Property(c => c.Price)
            .IsRequired()
            .HasColumnType("decimal(18,2)");

        builder.Property(c => c.Mileage)
            .IsRequired();

        builder.Property(c => c.Description)
            .HasMaxLength(2000);

        builder.Property(c => c.Status)
            .IsRequired()
            .HasMaxLength(20)
            .HasConversion<string>();

        builder.Property(c => c.CreatedAt)
            .IsRequired();

        builder.Property(c => c.UpdatedAt)
            .IsRequired();

        builder.HasOne(c => c.Seller)
            .WithMany(u => u.Cars)
            .HasForeignKey(c => c.SellerId)
            .OnDelete(DeleteBehavior.Restrict);

        // ── 索引配置（V3 新增）───────────────────────────────────────

        // 索引 1：Status + CreatedAt
        // 用途：GET /cars 列表（最高频查询）
        //   WHERE Status = 'Published' ORDER BY CreatedAt DESC
        // Status 放前面（等值过滤），CreatedAt 放后面（排序）
        // IsDescending(false, true)：Status 升序，CreatedAt 降序
        builder.HasIndex(c => new { c.Status, c.CreatedAt })
            .HasDatabaseName("IX_Cars_Status_CreatedAt")
            .IsDescending(false, true);

        // 索引 2：Status + Brand
        // 用途：按品牌搜索
        //   WHERE Status = 'Published' AND Brand LIKE 'BMW%'
        // 注意：LIKE '%BMW%' 无法利用索引，但 LIKE 'BMW%'（前缀匹配）可以
        // 这个索引对前缀搜索有效，对包含搜索（Contains）无效
        // Step 65 会用全文索引彻底解决，现在先加着
        builder.HasIndex(c => new { c.Status, c.Brand })
            .HasDatabaseName("IX_Cars_Status_Brand");

        // 索引 3：Status + Price
        // 用途：价格区间过滤
        //   WHERE Status = 'Published' AND Price >= X AND Price <= Y
        builder.HasIndex(c => new { c.Status, c.Price })
            .HasDatabaseName("IX_Cars_Status_Price");

        // 索引 4：SellerId + Status + CreatedAt
        // 用途：卖家查自己的车辆列表
        //   WHERE SellerId = X AND Status != 'Deleted' ORDER BY CreatedAt DESC
        builder.HasIndex(c => new { c.SellerId, c.Status, c.CreatedAt })
            .HasDatabaseName("IX_Cars_SellerId_Status_CreatedAt")
            .IsDescending(false, false, true);
    }
}
```



### 6. 生成并执行 Migration

索引配置写好了，用 Migration 把它应用到数据库：

```bash
# 在项目根目录执行
dotnet ef migrations add AddCarIndexes --project UUcars.API/UUcars.API.csproj

# 确认 Docker SQL Server 在运行
docker ps | grep uucars

# 执行 Migration
dotnet ef database update --project UUcars.API/UUcars.API.csproj
```

执行完之后，打开数据库客户端，在 `Cars` 表上查看索引，应该能看到 4 个新索引：

```
IX_Cars_Status_CreatedAt
IX_Cars_Status_Brand
IX_Cars_Status_Price
IX_Cars_SellerId_Status_CreatedAt
```



### 7. 查看 Migration 文件，理解它做了什么

打开刚生成的 Migration 文件（类似 `20250101_AddCarIndexes.cs`），在 `Up` 方法里会看到：

```csharp
protected override void Up(MigrationBuilder migrationBuilder)
{
    migrationBuilder.CreateIndex(
        name: "IX_Cars_Status_CreatedAt",
        table: "Cars",
        columns: new[] { "Status", "CreatedAt" },
        descending: new[] { false, true });

    migrationBuilder.CreateIndex(
        name: "IX_Cars_Status_Brand",
        table: "Cars",
        columns: new[] { "Status", "Brand" });

    // ...
}

protected override void Down(MigrationBuilder migrationBuilder)
{
    // Down 方法：回滚时自动删除索引
    migrationBuilder.DropIndex(name: "IX_Cars_Status_CreatedAt", table: "Cars");
    // ...
}
```

这和 V1 建表时的 Migration 结构完全一样——EF Core 自动生成了 `CREATE INDEX` 语句，`Down` 方法里有对应的 `DROP INDEX`，随时可以回滚。



### 8. EF Core 的查询优化：`AsNoTracking` 和投影

除了索引，还有两个代码层面的优化，不需要改数据库，但能显著减少内存占用和响应时间。

#### 8.1 只读查询加 `AsNoTracking()`

EF Core 默认对查询出来的实体开启**变更追踪（Change Tracking）**——它会在内存里记录每个实体的原始状态，方便后续调用 `SaveChangesAsync` 时检测哪些字段改了。

但列表查询（GET /cars、GET /cars/my-listings）只是读数据，不会修改，完全不需要变更追踪。关掉它可以节省内存，提升查询速度约 10-30%。

打开 `UUcars.API/Repositories/EfCarRepository.cs`，在 `GetPagedAsync` 和 `GetBySellerAsync` 里加 `AsNoTracking()`：

```csharp
public async Task<(List<Car> Cars, int TotalCount)> GetPagedAsync(
    CarStatus status,
    CarQueryRequest request,
    CancellationToken cancellationToken = default)
{
    var query = _context.Cars
        .AsNoTracking()              // ✅ 只读查询，关闭变更追踪
        .Include(c => c.Seller)
        .Include(c => c.Images)
        .Where(c => c.Status == status);

    // 过滤条件不变...
```

```csharp
public async Task<(List<Car> Cars, int TotalCount)> GetBySellerAsync(
    int sellerId,
    CarQueryRequest query,
    CancellationToken cancellationToken = default)
{
    var queryable = _context.Cars
        .AsNoTracking()              // ✅ 同上
        .Include(c => c.Seller)
        .Include(c => c.Images)
        .Where(c => c.SellerId == sellerId)
        .Where(c => c.Status != CarStatus.Deleted);

    // 其余不变...
```

> **什么时候不能用 `AsNoTracking()`？**
> 增删改操作之前的查询不能用。比如 `GetByIdAsync` 查出实体后要修改状态，EF Core 需要追踪它。`GetPagedAsync` 和 `GetBySellerAsync` 只是列表查询，可以安全加。

#### 8.2 列表查询用 `Select` 投影，只取需要的字段

`GetPagedAsync` 现在会加载 Car 实体的所有字段，包括 `Description`（2000字）。但列表页的卡片根本不显示 Description，这 2000 字是纯粹的浪费。

用 `Select` 只取卡片需要的字段：

```csharp
var cars = await query
    .OrderByDescending(c => c.CreatedAt)
    .Skip((page - 1) * pageSize)
    .Take(pageSize)
    // ✅ 投影：只取卡片需要的字段，Description 不加载
    // EF Core 会生成 SELECT Id, Title, Brand, ... 而不是 SELECT *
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
        // 导航属性也可以投影
        Seller = new User
        {
            Id = c.Seller.Id,
            Username = c.Seller.Username,
        },
        // Images 只取第一张（封面图），不加载全部
        Images = c.Images
            .OrderBy(i => i.SortOrder)
            .Take(1)
            .ToList(),
    })
    .ToListAsync(cancellationToken);
```

> **注意：** 投影之后就不需要 `.Include(c => c.Seller)` 和 `.Include(c => c.Images)` 了，因为 `Select` 里已经明确指定了要取哪些字段。两者同时存在会有冲突，所以改用投影后要删掉 `Include`。

完整更新后的 `GetPagedAsync`：

```csharp
public async Task<(List<Car> Cars, int TotalCount)> GetPagedAsync(
    CarStatus status,
    CarQueryRequest request,
    CancellationToken cancellationToken = default)
{
    var query = _context.Cars
        .AsNoTracking()
        // ✅ 不再用 Include，改用下面的 Select 投影
        .Where(c => c.Status == status);

    // 搜索过滤（不变）
    if (!string.IsNullOrWhiteSpace(request.Brand))
        query = query.Where(c => c.Brand.Contains(request.Brand));

    if (request.MinPrice.HasValue)
        query = query.Where(c => c.Price >= request.MinPrice.Value);

    if (request.MaxPrice.HasValue)
        query = query.Where(c => c.Price <= request.MaxPrice.Value);

    if (request.MinYear.HasValue)
        query = query.Where(c => c.Year >= request.MinYear.Value);

    if (request.MaxYear.HasValue)
        query = query.Where(c => c.Year <= request.MaxYear.Value);

    var totalCount = await query.CountAsync(cancellationToken);

    var page = request.Page < 1 ? 1 : request.Page;
    var pageSize = Math.Min(50, request.PageSize < 1 ? 20 : request.PageSize);

    var cars = await query
        .OrderByDescending(c => c.CreatedAt)
        .Skip((page - 1) * pageSize)
        .Take(pageSize)
        .Select(c => new Car                      // ✅ 投影，只取需要的字段
        {
            Id         = c.Id,
            Title      = c.Title,
            Brand      = c.Brand,
            Model      = c.Model,
            Year       = c.Year,
            Price      = c.Price,
            Mileage    = c.Mileage,
            Status     = c.Status,
            SellerId   = c.SellerId,
            CreatedAt  = c.CreatedAt,
            UpdatedAt  = c.UpdatedAt,
            Seller     = new User { Id = c.Seller.Id, Username = c.Seller.Username },
            Images     = c.Images
                           .OrderBy(i => i.SortOrder)
                           .Take(1)              // ✅ 只取封面图，不加载全部图片
                           .ToList(),
        })
        .ToListAsync(cancellationToken);

    return (cars, totalCount);
}
```

完整更新后的 `GetBySellerAsync`：

```ts
// UUcars.API/Repositories/EfCarRepository.cs

// GetBySellerAsync：加 AsNoTracking + Select 投影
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
                .ToList()
        })
        .ToListAsync(cancellationToken);

    return (cars, totalCount);
}


```

注意：EfCarRepository里的其他方法不需要加AsNoTracking和投影

```c#
// ── GetByIdAsync：保持原样，不改
// 原因：查出来之后要修改状态，必须保留 EF Core 变更追踪
// 不加 AsNoTracking，不加投影

// ── GetDetailByIdAsync：保持原样，不改
// 原因：详情页展示用，需要加载完整 Images 列表
// 虽然是只读，但加 AsNoTracking 后如果收藏/下单操作里间接读到这个 Car 对象，会有追踪丢失的隐患
// 保持现状，清晰优于微小的性能收益
```

#### 8.3 其他repository的优化

##### **对于favorite （`EfFavoriteRepository.cs`）来说：**

`GetByUserAsync` 是收藏列表，纯只读展示，加 `AsNoTracking`。

**投影的问题：** `GetByUserAsync` 返回的是 `List<Favorite>`，Favorite 实体本身字段很少（UserId、CarId、CreatedAt），主要内容在导航属性 `Car` 和 `Car.Seller` 里。

这里加投影收益不大（Favorite 自身没有大字段），但可以把 Car 里的 `Description` 排除掉，保持和 `GetPagedAsync` 一致的原则：

```c#
// UUcars.API/Repositories/EfFavoriteRepository.cs

public async Task<(List<Favorite> Favorites, int TotalCount)> GetByUserAsync(
    int userId,
    int page,
    int pageSize,
    CancellationToken cancellationToken = default)
{
    var query = _context.Favorites
        .AsNoTracking()                          // ✅ 只读，关闭变更追踪
        .Where(f => f.UserId == userId);

    var totalCount = await query.CountAsync(cancellationToken);

    var favorites = await query
        .OrderByDescending(f => f.CreatedAt)
        .Skip((page - 1) * pageSize)
        .Take(pageSize)
        // ✅ 投影：Favorite 里的 Car 排除 Description，只取封面图
        .Select(f => new Favorite
        {
            UserId    = f.UserId,
            CarId     = f.CarId,
            CreatedAt = f.CreatedAt,
            Car = new Car
            {
                Id        = f.Car.Id,
                Title     = f.Car.Title,
                Brand     = f.Car.Brand,
                Model     = f.Car.Model,
                Year      = f.Car.Year,
                Price     = f.Car.Price,
                Mileage   = f.Car.Mileage,
                Status    = f.Car.Status,
                SellerId  = f.Car.SellerId,
                CreatedAt = f.Car.CreatedAt,
                UpdatedAt = f.Car.UpdatedAt,
                Seller = new User
                {
                    Id       = f.Car.Seller.Id,
                    Username = f.Car.Seller.Username,
                },
                Images = f.Car.Images
                            .OrderBy(i => i.SortOrder)
                            .Take(1)
                            .ToList(),
            },
        })
        .ToListAsync(cancellationToken);

    return (favorites, totalCount);
}

// ── GetAsync（按联合主键查单条收藏）：保持原样 ────────────────────────────
// 原因：用于判断是否已收藏，结果不做展示，不需要投影
// AddAsync / DeleteAsync：写操作，不加 AsNoTracking
```

##### **对于order（`EfOrderRepository.cs`）来说：**

`GetByBuyerAsync` 和 `GetBySellerAsync` 都是列表查询，加 `AsNoTracking` + 投影。

Order 实体本身没有大字段（Price 是 decimal，不大），但导航属性 Car 里有 `Description`，投影时排除掉：

```c#
// UUcars.API/Repositories/EfOrderRepository.cs

public async Task<(List<Order> Orders, int TotalCount)> GetByBuyerAsync(
    int buyerId,
    int page,
    int pageSize,
    CancellationToken cancellationToken = default)
{
    var query = _context.Orders
        .AsNoTracking()                          // ✅ 只读
        .Where(o => o.BuyerId == buyerId);

    var totalCount = await query.CountAsync(cancellationToken);

    var orders = await query
        .OrderByDescending(o => o.CreatedAt)
        .Skip((page - 1) * pageSize)
        .Take(pageSize)
        .Select(o => new Order                   // ✅ 投影
        {
            Id        = o.Id,
            CarId     = o.CarId,
            BuyerId   = o.BuyerId,
            SellerId  = o.SellerId,
            Price     = o.Price,
            Status    = o.Status,
            CreatedAt = o.CreatedAt,
            UpdatedAt = o.UpdatedAt,
            // Car：只取列表展示需要的字段（不含 Description）
            Car = new Car
            {
                Id    = o.Car.Id,
                Title = o.Car.Title,
                Brand = o.Car.Brand,
                Year  = o.Car.Year,
                Images = o.Car.Images
                            .OrderBy(i => i.SortOrder)
                            .Take(1)
                            .ToList(),
            },
            // 买家查"我买的"，关心卖家是谁
            Seller = new User
            {
                Id       = o.Seller.Id,
                Username = o.Seller.Username,
            },
            // Buyer 不需要（就是自己）
        })
        .ToListAsync(cancellationToken);

    return (orders, totalCount);
}

public async Task<(List<Order> Orders, int TotalCount)> GetBySellerAsync(
    int sellerId,
    int page,
    int pageSize,
    CancellationToken cancellationToken = default)
{
    var query = _context.Orders
        .AsNoTracking()                          // ✅ 只读
        .Where(o => o.SellerId == sellerId);

    var totalCount = await query.CountAsync(cancellationToken);

    var orders = await query
        .OrderByDescending(o => o.CreatedAt)
        .Skip((page - 1) * pageSize)
        .Take(pageSize)
        .Select(o => new Order                   // ✅ 投影
        {
            Id        = o.Id,
            CarId     = o.CarId,
            BuyerId   = o.BuyerId,
            SellerId  = o.SellerId,
            Price     = o.Price,
            Status    = o.Status,
            CreatedAt = o.CreatedAt,
            UpdatedAt = o.UpdatedAt,
            Car = new Car
            {
                Id    = o.Car.Id,
                Title = o.Car.Title,
                Brand = o.Car.Brand,
                Year  = o.Car.Year,
                Images = o.Car.Images
                            .OrderBy(i => i.SortOrder)
                            .Take(1)
                            .ToList(),
            },
            // 卖家查"我卖的"，关心买家是谁
            Buyer = new User
            {
                Id       = o.Buyer.Id,
                Username = o.Buyer.Username,
            },
            // Seller 不需要（就是自己）
        })
        .ToListAsync(cancellationToken);

    return (orders, totalCount);
}

// ── GetByIdAsync（按 ID 查单条订单）：保持原样 ────────────────────────────
// 原因：CancelAsync 查出来之后要修改状态，需要变更追踪
// 不加 AsNoTracking，不加投影
```

#### 8.4 所有方法(读取数据）决策汇总

```
方法                        AsNoTracking  投影    原因
──────────────────────────────────────────────────────────────
Car
  GetPagedAsync             ✅ 已加       ✅ 已加  只读列表
  GetBySellerAsync          ✅ 已加       ✅ 已加  只读列表
  GetByIdAsync              ❌            ❌       写前查询，需要追踪
  GetDetailByIdAsync        ❌            ❌       详情展示，保持清晰

Favorite
  GetByUserAsync            ✅ 已加       ✅ 已加  只读列表
  GetAsync（单条）           ❌            ❌       判断存在，结果不展示

Order
  GetByBuyerAsync           ✅ 已加       ✅ 已加  只读列表
  GetBySellerAsync          ✅ 已加       ✅ 已加  只读列表
  GetByIdAsync              ❌            ❌       写前查询（取消订单）
```



### 9. 验证优化效果

在开发环境里，用 EF Core 日志验证 SQL 确实变了。

Step 03 里配置了 `appsettings.Development.json`：

```json
{
  "Serilog": {
    "MinimumLevel": {
      "Override": {
        "Microsoft.EntityFrameworkCore.Database.Command": "Information"
      }
    }
  }
}
```

启动项目后访问 `GET /cars`，在控制台输出里找 EF Core 生成的 SQL，确认两件事：

**确认1：`SELECT` 里没有 `Description` 字段**

```sql
-- 优化前（SELECT *，把 Description 也取出来）
SELECT [c].[Id], [c].[Title], [c].[Description], [c].[Brand], ...

-- 优化后（投影，Description 不在里面）
SELECT [c].[Id], [c].[Title], [c].[Brand], [c].[Model], [c].[Year], ...
```

**确认2：Images 子查询只取一条**

```sql
-- 优化前（取所有图片）
SELECT [c0].[Id], [c0].[ImageUrl] FROM [CarImages] AS [c0]
WHERE [c0].[CarId] = @carId

-- 优化后（TOP(1) 只取封面图）
SELECT TOP(1) [c0].[Id], [c0].[ImageUrl] FROM [CarImages] AS [c0]
WHERE [c0].[CarId] = @carId ORDER BY [c0].[SortOrder]
```



### 10. 编译和测试

```bash
dotnet build
```

预期：

```
Build succeeded.
    0 Warning(s)
    0 Error(s)
```

```bash
dotnet test
```

所有测试应该仍然通过，不需要改测试——只是查询方式变了，业务逻辑没有变化。



### 11. Git 提交

```bash
git add .
git commit -m "perf: add car indexes + AsNoTracking + select projection for list queries"
git push origin feature/v3-query-optimization

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-query-optimization -m "merge: feature/v3-query-optimization into develop"
git push origin develop
git branch -d feature/v3-query-optimization
git push origin --delete feature/v3-query-optimization
```



### Step 57 完成状态

```
✅ 理解全表扫描 vs 索引查找的本质区别（O(n) vs O(log n)）
✅ 理解复合索引字段顺序的原则（等值在前，范围/排序在后）
✅ CarConfiguration 添加 4 个索引（Status+CreatedAt、Status+Brand、
   Status+Price、SellerId+Status+CreatedAt）
✅ Migration 生成并执行（AddCarIndexes）
✅ GetPagedAsync 加 AsNoTracking + Select 投影（不取 Description，只取封面图）
✅ GetBySellerAsync 加 AsNoTracking
✅ dotnet build 通过，dotnet test 通过
✅ Git commit 完成
```



## Step 58 · 缓存层：从 IMemoryCache 到 Redis

### 这一步做什么

Step 57 用索引解决了"查询本身慢"的问题。这一步解决另一个问题：**重复查询**。

`GET /cars`（公开车辆列表）是整个平台访问最频繁的接口。每次有用户打开首页，就发一次数据库查询。如果同时有 50 个用户在浏览，数据库就收到 50 个几乎完全相同的查询——而这 50 个查询的结果，在这一秒内是完全一样的（车辆列表不会每秒都变）。

这 50 次查询里，有 49 次是在做无意义的重复工作。

**缓存的本质：** 把第一次查询的结果存起来，后续相同的请求直接返回存储的结果，不再查数据库。



### 1. 切出分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-redis-cache
git push -u origin feature/v3-redis-cache
```



### 2. 缓存的核心概念

#### 2.1 Cache-Aside 模式（旁路缓存）

这是最通用的缓存模式，也是我们要用的：

```
读操作：
  1. 先查缓存
  2. 缓存命中 → 直接返回，结束
  3. 缓存未命中 → 查数据库 → 把结果写入缓存 → 返回

写操作（数据变化时）：
  1. 更新数据库
  2. 删除相关缓存（让下次读重新从数据库加载最新数据）
```

为什么写操作是"删除缓存"而不是"更新缓存"？因为更新缓存需要重新计算缓存值，而此时可能有多个并发写操作，容易产生数据不一致。删除更简单，也更安全——下次读时自然会重建。

#### 2.2 TTL（Time To Live，生存时间）

缓存不能永久存在，否则数据库更新后缓存里永远是旧数据。TTL 决定缓存多久自动过期。

**TTL 设计原则：数据变化越频繁，TTL 越短。**

```
车辆公开列表（变化频率：小时级）  → TTL 60 秒
管理员待审核列表（变化频率：分钟级）→ TTL 30 秒
用户信息（变化频率：天级）        → TTL 5 分钟
```

TTL 不是越长越好——太长会导致用户看到过期数据；也不是越短越好——太短缓存命中率低，等于没缓存。

#### 2.3 缓存 Key 设计

缓存 Key 是字符串，必须能唯一标识一次查询的所有参数。

```
// 错误：不同参数用同一个 Key
key = "cars:published"

// 正确：参数组合进 Key
key = "cars:published:page:1:size:20"
key = "cars:published:brand:BMW:page:1:size:20"
key = "cars:published:minPrice:10000:maxPrice:50000:page:2:size:20"
```

Key 命名规范：用冒号分隔层级，从粗到细：

```
{业务域}:{实体}:{过滤维度}:{过滤值}:...
```

#### 2.4 IMemoryCache vs Redis，选哪个

|            | IMemoryCache     | Redis            |
| ---- | ---- | ---- |
| 存储位置   | 应用进程内存     | 独立进程/服务器  |
| 进程重启   | 缓存丢失         | 缓存保留         |
| 多实例部署 | 每个实例各自一份 | 所有实例共享     |
| 配置复杂度 | 极简（内置）     | 需要安装和配置   |
| 适合场景   | 单实例，开发测试 | 生产环境，多实例 |

现在 Azure 上只有一个容器实例，用 `IMemoryCache` 也够用。

但 V3 的目标是生产级，而且 Azure Container Apps 在流量变化时会自动扩缩容（可能变成多实例）。**选 Redis**，一步到位。

先在本地用 Docker 跑 Redis，Azure 上用 Azure Cache for Redis（Basic tier，开发测试够用）。



### 3. 安装 Redis 并更新 Docker Compose

#### 3.1 本地：给 docker-compose 加 Redis 容器

打开项目根目录的 `docker-compose.yml`，在 `services` 里加入 Redis：

```yaml
services:
  # SQL Server（原有）
  sqlserver:
    image: mcr.microsoft.com/mssql/server:2022-latest
    environment:
      ACCEPT_EULA: "Y"
      MSSQL_SA_PASSWORD: "${DB_PASSWORD}"
      MSSQL_PID: Developer
    ports:
      - "1433:1433"
    volumes:
      - sqlserver_data:/var/opt/mssql
    healthcheck:
      test: ["CMD-SHELL", "/opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P ${DB_PASSWORD} -Q 'SELECT 1' -C"]
      interval: 10s
      timeout: 5s
      retries: 5

  # ✅ 新增：Redis 缓存服务
  redis:
    image: redis:7-alpine         # alpine 版本更小，生产够用
    ports:
      - "6379:6379"
    volumes:
      - redis_data:/data          # 数据持久化（可选，开发时可以不要）
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5

  # API（原有，更新 depends_on）
  api:
    build:
      context: .
      dockerfile: Dockerfile
    ports:
      - "8080:8080"
    environment:
      ConnectionStrings__DefaultConnection: "Server=sqlserver,1433;Database=UUcarsDB;User Id=sa;Password=${DB_PASSWORD};TrustServerCertificate=True"
      # ✅ 新增 Redis 连接字符串
      ConnectionStrings__Redis: "redis:6379"
      JwtSettings__Secret: "${JWT_SECRET}"
      JwtSettings__Issuer: "UUcars"
      JwtSettings__Audience: "UUcarsUsers"
      JwtSettings__ExpiresInMinutes: "60"
      ASPNETCORE_ENVIRONMENT: Production
    depends_on:
      sqlserver:
        condition: service_healthy
      # ✅ 新增：等 Redis 健康检查通过再启动 API
      redis:
        condition: service_healthy
    restart: unless-stopped

volumes:
  sqlserver_data:
  redis_data:      # ✅ 新增
```

#### 3.2 安装 NuGet 包

```bash
cd UUcars.API
dotnet add package StackExchange.Redis --version 2.8.16
dotnet add package Microsoft.Extensions.Caching.StackExchangeRedis --version 9.0.0
cd ..
```

两个包的分工：

- `StackExchange.Redis`：Redis 的 .NET 驱动，提供底层连接和命令
- `Microsoft.Extensions.Caching.StackExchangeRedis`：把 Redis 接入 ASP.NET Core 的 `IDistributedCache` 接口



### 4. 配置 Redis 连接

#### 4.1 更新 `appsettings.json`

在 `ConnectionStrings` 里加 Redis：

```json
{
  "ConnectionStrings": {
    "DefaultConnection": "Server=localhost,1433;Database=UUcarsDB;User Id=sa;Password=PLACEHOLDER;TrustServerCertificate=True",
    "Redis": "localhost:6379"
  },
  "JwtSettings": {
    "Secret": "PLACEHOLDER_OVERRIDE_WITH_USER_SECRETS",
    "ExpiresInMinutes": 60,
    "Issuer": "UUcars",
    "Audience": "UUcarsUsers"
  },
  "Serilog": { ... }
}
```

#### 4.2 User Secrets 里不需要额外配置

本地 Redis 不设密码（开发环境），连接字符串 `localhost:6379` 直接进 `appsettings.json` 即可，不是敏感信息。



### 5. 设计缓存抽象层

**为什么要抽象层，而不是直接用 `IDistributedCache`？**

`IDistributedCache` 是 ASP.NET Core 内置的分布式缓存接口，API 比较底层：

```csharp
// IDistributedCache 的原始用法——繁琐
byte[]? cachedBytes = await _cache.GetAsync(key);
if (cachedBytes != null)
{
    var result = JsonSerializer.Deserialize<T>(cachedBytes);
    return result;
}
var data = await queryDatabase();
var bytes = JsonSerializer.SerializeToUtf8Bytes(data);
await _cache.SetAsync(key, bytes, new DistributedCacheEntryOptions
{
    AbsoluteExpirationRelativeToNow = TimeSpan.FromSeconds(60)
});
return data;
```

每次用缓存都要写这一坨。抽象成一个 `ICacheService`，调用方只需要：

```csharp
// 抽象后的用法——简洁
var result = await _cache.GetOrSetAsync(
    key: "cars:published:page:1",
    factory: () => queryDatabase(),
    ttl: TimeSpan.FromSeconds(60)
);
```

#### 5.1 定义接口

新建 `UUcars.API/Services/ICacheService.cs`：

```csharp
namespace UUcars.API.Services;

public interface ICacheService
{
    // 核心方法：有缓存直接返回，没有则执行 factory 并缓存结果
    // factory：一个异步函数，当缓存未命中时调用，返回要缓存的数据
    Task<T> GetOrSetAsync<T>(
        string key,
        Func<Task<T>> factory,
        TimeSpan ttl,
        CancellationToken cancellationToken = default);

    // 主动删除缓存（数据变更时调用）
    Task RemoveAsync(string key, CancellationToken cancellationToken = default);

    // 按前缀批量删除（一个列表可能有很多分页缓存，一次性清掉）
    Task RemoveByPrefixAsync(string prefix, CancellationToken cancellationToken = default);
}
```

>`Func<Task<T>> factory `:
>
>- 无参数，返回值类型是 Task<T> 的C# 委托类型, `Task<T>` 是异步操作的包装，`await` 之后拿到的是 `T`。
>- 我们自定义的一个callback函数，用来让调用方（比如carService) 来自己决定逻辑来获取缓存数据或者操作缓存数据
>- "数据从哪来"由调用方决定，缓存服务不关心， 从而实现解耦
>- 叫 `factory` 是一个**命名惯例**——在设计模式里"工厂"表示"负责生产某个东西的函数"，这里的语义是"负责生产缓存数据的函数"，所以约定叫 `factory`。



#### 5.2 实现 RedisCacheService

##### 需要使用到一些接口

- `IDistributedCache`

    ASP.NET Core 内置的分布式缓存抽象接口，定义了处理缓存的一些方法：

    ```c#
    // 接口定义（框架内部，不是我们写的）
    public interface IDistributedCache
    {
        byte[]?      Get(string key);
        Task<byte[]?> GetAsync(string key, CancellationToken token = default);

        void         Set(string key, byte[] value, DistributedCacheEntryOptions options);
        Task         SetAsync(string key, byte[] value,
                              DistributedCacheEntryOptions options,
                              CancellationToken token = default);

        void         Refresh(string key);
        Task         RefreshAsync(string key, CancellationToken token = default);

        void         Remove(string key);
        Task         RemoveAsync(string key, CancellationToken token = default);
    }
    ```

    注意：它操作的是 `byte[]`（字节数组），不是字符串或对象。所以存取数据都要手动序列化/反序列化。

    **框架还提供了扩展方法 `GetStringAsync` / `SetStringAsync`，内部自动做 `byte[]` ↔ `string` 转换。**

- `IConnectionMultiplexer`

    StackExchange.Redis 的原生客户端， 它能执行任意 Redis 命令：

    ```c#
    var server = _redis.GetServer(_redis.GetEndPoints().First());
    var keys   = server.Keys(pattern: "uucars:cars:published:*");
    var db     = _redis.GetDatabase();
    await db.KeyDeleteAsync(keys.ToArray());
    ```

    我们需要**按前缀批量删除**caches, 所以就使用到IConnectionMultiplexer接口

##### 完整的 ICacheService 实现逻辑

新建 `UUcars.API/Services/RedisCacheService.cs`：

```csharp
using System.Text.Json;
using Microsoft.Extensions.Caching.Distributed;
using StackExchange.Redis;

namespace UUcars.API.Services;

public class RedisCacheService : ICacheService
{
    private readonly IDistributedCache _cache; // 高层接口：Get/Set/Remove
    private readonly IConnectionMultiplexer _redis; // 底层原生：批量删除
    private readonly ILogger<RedisCacheService> _logger;

    // JSON 序列化选项：属性名用 camelCase，和前端保持一致
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    public RedisCacheService(
        IDistributedCache cache,
        IConnectionMultiplexer redis,
        ILogger<RedisCacheService> logger)
    {
        _cache = cache;
        _redis = redis;
        _logger = logger;
    }

    public async Task<T> GetOrSetAsync<T>(
    string key,
    Func<Task<T>> factory,
    TimeSpan ttl,
    CancellationToken cancellationToken = default)
    {
        // ── 第一步：尝试从 Redis 读取 ─────────────────────────────────────
        try
        {
            var cached = await _cache.GetStringAsync(key, cancellationToken);
            //                        ↑
            //            IDistributedCache 的扩展方法
            //            内部：GetAsync(key) 返回 byte[]，再转成 string

            if (cached is not null)
            {
                // 命中：把 JSON 字符串反序列化成 T 对象，直接返回
                // 不查数据库，不调用 factory
                _logger.LogDebug("Cache HIT: {Key}", key);
                return JsonSerializer.Deserialize<T>(cached, JsonOptions)!;
            }
        }
        catch (Exception ex)
        {
            // Redis 连不上：不抛异常，继续往下走（降级到查数据库）
            // 这是关键的容错设计：缓存挂了，系统仍然可用
            _logger.LogWarning(ex, "Cache GET failed for key: {Key}", key);
        }

        // ── 第二步：缓存未命中，调用 factory 查数据库 ─────────────────────
        // factory 就是调用方传进来的那个 lambda
        // 只有走到这里才会执行，缓存命中时 factory 根本不会被调用
        _logger.LogDebug("Cache MISS: {Key}", key);
        var data = await factory();
        //                 ↑
        //         执行调用方传入的函数
        //         例：async () => await _carRepository.GetPagedAsync(...)

        // ── 第三步：把结果写入 Redis ──────────────────────────────────────
        try
        {
            var serialized = JsonSerializer.Serialize(data, JsonOptions);
            //  把 T 对象序列化成 JSON 字符串

            await _cache.SetStringAsync(
                key,
                serialized,
                new DistributedCacheEntryOptions
                {
                    AbsoluteExpirationRelativeToNow = ttl
                    // AbsoluteExpiration：从现在起 ttl 时间后过期
                    // 还有 SlidingExpiration：每次访问后重置过期时间
                    // 我们用 Absolute，更可预测
                },
                cancellationToken);
            // 写缓存失败不影响返回结果
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Cache SET failed for key: {Key}", key);
        }

        return data;  // 返回从数据库查到的数据
    }

    public async Task RemoveAsync(string key, CancellationToken cancellationToken = default)
    {
        try
        {
            await _cache.RemoveAsync(key, cancellationToken);
            _logger.LogDebug("Cache REMOVED: {Key}", key);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Cache REMOVE failed for key: {Key}", key);
        }
    }

    public async Task RemoveByPrefixAsync(
    string prefix,
    CancellationToken cancellationToken = default)
    {
        try
        {
            // IDistributedCache 没有按前缀删除的功能
            // 必须用 IConnectionMultiplexer 的原生 API

            // GetServer：获取 Redis 服务器实例（用于执行管理命令）
            var server = _redis.GetServer(_redis.GetEndPoints().First());

            // Keys()：执行 Redis 的 SCAN 命令（生产安全，不用 KEYS）
            // pattern 要加上 InstanceName 前缀，因为 Redis 里实际的 Key 带前缀
            var keys = server.Keys(pattern: $"uucars:{prefix}*").ToArray();
            //                                ↑
            //                         和 InstanceName 保持一致

            if (keys.Length == 0) return;

            // KeyDeleteAsync：批量删除，一次网络往返删多个 Key
            var db = _redis.GetDatabase();
            await db.KeyDeleteAsync(keys);

            _logger.LogDebug(
                "Cache REMOVED {Count} keys with prefix: {Prefix}",
                keys.Length, prefix);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex,
                "Cache REMOVE_BY_PREFIX failed for prefix: {Prefix}", prefix);
        }
    }
}
```

> **降级策略是什么？** 注意两个 `catch` 块——Redis 连不上或者出错时，不抛异常，只记录 Warning，然后继续正常流程（直接查数据库）。这叫**降级（Graceful Degradation）**：缓存挂了，系统仍然可用，只是性能变差。如果缓存异常直接抛给用户，用户看到 500 错误，那就是缓存把整个系统搞垮了，不可接受。



### 6. 注册依赖到 Program.cs

打开 `UUcars.API/Program.cs`，在服务注册区域加入：

```csharp
// 顶部 using
using StackExchange.Redis;
using UUcars.API.Services;

// ── 服务注册 ──

// Redis 连接（IConnectionMultiplexer 是线程安全的，注册为 Singleton）
// Singleton：整个应用生命周期只创建一次连接，所有请求共享
// 不用 Scoped 的原因：Redis 连接是昂贵的资源，每次请求创建一个连接会耗尽连接池
var redisConnectionString = builder.Configuration
    .GetConnectionString("Redis") ?? "localhost:6379";

builder.Services.AddSingleton<IConnectionMultiplexer>(
    ConnectionMultiplexer.Connect(redisConnectionString));

// IDistributedCache 的 Redis 实现
builder.Services.AddStackExchangeRedisCache(options =>
{
    options.Configuration = redisConnectionString;
    // Key 前缀：区分不同应用共用同一个 Redis 实例时的 Key 冲突
    options.InstanceName = "uucars:";
});

// 缓存服务（Singleton，因为它依赖 Singleton 的 IConnectionMultiplexer）
builder.Services.AddSingleton<ICacheService, RedisCacheService>();
```



### 7. 定义缓存 Key 常量

缓存 Key 分散在代码各处很容易出错（拼写错误导致缓存无法命中或无法删除）。集中管理：

新建 `UUcars.API/Services/CacheKeys.cs`：

```csharp
namespace UUcars.API.Services;

// 所有缓存 Key 的集中定义
// 好处：
//   1. IDE 自动补全，不会拼错
//   2. 修改 Key 格式时只改一处
//   3. RemoveByPrefix 用的前缀和 GetOrSet 用的 Key 保证一致
public static class CacheKeys
{
    // 公开车辆列表（带过滤参数）
    // 参数变化 → Key 变化 → 各自独立缓存
    public static string PublishedCars(
        int page, int pageSize,
        string? brand, decimal? minPrice, decimal? maxPrice,
        int? minYear, int? maxYear)
        => $"cars:published:p{page}:s{pageSize}" +
           $":brand{brand ?? ""}:min{minPrice}:max{maxPrice}" +
           $":miny{minYear}:maxy{maxYear}";

    // 公开车辆列表的前缀（用于批量删除：车辆审核通过时清掉所有分页缓存）
    public const string PublishedCarsPrefix = "cars:published:";

    // 待审核车辆列表（Admin 用）
    public static string PendingCars(int page, int pageSize)
        => $"cars:pending:p{page}:s{pageSize}";

    public const string PendingCarsPrefix = "cars:pending:";
}
```



### 8. Service里操作缓存

#### 8.1 添加缓存

只对**公开列表**和**待审核列表**加缓存，原因：

- 公开列表：访问量最大，数据变化频率低（只有 Admin 审核时才变）
- 待审核列表：Admin 频繁刷新，数据库压力大
- 卖家列表（`GetMyListings`）：每个卖家的数据不同，缓存收益小，先不加

添加缓存的操作如下：

| Service         | 方法                  | 缓存Key             | TTL  |      |
| --- | --- | - | ---- | ---- |
| CarService      | GetPublishedCarsAsync | PublishedCarsPrefix | 60s  |      |
| AdminCarService | GetPendingCarsAsync   | PendingCarsPrefix   | 30s  |      |

打开 `UUcars.API/Services/CarService.cs`，注入 `ICacheService` 并在对应方法里使用：

```csharp
public class CarService
{
    private readonly ICarRepository _carRepository;
    private readonly ICarImageRepository _carImageRepository;
    private readonly ICacheService _cache;              // ✅ 新增
    private readonly ILogger<CarService> _logger;

    public CarService(
        ICarRepository carRepository,
        ICarImageRepository carImageRepository,
        ICacheService cache,                           // ✅ 新增
        ILogger<CarService> logger)
    {
        _carRepository = carRepository;
        _carImageRepository = carImageRepository;
        _cache = cache;                                // ✅ 新增
        _logger = logger;
    }

    // ✅ 公开车辆列表：加缓存
    public async Task<PagedResponse<CarResponse>> GetPublishedCarsAsync(
        CarQueryRequest request,
        CancellationToken cancellationToken = default)
    {
        var page     = request.Page < 1 ? 1 : request.Page;
        var pageSize = Math.Min(request.PageSize < 1 ? 20 : request.PageSize, 50);

        // 构建缓存 Key（包含所有过滤参数，不同参数对应不同缓存）
        var cacheKey = CacheKeys.PublishedCars(
            page, pageSize,
            request.Brand,
            request.MinPrice, request.MaxPrice,
            request.MinYear,  request.MaxYear);

        // GetOrSetAsync：有缓存直接返回；没有则查数据库并缓存结果
        return await _cache.GetOrSetAsync(
            key:     cacheKey,
            factory: async () =>
            {
                // 这个 lambda 只在缓存未命中时执行
                var (cars, totalCount) = await _carRepository.GetPagedAsync(
                    CarStatus.Published, request, cancellationToken);
                var items = cars.Select(MapToResponse).ToList();
                return PagedResponse<CarResponse>.Create(items, totalCount, page, pageSize);
            },
            ttl: TimeSpan.FromSeconds(60),   // 公开列表缓存 60 秒
            cancellationToken: cancellationToken);
    }

    // 其他方法不变...
}
```

打开 `UUcars.API/Services/AdminCarService.cs`，注入 `ICacheService` 并在对应方法里使用：

```c#
public class AdminCarService
{
    private readonly ICacheService _cache; // ✅ 新增
    private readonly ICarRepository _carRepository;
    private readonly ILogger<AdminCarService> _logger;

    public AdminCarService(ICarRepository carRepository, ILogger<AdminCarService> logger, ICacheService cache)
    {
        _carRepository = carRepository;
        _logger = logger;
        _cache = cache;
    }

	...

    // ✅ 待审核车辆列表：加缓存
    public async Task<PagedResponse<CarResponse>> GetPendingCarsAsync(
        CarQueryRequest query,
        CancellationToken cancellationToken = default)
    {
        var page = query.Page < 1 ? 1 : query.Page;
        var pageSize = query.PageSize < 1 ? 20 : query.PageSize;
        pageSize = Math.Min(pageSize, 50);

        // 构建缓存 Key（包含所有过滤参数，不同参数对应不同缓存）
        var cacheKey = CacheKeys.PendingCars(page, pageSize);

        // GetOrSetAsync：有缓存直接返回；没有则查数据库并缓存结果

        return await _cache.GetOrSetAsync(cacheKey,
            async () =>
            {
                var (cars, totalCount) = await _carRepository.GetPagedAsync(
                    CarStatus.PendingReview,
                    query, cancellationToken);
                var items = cars.Select(CarService.MapToResponse).ToList();
                return PagedResponse<CarResponse>.Create(items, totalCount, page, pageSize);
            }, TimeSpan.FromSeconds(30), cancellationToken);
    }
    ...
}
```

#### 8.2 清除缓存

当车辆的状态改变，并影响公开列表的数据的操作，需要清除缓存

清除缓存的操作如下：

| Service           | 方法                   | 清除的Key                                   | 原因                                             |
| ----- | ---- | - |  |
| AdminCarService   | ApproveAsync           | PublishedCarsPrefix + PendingCarsPrefix | 车辆从待审核进入公开列表，两个列表同时变化       |
|    | RejectAsync            | PendingCarsPrefix                         | 车辆退回Draft，只影响待审核列表                  |
|  | AdminDeleteAsync     | PublishedCarsPrefix + PendingCarsPrefix | 车辆可能处于任何状态被删除，两个列表都可能受影响 |
| CarService      | SubmitForReviewAsync | PendingCarsPrefix                         | 车辆进入待审核列表，缓存数据已过时          |
| OrderService    | CreateAsync          | PublishedCarsPrefix                       | 车辆变Sold从公开列表消失，缓存数据已过时         |
|     | CancelAsync          | PublishedCarsPrefix                       | 车辆恢复Published重回公开列表，缓存数据已过时    |

 AdminCarService里清缓存：

```csharp
public class AdminCarService
{
   ...

    public async Task<CarResponse> ApproveAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        if (car.Status != CarStatus.PendingReview)
            throw new CarStatusException(car.Id, car.Status, CarStatus.PendingReview);

        car.Status = CarStatus.Published;
        car.UpdatedAt = DateTime.UtcNow;

        var updated = await _carRepository.UpdateAsync(car, cancellationToken);

        // ✅ 车辆上架 → 公开列表变了 → 清掉公开列表的所有缓存
        // 用前缀删除：一次清掉所有分页（page1/page2/page3...）
        await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
        await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

        _logger.LogInformation("Car {CarId} approved by admin, now Published", carId);

        return CarService.MapToResponse(updated);
    }

    public async Task<CarResponse> RejectAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        if (car.Status != CarStatus.PendingReview)
            throw new CarStatusException(car.Id, car.Status, CarStatus.PendingReview);

        car.Status = CarStatus.Draft;
        car.UpdatedAt = DateTime.UtcNow;

        var updated = await _carRepository.UpdateAsync(car, cancellationToken);

        // ✅ 车辆退回 → 待审核列表变了 → 清待审核列表缓存
        await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

        _logger.LogInformation("Car {CarId} rejected by admin, returned to Draft", carId);

        return CarService.MapToResponse(updated);
    }

	...

    public async Task AdminDeleteAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        if (car.Status == CarStatus.Deleted)
            throw new CarStatusException(car.Id, car.Status, CarStatus.Published);

        var previousStatus = car.Status; // ✅ 记录删除前的状态
        car.Status = CarStatus.Deleted;
        car.UpdatedAt = DateTime.UtcNow;

        await _carRepository.UpdateAsync(car, cancellationToken);

        // ✅ 根据删除前的状态，清对应的缓存
        if (previousStatus == CarStatus.Published)
            await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);

        if (previousStatus == CarStatus.PendingReview)
            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

        _logger.LogInformation(
            "Car {CarId} forcefully deleted by admin (was {Status}), cache invalidated",
            carId, previousStatus);
    }
}
```

 CarService里清缓存：

```c#
public class CarService
{
...

	public async Task<CarResponse> SubmitForReviewAsync(
        int carId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        if (car.SellerId != currentUserId)
            throw new ForbiddenException();

        if (car.Status != CarStatus.Draft)
            throw new CarStatusException(car.Id, car.Status, CarStatus.PendingReview);

        car.Status = CarStatus.PendingReview;
        car.UpdatedAt = DateTime.UtcNow;

        var updated = await _carRepository.UpdateAsync(car, cancellationToken);

        //清除待审核车辆列表缓存
        await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

        _logger.LogInformation("Car {CarId} submitted for review by seller {SellerId}",
            car.Id, currentUserId);

        return MapToResponse(updated);
    }
    // 其他方法不变...
}
```

 OrderService里清缓存：

```c#
public class OrderService
{
  	...

    public async Task<OrderResponse> CreateAsync(
        int buyerId,
        OrderCreateRequest request,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(request.CarId, cancellationToken);
        if (car == null)
            throw new CarNotFoundException(request.CarId);

        if (car.Status != CarStatus.Published)
            throw new CarNotAvailableException(request.CarId);

        if (car.SellerId == buyerId)
            throw new CannotOrderOwnCarException();

        var order = new Order
        {
            CarId = car.Id,
            BuyerId = buyerId,
            SellerId = car.SellerId,
            Price = car.Price,
            Status = OrderStatus.Pending,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };

        // 更新车辆状态为 Sold
        car.Status = CarStatus.Sold;
        car.UpdatedAt = DateTime.UtcNow;
        _context.Orders.Add(order);
        _context.Cars.Update(car);
        await _context.SaveChangesAsync(cancellationToken);

        // ✅ 车辆变 Sold，从公开列表消失，清缓存
        await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);

        _logger.LogInformation(
            "Order {OrderId} created: buyer {BuyerId} purchased car {CarId} from seller {SellerId}",
            order.Id, buyerId, car.Id, car.SellerId);

        var created = await _orderRepository.GetByIdAsync(order.Id, cancellationToken);
        return MapToResponse(created!);
    }


    public async Task<OrderResponse> CancelAsync(
        int orderId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

        if (order == null)
            throw new OrderNotFoundException(orderId);

        if (order.BuyerId != currentUserId)
            throw new ForbiddenException();

        if (order.Status != OrderStatus.Pending)
            throw new OrderStatusException(orderId, order.Status, OrderStatus.Pending);

        order.Status = OrderStatus.Cancelled;
        order.UpdatedAt = DateTime.UtcNow;

        // 恢复车辆状态为 Published
        var car = await _carRepository.GetByIdAsync(order.CarId, cancellationToken);
        if (car != null)
        {
            car.Status = CarStatus.Published;
            car.UpdatedAt = DateTime.UtcNow;
        }
        _context.Orders.Update(order);
        if (car != null)
            _context.Cars.Update(car);
        await _context.SaveChangesAsync(cancellationToken);

        // ✅ 车辆恢复 Published，重回公开列表，清缓存
        await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);

        _logger.LogInformation(
            "Order {OrderId} cancelled by buyer {BuyerId}, car {CarId} restored to Published",
            orderId, currentUserId, order.CarId);

        return MapToResponse(order);
    }

	...
}
```



### 9. 更新 Program.cs 里 AdminCarService 的注册

`AdminCarService` 现在多了一个依赖，DI 需要知道：

```csharp
// Admin 模块
builder.Services.AddScoped<AdminCarService>();
// ICacheService 已经注册为 Singleton，DI 会自动注入，不需要额外改动
```

同时，`CarService` 也多了一个依赖：

```csharp
// 车辆模块
builder.Services.AddScoped<ICarRepository, EfCarRepository>();
builder.Services.AddScoped<ICarImageRepository, EfCarImageRepository>();
builder.Services.AddScoped<CarService>();
// ICacheService 已注册，DI 自动处理
```



### 10. 启动 Redis 并验证

#### 10.1 启动本地 Redis（如果没在 Docker Compose 里）

```bash
# 单独启动 Redis 容器（开发时用这个，不需要跑整个 compose）
docker run -d --name uucars-redis -p 6379:6379 redis:7-alpine

# 确认 Redis 正在运行
docker ps | grep redis

# 确认 Redis 能正常响应
docker exec uucars-redis redis-cli ping
# 应该输出：PONG
```

#### 10.2 启动 API 并测试缓存

```bash
cd UUcars.API
dotnet run
```

**第一次请求（缓存未命中）：**

```bash
curl http://localhost:5085/cars
```

查看控制台日志，应该看到：

```
[Debug] Cache MISS: cars:published:p1:s20:brand:min:max:miny:maxy
[Info]  Executed DbCommand ... SELECT ...
```

**第二次相同请求（缓存命中）：**

```bash
curl http://localhost:5085/cars
```

控制台日志：

```
[Debug] Cache HIT: cars:published:p1:s20:brand:min:max:miny:maxy
```

没有 SQL 查询日志，说明缓存生效了，数据库完全没有被访问。

**验证缓存数据：**

```bash
# 进入 Redis 容器，查看缓存里存了什么
docker exec -it uucars-redis redis-cli

# 列出所有 Key（生产环境不要用，这里只是验证）
KEYS *

# 应该看到类似：
# 1) "uucars:cars:published:p1:s20:brand:min:max:miny:maxy"

# 查看这个 Key 的剩余 TTL（单位：秒）
TTL "uucars:cars:published:p1:s20:brand:min:max:miny:maxy"
# 应该是 0-60 之间的数字

# 退出 redis-cli
EXIT
```



### 11. 编译和测试

#### 单元测试里的 CarService 怎么处理 ICacheService？

测试里用的是 Fake Repository，但现在 CarService 多了 `ICacheService` 依赖。需要给测试提供一个 fake 的 ICacheService——最简单的方式是用 `NSubstitute` 或直接实现一个 `FakeCacheService`（直接执行 factory，不做任何缓存）。


 打开 `UUcars.Tests/Fakes/`，新建 `FakeCacheService.cs`：

```csharp
// UUcars.Tests/Fakes/FakeCacheService.cs
using UUcars.API.Services;

namespace UUcars.Tests.Fakes;

// 测试用的 CacheService：直接执行 factory，不做任何缓存
// 保证单元测试不依赖 Redis，行为和真实 CacheService 一致（逻辑透明）
public class FakeCacheService : ICacheService
{
    public async Task<T> GetOrSetAsync<T>(
        string key,
        Func<Task<T>> factory,
        TimeSpan ttl,
        CancellationToken cancellationToken = default)
    {
        // 直接执行 factory，不缓存
        return await factory();
    }

    public Task RemoveAsync(string key, CancellationToken cancellationToken = default)
        => Task.CompletedTask;

    public Task RemoveByPrefixAsync(string prefix, CancellationToken cancellationToken = default)
        => Task.CompletedTask;
}
```

然后在 `CarServiceTests.cs` 里的 `CreateService` 方法里传入 `FakeCacheService`：

```csharp
private static CarService CreateService(
    FakeCarRepository carRepo,
    FakeCarImageRepository? imageRepo = null)
{
    return new CarService(
        carRepo,
        imageRepo ?? new FakeCarImageRepository(),
        new FakeCacheService(),          // ✅ 新增
        NullLogger<CarService>.Instance
    );
}
```

同样，`OrderService` 的测试也需要传入 `FakeCacheService`。

```c#
private static OrderService CreateService(
        AppDbContext context,
        FakeCarRepository? carRepo = null)
    {
        var orderRepo = new EfOrderRepository(context);
        return new OrderService(
            new FakeCacheService(),
            carRepo ?? new FakeCarRepository(),
            context,
            NullLogger<OrderService>.Instance,
            orderRepo
        );
    }
```

#### 集成测试如何处理Redis？

集成测试不应该依赖真实的 Redis，原因和替换 `IEmailService` 一样：测试环境不保证 Redis 可用，而且缓存会在测试之间互相干扰。

因此使用 `FakeCacheService`替换

打开 `UUcars.Tests/Integration/SqlServerTestFactory.cs`，在 `ConfigureWebHost` 里补充：

```c#
protected override void ConfigureWebHost(IWebHostBuilder builder)
{
    builder.ConfigureServices(services =>
    {
        // 替换 DbContext
        var descriptor = services.SingleOrDefault(d => d.ServiceType == typeof(DbContextOptions<AppDbContext>));
        if (descriptor != null) services.Remove(descriptor);
        services.AddDbContext<AppDbContext>(options =>
            options.UseSqlServer(_sqlContainer.GetConnectionString()));

        // 替换 IEmailService
        var emailDescriptor = services.SingleOrDefault(d => d.ServiceType == typeof(IEmailService));
        if (emailDescriptor != null) services.Remove(emailDescriptor);
        services.AddSingleton<IEmailService>(FakeEmail);

        // ✅ 替换 ICacheService，集成测试不依赖真实 Redis
        var cacheDescriptor = services.SingleOrDefault(d => d.ServiceType == typeof(ICacheService));
        if (cacheDescriptor != null) services.Remove(cacheDescriptor);
        services.AddSingleton<ICacheService, FakeCacheService>();
    });

    builder.UseEnvironment("Testing");
}
```

再跑一遍：

```bash
dotnet build
dotnet test
```



### 12. 生产环境 Redis 部署（Upstash）

Azure部署时， 可以用 Azure Cache for Redis， 但作为学习项目，使用独立第三方提供的redis更合理

#### 12.1 选 Upstash的Redis

|          | Upstash                                         | Azure Cache for Redis   |
| -- | ----- | ----- |
| 费用     | 免费套餐（10,000 requests/天）                  | 最低 $16/月（Basic C0） |
| 架构     | 独立托管服务，和 Azure Cache for Redis 完全一致 | 独立托管服务            |
| 迁移成本 | 只需换连接字符串，代码零改动                    | -                       |
| 适用场景 | 学习/练手项目                                   | 生产级项目              |

学习阶段用 Upstash，后期迁移到 Azure Cache for Redis 只需要换连接字符串。

**不要用 Redis sidecar 方案**：Container App 重启时缓存数据全部丢失，多实例之间缓存不共享，完全不是生产模式。

#### 12.2 创建 Upstash 数据库

1. 去 [upstash.com](https://upstash.com) 注册账号
2. 创建新数据库，Region 选离 Azure 服务器最近的
3. 进入数据库控制台 → **Connect** → 选 **.NET / StackExchange.Redis**
4. 拿到连接字符串，格式类似：

```
exact-dove 111625.upstash.io:6379,password=gQAAAAAAAAbQJAAIgcDJmMmY0MmE2Njk1NGQ0ZTY5OWRhMjVhZDZiYTc2ZGEwOQ,ssl=True,abortConnect=False
```

#### 12.3 配置到 Azure Container Apps

Azure Portal → Container Apps → `uucars-api` → **Environment variables** → 添加：

```
ConnectionStrings__Redis = exact-dove111625.upstash.io:6379,password=gQAAAAAAAAbQJAAIgcDJmMmY0MmE2Njk1NGQ0ZTY5OWRhMjVhZDZiYTc2ZGEwOQ,ssl=True,abortConnect=False
```

**不需要改 CI/CD 文件**，部署流程不变，Azure 启动时自动读取环境变量。

#### 12.4 本地开发 vs 生产环境

|                                  | 连接的 Redis                         |
| -- |  |
| 本地开发（docker-compose）       | `redis:6379`（本地容器）             |
| 集成测试                         | `FakeCacheService`（不连任何 Redis） |
| 生产环境（Azure Container Apps） | Upstash（Azure 环境变量配置）        |



### 13. Git 提交

```bash
git add .
git commit -m "feat: Redis cache layer - ICacheService, RedisCacheService, car list caching"
git push origin feature/v3-redis-cache

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-redis-cache -m "merge: feature/v3-redis-cache into develop"
git push origin develop
git branch -d feature/v3-redis-cache
git push origin --delete feature/v3-redis-cache
```



### Step 58 完成状态

```
✅ 理解 Cache-Aside 模式（读查缓存→未命中查DB→写缓存；写删缓存）
✅ 理解 TTL 设计原则（变化越频繁 TTL 越短）
✅ 理解 IMemoryCache vs Redis 的区别（选 Redis，生产就绪）
✅ Docker Compose 加入 Redis 容器（redis:7-alpine）
✅ 安装 StackExchange.Redis + Microsoft.Extensions.Caching.StackExchangeRedis
✅ ICacheService 接口（GetOrSetAsync / RemoveAsync / RemoveByPrefixAsync）
✅ RedisCacheService 实现（降级策略：Redis 故障时不影响系统可用性）
✅ CacheKeys 常量类（集中管理，防止 Key 拼写错误）
✅ CarService.GetPublishedCarsAsync 接入缓存（TTL 60s）
✅ AdminCarService 审核通过/拒绝时主动 invalidate 缓存
✅ OrderService 创建/取消时主动 invalidate 缓存
✅ FakeCacheService（单元测试透明执行，不依赖 Redis）
✅ dotnet build + dotnet test 全部通过
✅ 本地验证：Cache HIT/MISS 日志正确，redis-cli 能看到缓存 Key
✅ Azure部署Upstash Redis
✅ Git commit + 合并回 develop 完成
```



## Step 59 · API 限流（Rate Limiting）

### 这一步做什么

Step 58 加了缓存，保护了数据库。但缓存只能减少数据库压力，无法阻止恶意请求本身进入系统。

现在有两个没有解决的安全问题：

**问题一：暴力破解密码。** 攻击者对 `POST /auth/login` 接口每秒发几百次请求，逐个尝试密码组合。没有任何限制，服务器只能照单全收。

**问题二：爬虫绕过缓存。** Step 58 里的缓存 Key 包含过滤参数。攻击者写个脚本，每次换一个不同的 `minPrice` 或 `brand` 参数，每次都是缓存未命中，直接打到数据库。缓存完全帮不上忙。

**限流（Rate Limiting）** 是解决这两个问题的标准方案：限制同一个来源在一段时间内最多能发多少请求，超出后返回 `429 Too Many Requests`，让客户端等待后重试。



### 1. 切出分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-rate-limiting
git push origin feature/v3-rate-limiting
```



### 2. 限流算法

ASP.NET Core 8 内置了限流中间件，支持多种算法。

#### 2.1 固定窗口（Fixed Window）

把时间切成固定大小的窗口，窗口内统计请求数，超过上限就拒绝。

```
窗口大小：60秒，上限：10次

时间轴：  0s ─────────────────── 60s ─────────────────── 120s
          [        窗口1          ]   [        窗口2          ]

第 5s：请求1  → 计数 1/10 ✅
第 30s：请求2  → 计数 2/10 ✅
...
第 55s：请求10 → 计数 10/10 ✅
第 58s：请求11 → 计数 11/10 ❌ 拒绝
第 61s：窗口重置 → 计数 0/10，重新开始
```

**缺陷：边界突刺问题。**

```
第 59s 发 10 次 → 窗口1用完 10 次
第 61s 发 10 次 → 窗口2重置，又可以 10 次
结果：2秒内发了 20 次，是限制的两倍
```

**适用场景：** 要求不那么严格的接口，实现简单，资源消耗最小。

#### 2.2 滑动窗口（Sliding Window）

不用固定边界，而是"以当前时间为终点，往前推 N 秒"的动态窗口。没有边界突刺问题。

```
窗口大小：60秒，上限：10次

当前时间：70s
统计窗口：[10s ~ 70s] 内的请求数
如果这个窗口内已有 10 次，则拒绝

→ 不管攻击者怎么在边界附近集中请求，60秒内永远不超过 10 次
```

**缺陷：** 需要记录每次请求的精确时间戳，内存占用比固定窗口高。

**适用场景：** 需要精确控制频率的场景，比如登录接口。

#### 2.3 令牌桶（Token Bucket）

系统以固定速率往桶里放令牌（比如每秒放 2 个），每次请求消耗一个令牌，桶里没令牌就拒绝请求，桶有上限（防止令牌无限积累）。

```
桶容量：10个令牌
填充速率：每秒2个令牌

用户突发 10 次请求：
  → 消耗 10 个令牌（桶瞬间清空）✅（允许突发）
  → 第 11 次请求：桶空，等待 0.5 秒补充 1 个令牌
  → 之后：每 0.5 秒可以发 1 次（稳定速率 2次/秒）
```

**特点：** 允许短暂突发流量（正常用户偶尔高频操作），然后平滑降速。对用户体验最友好。

**适用场景：** 浏览接口，允许用户快速翻几页，但不允许持续高频。



### 3. 实现限流

#### 3.1 零依赖：ASP.NET Core 8 内置

不需要安装任何 NuGet 包。`Microsoft.AspNetCore.RateLimiting` 是 ASP.NET Core 8 内置的，`.csproj` 文件里不需要添加任何引用。

直接调用AddRateLimiter方法可以实现配置

```c#{
builder.Services.AddRateLimiter(options =>
{
    //限流配置
}
```

- 被限流时统一返回码（比如429， TooManyRequests）
- 请求被拒绝时执行的回调函数 `OnRejected`
- 限流策略的配置 `AddPolicy`

#### 3.2 配置限流策略

和jwtAuthentication的配置一致，我们也封装成扩展方法，保持Program.cs文件的简洁。

新建 `UUcars.API/Extensions/RateLimitingExtensions.cs`

```c#
using System.Security.Claims;
using System.Threading.RateLimiting;

namespace UUcars.API.Extensions;

public static class RateLimitingExtensions
{
    public static IServiceCollection AddRateLimiting(this IServiceCollection services)
    {
        services.AddRateLimiter(options =>
        {
            // 被限流时统一返回 429，并附上标准 ApiResponse 格式的错误信息
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;

            // OnRejected：每次有请求被拒绝时执行的回调
            // 用途：
            //   1. 写入 Retry-After 响应头（告诉客户端多少秒后重试）
            //   2. 返回符合我们 ApiResponse 格式的 JSON，而不是空响应
            options.OnRejected = async (context, cancellationToken) =>
            {
                var httpContext = context.HttpContext;
                httpContext.Response.StatusCode = StatusCodes.Status429TooManyRequests;
                httpContext.Response.ContentType = "application/json";

                // 从限流器里取出"多少秒后可以重试"
                // 不是所有限流器都提供这个信息，所以用 TryGetMetadata 安全读取
                if (context.Lease.TryGetMetadata(
                        MetadataName.RetryAfter, out var retryAfter))
                    httpContext.Response.Headers.RetryAfter =
                        ((int)retryAfter.TotalSeconds).ToString();

                // 返回符合 ApiResponse 格式的 JSON
                var response = new
                {
                    success = false,
                    message = "Too many requests. Please slow down and try again later.",
                    errors = (object?)null
                };

                await httpContext.Response.WriteAsJsonAsync(
                    response, cancellationToken);
            };


            // ── 限流策略(比如给注册接口限流）
            // 算法：固定窗口
            // 规则：同一 IP，每小时最多 5 次
            // 原因：防止批量注册垃圾账号
            options.AddPolicy("register", httpContext =>
            {
                var ipAddress = httpContext.Connection.RemoteIpAddress?.ToString()
                                ?? "unknown";
                return RateLimitPartition.GetFixedWindowLimiter(
                    $"register:{ipAddress}",
                    _ => new FixedWindowRateLimiterOptions
                    {
                        Window = TimeSpan.FromHours(1),
                        PermitLimit = 5,
                        QueueLimit = 0
                    });
            });

        });
        return services;
    }
}
```

> **为什么 `QueueLimit = 0`？**
>
> `QueueLimit` 是排队等待的请求数。设为 0 表示"超出上限立刻拒绝，不排队等待"。
>
> 如果设为 5，超出限制的请求会在内存里等待，直到有新令牌/配额才继续处理。 对我们的场景来说，攻击者的请求不应该被排队——排队只会占用服务器内存，正常用户的请求反而被拖慢。



#### 3.3 注册限流配置

打开 `UUcars.API/Program.cs`，调用扩展方法注册：

```csharp
builder.Services.AddRateLimiting();
```

#### 3.4 在中间件管道里启用限流

打开 `Program.cs` 中间件管道部分，加入 `UseRateLimiter()`：

```csharp
    // =============================================
    // 中间件管道
    // 顺序很重要：GlobalExceptionMiddleware 必须在最外层
    // =============================================

    // 全局异常处理，放最前面，兜住所有后续中间件的异常
    app.UseMiddleware<GlobalExceptionMiddleware>();


    // 开发环境才挂载 API 文档
    if (app.Environment.IsDevelopment())
    {
        app.MapOpenApi();
        app.MapScalarApiReference(options =>
            options
                .WithTitle("UUcars API Documentation")
                .WithTheme(ScalarTheme.Moon)
        );
    }

    // CORS 必须在 Authentication 和 Authorization 之前
    // 原因：Preflight 请求（OPTIONS）不携带 Token，
    // 如果 CORS 在 Auth 之后，Preflight 会因为没有 Token 被拦截，
    // 导致浏览器认为服务器不支持跨域
    app.UseCors(CorsExtensions.PolicyName);

    // ✅ 限流中间件
    // 必须在 UseCors之后
    // 原因：限流策略导致的响应码 429，响应没有 CORS 头，浏览器拦截
    // 必须在 UseAuthentication / UseAuthorization 之前
    // 原因：限流是最外层的防护，不管请求有没有 Token，都要先过限流检查
    // 这样攻击者带着无效 Token 的请求也能被拦截，不会浪费认证处理的开销

    app.UseRateLimiter();

    // UseAuthentication 必须在 UseAuthorization 之前
    // 原因：Authorization 需要读取 Authentication 的结果（HttpContext.User）
    // 如果顺序反了，[Authorize] 读到的 HttpContext.User 是空的，永远判定为未认证
    app.UseAuthentication();
    app.UseAuthorization();

    app.MapControllers();
```

> **中间件顺序的本质：** ASP.NET Core 的中间件是一个管道，请求从上往下穿过每一层，响应从下往上返回。越靠前的中间件越早执行，越能在请求消耗任何资源之前就拦截掉它。限流放最前面，被拒绝的请求连认证处理都不需要跑。

#### 3.5 在 Controller 上应用限流策略

限流策略的应用，在controller上， 通过 ` [EnableRateLimiting("限流策略名")]`的形式。以注册接口限流为例：

打开 `UUcars.API/Controllers/AuthController.cs`：

```c#
using Microsoft.AspNetCore.RateLimiting;

[ApiController]
[Route("auth")]
public class AuthController : ControllerBase
{
    // ✅ 使用限流策略：每IP每小时5次
    [HttpPost("register")]
    [EnableRateLimiting(RateLimitPolicies.Register)]
    public async Task<IActionResult> Register(...) { ... }

   ...
}
```

#### 3.6 哪些接口需要限流？

除了上面示例中的注册接口，项目的其他接口哪些还需要限流？应使用什么算法？

对于auth认证类的接口:

- 注册/登录需要限流，防止恶意注册/登录（比如暴力破解密码）
- 重发验证邮件(`resend-verification` )必须限流，它会触发发邮件，攻击者可以反复调用让系统滥发邮件
- ~~`verify-email` 和 `reset-password` 需要有效的 token 参数才能操作，攻击者无法无限枚举，可以不限流。~~

对于业务接口：

- 读操作（`GET`）, 需要登录认证后操作的，不需要限流，而对于不需要登录的公共接口，需要限流，防止刷单，我们设置一个browse策略，统一配置公共的读操作的接口
- 写操作（`POST/PUT/DELETE`）, 有些需要限流，比如 `POST /cars`, 限流可以防止批量创建车辆草稿刷库； 而有些不需要限流，比如 `POST /cars/{id}/submit` , 一辆车只能提交一次，状态机已限制， 因此无需限流。 对于写操作的限流，我们设置一个write策略，统一配置这些写操作的接口限流。

完整的限流策略、算法和接口如下：

```
策略名              算法      规则                    应用接口
──────────────────────────────────────────────────────────────────────
login               固定窗口  每IP 10次/分            POST /auth/login
register            固定窗口  每IP 5次/时             POST /auth/register
forgot-password     固定窗口  每IP 3次/时             POST /auth/forgot-password
resend-verification 固定窗口  每IP 3次/时             POST /auth/resend-verification
browse              令牌桶    登录120/分，未登录60/分  GET /cars
                                                    GET /cars/{id}
                                                    GET /reviews/seller/{id}

write               令牌桶    每用户 30次/分           POST /cars
                                                     POST /cars/{id}/images
                                                     POST /orders
                                                     POST /orders/{id}/cancel
                                                     POST /favorites/{carId}
                                                     DELETE /favorites/{carId}
                                                     PUT /users/me
                                                     POST /reviews
```

#### 3.7 集中管理策略名字符串

我们对策略名字符串集中管理，和 `CacheKeys` 的思路完全一样。防止在 配置限流策略和在Controller 里使用时，手写字符串拼错：

新建 `UUcars.API/Extensions/RateLimitPolicies.cs`

```c#
namespace UUcars.API.Extensions;

/// <summary>
///     限流策略名称常量
///     用于 [EnableRateLimiting("xxx")] 和策略注册时保持一致
/// </summary>
public static class RateLimitPolicies
{
    public const string Login = "login";
    public const string Register = "register";
    public const string ForgotPassword = "forgot-password";
    public const string ResendVerification = "resend-verification";
    public const string Browse = "browse";
    public const string Write = "write";
}
```

#### 3.8 完整的限流策略配置

补充上面扩展方法里的完整限流策略，并使用集中管理策略名字符串

```c#
using System.Security.Claims;
using System.Threading.RateLimiting;

namespace UUcars.API.Extensions;

public static class RateLimitingExtensions
{
    public static IServiceCollection AddRateLimiting(this IServiceCollection services)
    {
        services.AddRateLimiter(options =>
        {
            // 被限流时统一返回 429，并附上标准 ApiResponse 格式的错误信息
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;

            // OnRejected：每次有请求被拒绝时执行的回调
            options.OnRejected = async (context, cancellationToken) =>
            {
               ...
            };

            // ── 策略1： 登录接口 ─────────────────────────
            // 算法：固定窗口
            // 规则：同一 IP，每分钟最多 10 次
            // 原因：防止暴力破解密码
            //       10次/分钟 对正常用户完全够用（谁会一分钟内登录10次？）
            //       对暴力破解来说，10次/分钟意味着破解一个8位密码要几百万年
            options.AddPolicy(RateLimitPolicies.Login, httpContext =>
            {
                // 按 IP 分区：不同 IP 各自独立计数
                // 为什么不按用户 ID？登录接口还没有用户 ID（正在尝试登录）
                var ipAddress = httpContext.Connection.RemoteIpAddress?.ToString()
                                ?? "unknown";
                return RateLimitPartition.GetFixedWindowLimiter(
                    $"login:{ipAddress}",
                    _ => new FixedWindowRateLimiterOptions
                    {
                        Window = TimeSpan.FromMinutes(1),
                        PermitLimit = 10,
                        QueueLimit = 0, // 不排队，超出直接拒绝
                        QueueProcessingOrder = QueueProcessingOrder.OldestFirst
                    });
            });

            // ── 策略2：注册接口 ───────────────────────────
            // 算法：固定窗口
            // 规则：同一 IP，每小时最多 5 次
            // 原因：防止批量注册垃圾账号
            options.AddPolicy(RateLimitPolicies.Register, httpContext =>
            {
                var ipAddress = httpContext.Connection.RemoteIpAddress?.ToString()
                                ?? "unknown";
                return RateLimitPartition.GetFixedWindowLimiter(
                    $"register:{ipAddress}",
                    _ => new FixedWindowRateLimiterOptions
                    {
                        Window = TimeSpan.FromHours(1),
                        PermitLimit = 5,
                        QueueLimit = 0
                    });
            });

            // ── 策略3：忘记密码接口 ─────────────────────────
            // 算法：固定窗口
            // 规则：同一 IP，每小时最多 3 次
            // 原因：防止滥发密码重置邮件（有邮件发送成本，也是骚扰手段）
            options.AddPolicy(RateLimitPolicies.ForgotPassword, httpContext =>
            {
                var ipAddress = httpContext.Connection.RemoteIpAddress?.ToString()
                                ?? "unknown";
                return RateLimitPartition.GetFixedWindowLimiter(
                    $"forgot-password:{ipAddress}",
                    _ => new FixedWindowRateLimiterOptions
                    {
                        Window = TimeSpan.FromHours(1),
                        PermitLimit = 3,
                        QueueLimit = 0
                    });
            });

            // ── 策略4：重发验证邮件 ───────────────────────
            // 算法：固定窗口
            // 规则：同一 IP，每小时最多 3 次
            // 原因：它会触发发邮件，攻击者可以反复调用让系统滥发邮件
            options.AddPolicy(RateLimitPolicies.ResendVerification, httpContext =>
            {
                var ip = httpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";
                return RateLimitPartition.GetFixedWindowLimiter(
                    $"resend-verification:{ip}",
                    _ => new FixedWindowRateLimiterOptions
                    {
                        Window = TimeSpan.FromHours(1),
                        PermitLimit = 3,
                        QueueLimit = 0
                    });
            });

            // ── 策略5：公开浏览接口 ──────────────────────────
            // 算法：令牌桶
            // 规则：
            //   已登录用户：按用户ID分区，每分钟 120 次（更宽松）
            //   未登录用户：按 IP 分区，每分钟 60 次
            // 原因：
            //   - 允许正常用户快速翻页（令牌桶支持短暂突发）
            //   - 已登录用户给更高配额（他们是真实注册用户，风险更低）
            //   - 公司/学校共用 IP 的情况下，按 IP 限制可能误伤，
            //     但未登录用户无法区分个体，只能按 IP
            options.AddPolicy(RateLimitPolicies.Browse, httpContext =>
            {
                // 检查是否已登录（JWT 认证中间件已经处理过了）
                var userId = httpContext.User?.FindFirst(
                    ClaimTypes.NameIdentifier)?.Value;

                if (!string.IsNullOrEmpty(userId))
                    // 已登录：按用户 ID 分区，配额更高
                    return RateLimitPartition.GetTokenBucketLimiter(
                        $"browse:user:{userId}",
                        _ => new TokenBucketRateLimiterOptions
                        {
                            TokenLimit = 120, // 桶容量：最多积累 120 个令牌
                            ReplenishmentPeriod = TimeSpan.FromMinutes(1), // 每分钟补充
                            TokensPerPeriod = 120, // 每分钟补充 120 个令牌
                            AutoReplenishment = true, // 自动补充
                            QueueLimit = 0
                        });

                // 未登录：按 IP 分区
                var ipAddress = httpContext.Connection.RemoteIpAddress?.ToString()
                                ?? "unknown";
                return RateLimitPartition.GetTokenBucketLimiter(
                    $"browse:ip:{ipAddress}",
                    _ => new TokenBucketRateLimiterOptions
                    {
                        TokenLimit = 60,
                        ReplenishmentPeriod = TimeSpan.FromMinutes(1),
                        TokensPerPeriod = 60,
                        AutoReplenishment = true,
                        QueueLimit = 0
                    });
            });

            // ── 策略6：写操作 ─────────────────────────
            // 算法：令牌桶
            // 规则：
            //   已登录用户每分钟30次
            //   写操作必须登录，所以按用户 ID 分区
            //   未登录的写请求会被 [Authorize] 拦截，走不到这里
            options.AddPolicy(RateLimitPolicies.Write, httpContext =>
            {
                var userId = httpContext.User?.FindFirst(
                                 ClaimTypes.NameIdentifier)?.Value
                             ?? httpContext.Connection.RemoteIpAddress?.ToString()
                             ?? "unknown";

                return RateLimitPartition.GetTokenBucketLimiter(
                    $"write:{userId}",
                    _ => new TokenBucketRateLimiterOptions
                    {
                        TokenLimit = 30,
                        ReplenishmentPeriod = TimeSpan.FromMinutes(1),
                        TokensPerPeriod = 30,
                        AutoReplenishment = true,
                        QueueLimit = 0
                    });
            });
        });
        return services;
    }
}
```

#### 3.9 限流策略完整的应用

给所有需要添加限流的接口使用对应的限流策略

##### AuthController

打开 `UUcars.API/Controllers/AuthController.cs`：

```csharp
using Microsoft.AspNetCore.RateLimiting;

[ApiController]
[Route("auth")]
public class AuthController : ControllerBase
{
    // ✅ 注册
    [HttpPost("register")]
    [EnableRateLimiting(RateLimitPolicies.Register)]
    public async Task<IActionResult> Register(...) { ... }

    // ✅ 登录
    [HttpPost("login")]
    [EnableRateLimiting(RateLimitPolicies.Login)]
    public async Task<IActionResult> Login(...) { ... }

    // ✅ 忘记密码
    [HttpPost("forgot-password")]
    [EnableRateLimiting(RateLimitPolicies.ForgotPassword)]
    public async Task<IActionResult> ForgotPassword(...) { ... }

    // ✅ 重发验证邮件
    [HttpPost("resend-verification")]
    [EnableRateLimiting(RateLimitPolicies.ResendVerification)]
    public async Task<IActionResult> ResendVerification(...) {...}


    // 验证邮箱、重置密码接口不加限流
    // 原因：需要有效的 token 参数才能操作，攻击者无法无限枚举
}
```

##### CarsController

打开 `UUcars.API/Controllers/CarsController.cs`

```csharp
using Microsoft.AspNetCore.RateLimiting;

[ApiController]
[Route("cars")]
public class CarsController : ControllerBase
{
    // ✅ 公开车辆列表：令牌桶限流
    [HttpGet]
    [EnableRateLimiting(RateLimitPolicies.Browse)]
    public async Task<IActionResult> GetPaged(...) { ... }

    // ✅ 车辆详情：令牌桶限流
    [HttpGet("{id:int}")]
    [EnableRateLimiting(RateLimitPolicies.Browse)]
    public async Task<IActionResult> GetById(...) { ... }


    // ✅ 创建车辆草稿：令牌桶限流
    [HttpPost]
    [Authorize]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Create(...) { ... }

    // ✅ 上传车辆图片：令牌桶限流
    [HttpPost("{id:int}/images")]
    [Authorize]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> AddImage(...) { ... }

    // 其他接口无需格外的限流
    ...
}
```

##### OrdersController

打开 `UUcars.API/Controllers/OrdersController.cs`

```c#
[ApiController]
[Route("orders")]
[Authorize]
public class OrdersController : ControllerBase
{
    ...

    // ✅ 创建订单：令牌桶限流(防止刷单)
    [HttpPost]
    [Authorize]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Create(...) { ... }

    // ✅ 取消订单：令牌桶限流(防止刷库)
    [HttpPost("{id:int}/cancel")]
    [Authorize]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Cancel(...) { ... }

    // 其他接口无需格外的限流
    ...

}
```

##### FavoritesController

打开 `UUcars.API/Controllers/FavoritesController.cs`

```c#
[ApiController]
[Route("favorites")]
[Authorize]
public class FavoritesController : ControllerBase
{
    ...

    [HttpPost("{carId:int}")]
    [Authorize]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> AddFavorite(...) { ... }

    [HttpDelete("{carId:int}")]
    [Authorize]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> RemoveFavorite(...) { ... }

    // 其他接口无需格外的限流
    ...

}
```

##### UsersController

打开 `UUcars.API/Controllers/UsersController.cs`

```c#
[ApiController]
[Route("users")]
[Authorize]
public class UsersController : ControllerBase
{
    ...

    // PUT /users/me
    [HttpPut("me")]

    public async Task<IActionResult> UpdateMe( ... ) { ... }


}
```

##### ReviewsController

打开 `UUcars.API/Controllers/ReviewsController.cs`

```c#
[ApiController]
[Route("reviews")]
public class ReviewsController : ControllerBase
{
    ...

    // POST /reviews
    [HttpPost]
    [Authorize]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Create( ... ) { ... }

    [HttpGet("seller/{id:int}")]
    [EnableRateLimiting(RateLimitPolicies.Browse)]
    public async Task<IActionResult> GetSellerRating( ...) { ... }

}
```

> AdminController的接口:
>
> Admin 接口由 `[Authorize(Roles = "Admin")]` 严格保护，管理员数量极少，不需要限流。



### 4. 前端处理 429 响应

限流不只是后端的事。用户触发限流时，前端不应该显示一个红色的网络错误，而应该给友好的提示并告知等待时间。

因此我们需要在响应拦截器里进行处理：

打开 `uucars-web/src/api/client.ts`，在响应拦截器的错误处理里加入 429 的处理：

```typescript
// 在响应拦截器的 error 处理里（加在其他错误处理之前）
apiClient.interceptors.response.use(
  (response) => {
    // 成功处理（原有逻辑不变）
    return response;
  },
  (error: AxiosError) => {

    // ✅ 处理 429 Too Many Requests
    if (error.response?.status === 429) {
      // 读取 Retry-After 响应头（后端返回的秒数）
      const retryAfterHeader = error.response.headers["retry-after"];
      const seconds = retryAfterHeader
        ? parseInt(retryAfterHeader, 10)
        : 60; // 没有 Retry-After 头就默认提示60秒

      // 用 sonner toast 给用户友好提示
      toast.error(
        `Too many requests. Please wait ${seconds} seconds before trying again.`,
        { duration: 5000 }
      );

      // 返回一个标准格式的错误，让调用方知道是限流问题
      return Promise.reject(
        new Error(`Rate limited. Retry after ${seconds}s.`)
      );
    }

    // 其他错误处理（原有逻辑不变）
    return Promise.reject(error);
  }
);
```



### 5. 本地验证

启动项目（确保 Redis 也在运行）：

```bash
cd UUcars.API
dotnet run
```

用命令行快速发多次登录请求，验证限流生效：

```bash
# 快速发 15 次登录请求（限制是每分钟10次）
for i in $(seq 1 15); do
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -X POST http://localhost:5085/auth/login \
    -H "Content-Type: application/json" \
    -d '{"email":"test@test.com","password":"wrong"}')
  echo "请求 $i: HTTP $STATUS"
done
```

预期输出：

```
请求 1: HTTP 401   ← 密码错误（正常处理）
请求 2: HTTP 401
...
请求 10: HTTP 401
请求 11: HTTP 429  ← 被限流
请求 12: HTTP 429
请求 13: HTTP 429
请求 14: HTTP 429
请求 15: HTTP 429
```

验证响应头里有 `Retry-After`：

```bash
curl -v -X POST http://localhost:5085/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"test@test.com","password":"wrong"}' 2>&1 | grep -i "retry-after"

# 预期输出类似：
# < Retry-After: 47
```



### 6. 关于测试的处理

#### 6.1 单元测试

单元测试不走 HTTP 管道，直接调用 Service 方法，不受限流影响，无需任何改动。

#### 6.2 集成测试

限流会干扰集成测试。比如 `CoreFlowIntegrationTests` 里多次调用 `/auth/register` 或 `/auth/login`，可能触发限流导致测试失败。

在 `SqlServerTestFactory.cs` 的 `ConfigureWebHost` 里，把限流禁用掉（测试环境不需要限流）：

```csharp
protected override void ConfigureWebHost(IWebHostBuilder builder)
{
    builder.ConfigureServices(services =>
    {
        // 原有替换（DbContext、EmailService、Redis）...

        // ✅ 新增：测试环境禁用限流
            // 先移除所有已注册的 RateLimiter 相关服务
            var rateLimiterDescriptors = services
                .Where(d => d.ServiceType.FullName != null &&
                            d.ServiceType.FullName.Contains("RateLimit"))
                .ToList();
            foreach (var d in rateLimiterDescriptors)
                services.Remove(d);

            // 再注册完全无限制的
            services.AddRateLimiter(options =>
            {
                // 覆盖全局限流
                options.GlobalLimiter =
                    PartitionedRateLimiter.Create<HttpContext, string>(_ =>
                        RateLimitPartition.GetNoLimiter("no-limit"));

                // ✅ 必须把所有命名策略都注册为 NoLimiter
                // 否则 [EnableRateLimiting("xxx")] 找不到策略会抛 500
                foreach (var policyName in new[]
                             { "login", "register", "forgot-password", "resend-verification", "browse", "write" })
                    options.AddPolicy(policyName, _ =>
                        RateLimitPartition.GetNoLimiter("no-limit"));
            });
    });

    builder.UseEnvironment("Testing");
}
```

> **`RateLimitPartition.GetNoLimiter` 是什么？**
>
> ASP.NET Core 内置的"无限制"分区，任何请求都直接通过，相当于把限流关掉。只在测试环境用，生产环境绝对不用。



### 7. 编译和测试

```bash
dotnet build
dotnet test
```

预期：

```
Build succeeded.
    0 Warning(s)
    0 Error(s)

Test summary: total: XX, failed: 0, succeeded: XX
```



### 8. Git 提交

```bash
git add .
git commit -m "feat: rate limiting"
git push origin feature/v3-rate-limiting

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-rate-limiting \
  -m "merge: feature/v3-rate-limiting into develop"
git push origin develop
git branch -d feature/v3-rate-limiting
git push origin --delete feature/v3-rate-limiting
```



### Step 59 完成状态

```
知识点：
✅ 理解固定窗口算法（原理、边界突刺缺陷、适用场景）
✅ 理解滑动窗口算法（无边界突刺、内存占用更高）
✅ 理解令牌桶算法（允许突发、平滑限速、适合浏览接口）
✅ 理解 QueueLimit=0 的含义（超出直接拒绝，不排队等待）
✅ 理解限流中间件在管道里的位置（必须在认证之前）
✅ 理解按 IP 和按用户 ID 分区的区别和选择依据

实现：
✅ 零依赖，使用 ASP.NET Core 8 内置 RateLimiter
✅ 6 个限流策略
✅ OnRejected 回调（返回标准 ApiResponse + Retry-After 响应头）
✅ [EnableRateLimiting] 应用到 AuthController 和 CarsController
✅ 前端 Axios 拦截器处理 429（读 Retry-After，显示 toast）
✅ 集成测试里用 GetNoLimiter 禁用限流
✅ 命令行验证：前10次401，后5次429，Retry-After 头存在
✅ dotnet build + dotnet test 通过
✅ Git commit + 合并回 develop 完成
```



## Step 60 · Hangfire 后台任务 + Application Insights

### 这一步做什么

Step 59 加了限流，保护了系统入口。现在来解决一个一直存在但还没修复的问题：**邮件发送的脆弱性**。

用户注册这个动作，本质上包含两件**性质不同**的事：

```
用户注册  =  [核心事务]  +  [后续副作用]
              写数据库        发验证邮件
              必须成功         失败可补救
              要快             可以慢
```

打开 V2 的注册流程

```c#
public class UserService
{
    ...

    public async Task<UserResponse> RegisterAsync(string username, string email, string password,
        CancellationToken cancellationToken = default)
    {
        // 1. 检查邮箱是否已被注册
        var existing = await _userRepository.GetByEmailAsync(email, cancellationToken);
        if (existing != null) throw new UserAlreadyExistsException(email);

        // 2. 构建用户实体（先不填 PasswordHash）
        var user = new User
        {
            Username = username,
            Email = email.ToLower(), // 统一存小写，保持一致性
            Role = UserRole.User, // 注册的用户默认是普通用户
            EmailConfirmed = false, // V1 不做邮箱验证，默认 false
            // 邮件验证的token
            EmailConfirmationToken = TokenGenerator.Generate(),
            EmailConfirmationTokenExpiry = DateTime.UtcNow.AddHours(24),
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };

        // 3. Hash 密码（细节在 Step 09 讲解）
        user.PasswordHash = _passwordHasher.HashPassword(user, password);

        // 4. 存入数据库
        var created = await _userRepository.AddAsync(user, cancellationToken);

        // 先保存用户，再发邮件
        // 如果邮件发送失败，用户可以通过"重新发送"功能补救
        try
        {
            await _emailService.SendEmailVerificationAsync(
                created.Email,
                created.EmailConfirmationToken!,
                cancellationToken);
        }
        catch (Exception ex)
        {
            // 邮件发送失败不阻断注册流程
            // 用户已成功写入数据库，可以通过"重新发送验证邮件"功能补救
            _logger.LogWarning(ex, "Failed to send verification email to {Email}", created.Email);
        }

        _logger.LogInformation("New user registered: {Email}", created.Email);

        // 5. 返回 DTO（不包含 PasswordHash）
        return MapToResponse(created);
    }

    ...

}
```

逻辑是这样的：

```
用户点击注册
  → AuthController.Register()
    → UserService.RegisterAsync()
      → 写入数据库
      → EmailService.SendEmailConfirmationAsync()   ← 同步调用 Resend API
        → 等待 Resend 响应（可能 200ms，可能 2000ms，可能超时）
    → 返回 201
```

问题出在第三步：`await` 的方式把这两件事**串在同一条链上**， 导致注册逻辑和**邮件发送是同步（耦合）的**。

整个注册请求必须等待 Resend API 响应才能返回给用户。

这意味着：

- Resend 慢了 → 用户等待
- Resend 短暂故障 → 注册失败（虽然用户数据已经写入数据库）
- Resend 超时 → 用户看到 500 错误，但账号其实已经创建了

**这是一个典型的"主流程不应该依赖外部服务"的问题。**

在真实生产项目里，任何发邮件、发短信、发通知的操作，都应该异步化——把任务放入队列，立即返回给用户，后台慢慢处理。

这样用户的体验从：

```
用户点击"注册"
→ 等待... 等待... 等待...（3秒，邮件发完才返回）
→ "注册成功"

如果邮件服务挂掉
→ "注册失败" ❌

但实际上数据库已经写入了。
用户再试一次 → "邮箱已被注册" ❌

用户懵了。
```

变成

```
用户点击"注册"
→ 立刻返回（< 100ms）
→ "注册成功，验证邮件已发送"
→ 几秒后邮件到达收件箱

如果邮件服务挂掉
用户账号正常创建。
邮件服务恢复后，队列自动补发邮件。
用户最终会收到，只是晚了一点。
```

这就是 **后台任务队列（Background Job Queue）** 的核心价值。

**一句话总结**：

> **await：邮件发送的问题，变成了用户注册的问题。**
>
> **队列：邮件发送的问题，只是邮件发送的问题。**



### 为什么用 Hangfire方案？

可能的几种后台任务的方案：

**方案一：`IHostedService` / `BackgroundService`（.NET 内置）**

```csharp
// 这是最简单的后台任务方式
public class EmailBackgroundService : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            // 自己轮询，自己实现重试，自己实现持久化...
        }
    }
}
```

问题：需要自己实现任务队列、重试机制、失败记录、可视化面板。工作量很大，而且没有持久化——应用重启后，队列里还没执行的任务全部丢失。

**方案二：Azure Service Bus / RabbitMQ / Redis Streams**

分布式消息队列。功能强大，但复杂度高，需要额外的基础设施。对于我们的场景（单实例应用，任务量不大）是过度设计。

**方案三：Hangfire**

```
优点：
- 任务持久化到 SQL Server（应用重启不丢失）
- 内置重试机制（失败自动重试，指数退避）
- 内置 Dashboard（可视化查看任务状态）
- 支持多种任务类型（Fire-and-Forget / Recurring / Delayed / Continuation）
- 复用现有 SQL Server，不需要额外基础设施
- 生产项目里非常常见，面试被问到的概率高

缺点：
- 给 SQL Server 加了几张系统表（Hangfire 自动创建）
- 不适合极高频任务（每秒几千个）
```

对于 UUcars 的场景（注册邮件、密码重置邮件、定时清理），Hangfire 是最合适的选择。



### Hangfire 的核心概念

Hangfire提供了一些核心方法和配置属性来实现不同的任务

- 核心方法， 通过静态工具类， 比如 `BackgroundJob`，提供的方法
- 核心配置， 通过扩展方法， 比如`AddHangfire`, 挂在 `IServiceCollection` 上进行配置

#### 任务类型

##### **Fire-and-Forget（触发即忘）**

```csharp
BackgroundJob.Enqueue(() => emailService.SendAsync(...));
```

- 调用后立即返回，任务放入队列
- 后台 Worker 取出任务执行
- 执行失败自动重试（默认重试 10 次，指数退避）
- **适用场景：发邮件、发通知、记录日志等一次性任务**

##### **Recurring Job（定时任务）**

```csharp
RecurringJob.AddOrUpdate("cleanup-tokens",
    () => cleanupService.CleanExpiredTokensAsync(),
    Cron.Daily);
```

- 按 Cron 表达式定期执行
- 应用启动时自动注册，重启后继续执行
- **适用场景：每天清理过期数据、每小时生成报表等**

##### **Delayed Job（延迟执行）**

```csharp
BackgroundJob.Schedule(() => someService.DoSomething(), TimeSpan.FromHours(24));
```

- 在指定时间后执行
- **适用场景：24小时后发送提醒邮件、订单超时自动取消等**

##### **Continuation（链式任务）**

```csharp
var jobId = BackgroundJob.Enqueue(() => step1());
BackgroundJob.ContinueJobWith(jobId, () => step2());
```

- 前一个任务完成后触发下一个
- **适用场景：数据处理流水线**

这一步用到前两种：Fire-and-Forget（邮件发送）和 Recurring Job（Token 清理）。

#### 核心配置

进行配置的静态方法都挂在 `IServiceCollection` 上。 类似如下：

```c#
// Hangfire 包内部大概长这样
public static class HangfireServiceCollectionExtensions
{
    public static IServiceCollection AddHangfire(
        this IServiceCollection services,   // this 关键字 = 扩展方法
        Action<IGlobalConfiguration> configuration)
    {
        // 内部帮你注册一堆 Hangfire 需要的服务
        ...
        return services;
    }
}
```

> `this IServiceCollection` 这个语法的意思是：**把这个方法挂到 IServiceCollection 类型上**，可以像调用它自己的方法一样调用。
>
> ```c#
> builder.Services.AddControllers();        // ASP.NET 提供的扩展方法
> builder.Services.AddDbContext<AppDbContext>(); // EF Core 提供的扩展方法
> builder.Services.AddHangfire(...);        // Hangfire 提供的扩展方法
> builder.Services.AddScoped<IUserRepository, UserRepository>(); // 原生方法
> ```

常用的核心配置：

##### 存储配置（必须配）

```c#
// Program.cs
builder.Services.AddHangfire(config => config
    .UsePostgreSqlStorage(connectionString)   // PostgreSQL
    .UseSqlServerStorage(connectionString)    // SQL Server
    .UseRedis(connectionString)               // Redis
    .UseInMemoryStorage()                     // 内存，仅开发用，重启丢失
);
```

```
选哪个：你数据库用什么就用什么，不需要额外部署新服务
```

##### Worker 数量配置

```c#
builder.Services.AddHangfireServer(options => {
    options.WorkerCount = 5;  // 同时执行几个任务，默认是 CPU核心数 * 5
});
```

```
使用场景：
发邮件任务不需要太多并发 → 设小一点，比如 3-5
CPU密集型任务             → 设成 CPU 核心数
```

##### Dashboard 配置

```c#
app.UseHangfireDashboard("/hangfire", new DashboardOptions {
    // 生产环境加权限控制，不然任何人都能访问
    Authorization = [new HangfireAuthFilter()]
});

// 权限过滤器示例
public class HangfireAuthFilter : IDashboardAuthorizationFilter {
    public bool Authorize(DashboardContext context) {
        var httpContext = context.GetHttpContext();
        return httpContext.User.IsInRole("Admin");  // 只有 Admin 能看
    }
}
```

##### 过期任务清理

```c#
builder.Services.AddHangfire(config => config
    .UsePostgreSqlStorage(connectionString, new PostgreSqlStorageOptions {
        JobExpirationCheckInterval = TimeSpan.FromHours(1),  // 多久检查一次过期任务
    })
    .WithJobExpirationTimeout(TimeSpan.FromDays(7))  // 成功的任务保留多久
);
```

#### Hangfire 的架构

```
你的代码
  ↓  BackgroundJob.Enqueue(...)
Hangfire Client
  ↓  序列化任务信息（方法名、参数）
SQL Server（Hangfire 系统表）
  ↑  轮询取任务
Hangfire Server（后台 Worker）
  ↓  反序列化，调用实际方法
你的 Service（EmailService、CleanupService 等）
```

关键点：

1. 任务信息（方法名+参数）被序列化后存入 SQL Server
2. 应用重启不影响已入队的任务
3. Hangfire Server 是在应用进程里运行的（不是单独的进程），通过 `AddHangfireServer()` 启动



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-hangfire
git push -u origin feature/v3-hangfire
```



### 2. 安装 NuGet 包

```bash
cd UUcars.API
dotnet add package Hangfire --version 1.8.14
dotnet add package Hangfire.SqlServer --version 1.8.14
```

> **为什么选 `Hangfire.SqlServer`？**
>
> Hangfire 支持多种存储后端（SQL Server、Redis、PostgreSQL 等）。我们已经有 SQL Server，直接复用，不增加新的基础设施依赖。Hangfire 会在数据库里自动创建几张系统表（`HangFire.Job`、`HangFire.State` 等），第一次启动时自动完成，不需要手动建表。

确认包已安装：

```bash
cat UUcars.API.csproj | grep Hangfire
```

预期输出：

```xml
<PackageReference Include="Hangfire" Version="1.8.14" />
<PackageReference Include="Hangfire.SqlServer" Version="1.8.14" />
```



### 3. 配置 Hangfire（扩展方法）

和前面的 JWT、CORS、RateLimiting 配置保持一致的风格——封装成扩展方法，保持 `Program.cs` 简洁。

新建 `UUcars.API/Extensions/HangfireExtensions.cs`：

```csharp
using Hangfire;
using Hangfire.SqlServer;

namespace UUcars.API.Extensions;

public static class HangfireExtensions
{
    public static IServiceCollection AddHangfireServices(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        var connectionString = configuration.GetConnectionString("DefaultConnection")
            ?? throw new InvalidOperationException(
                "Connection string 'DefaultConnection' not found.");

        services.AddHangfire(config => config
            // 使用 SQL Server 作为存储后端
            .UseSqlServerStorage(connectionString, new SqlServerStorageOptions
            {
               	// 队列轮询间隔：Hangfire Server 多久检查一次队列
                // 默认 15 秒，对邮件发送来说可以接受
                // 如果需要更快响应，可以降到 5 秒
                QueuePollInterval = TimeSpan.FromSeconds(15),

                // 任务滑动不可见超时：任务被取走后多久没有完成算超时
                // 超时后重新放回队列（防止 Worker 崩溃导致任务永久丢失）
                SlidingInvisibilityTimeout = TimeSpan.FromMinutes(5), // 官方推荐显式设置

                // 自动删除已完成的任务（保留 7 天，避免数据库无限增长）
                JobExpirationCheckInterval = TimeSpan.FromHours(1)
            })
            // 使用结构化日志（接入已有的 Serilog）
            .UseRecommendedSerializerSettings()
        );

        // 注册 Hangfire Server（在当前进程里运行后台 Worker）
        services.AddHangfireServer(options =>
        {
            // Worker 线程数：同时处理多少个任务
            // 默认是 CPU 核心数 * 5，对我们足够
            options.WorkerCount = 5;

            // 队列名称：Worker 只处理哪些队列
            // 默认只处理 "default" 队列，我们暂时只用这一个
            options.Queues = new[] { "default" };
        });

        return services;
    }

}
```

**注册 Hangfire 服务**

打开 `UUcars.API/Program.cs`，在服务注册区域（其他 `Add*` 扩展方法附近）加入：

```csharp
// ── Hangfire 后台任务 ──────────
builder.Services.AddHangfireServices(builder.Configuration);

```



### 4. 邮件发送改为异步队列

这是这一步的核心改动：把同步邮件发送改为 Hangfire 异步任务。

#### 4.1 理解改动的范围

当前 V2 的邮件发送流程：

```csharp
// UserService.cs（当前 V2 代码）
public async Task<UserResponse> RegisterAsync(RegisterRequest request, ...)
{
    // ... 创建用户 ...
    await _context.SaveChangesAsync();

    // ❌ 同步发送邮件：整个请求等这一行完成
    await _emailService.SendEmailConfirmationAsync(user.Email, confirmationUrl);

    return MapToResponse(user);
}
```

改造目标：

```csharp
// UserService.cs（改造后）
public async Task<UserResponse> RegisterAsync(RegisterRequest request, ...)
{
    // ... 创建用户 ...
    await _context.SaveChangesAsync();

    // ✅ 异步入队：立即返回，邮件在后台发送
    BackgroundJob.Enqueue<IEmailService>(
        service => service.SendEmailConfirmationAsync(user.Email, confirmationUrl));

    return MapToResponse(user);
}
```

注意两处差异：

1. `await` 去掉了——不再等待邮件发送完成
2. 用 `BackgroundJob.Enqueue<IEmailService>` 而不是直接调用 `_emailService` （原因见下方说明）

#### 4.2 为什么用 `BackgroundJob.Enqueue<IEmailService>` 而不是 `_emailService`？

**方式一（错误）：**

```csharp
BackgroundJob.Enqueue(() => _emailService.SendEmailConfirmationAsync(email, url));
```

问题：Hangfire 序列化任务时，会把 `_emailService` 这个对象实例序列化进去。 `IEmailService` 的实现（`ResendEmailService`）包含 `HttpClient`、API Key 等， 无法被正确序列化和反序列化。应用重启后，从 SQL Server 恢复任务时， Hangfire 无法还原这个对象，任务会永久失败。

**方式二（正确）：**

```csharp
BackgroundJob.Enqueue<IEmailService>(
    service => service.SendEmailConfirmationAsync(email, url));
```

Hangfire 序列化的是：

- 类型：`IEmailService`
- 方法：`SendEmailConfirmationAsync`
- 参数：`email`（字符串），`url`（字符串）

执行时，Hangfire 从 DI 容器里解析 `IEmailService`，调用对应方法。 DI 容器保证每次都拿到正确配置的实例。这才是正确的姿势。

#### 4.3 注入 `IBackgroundJobClient`

`UserService` 当前的构造函数里没有 Hangfire 依赖，需要注入。

打开 `UUcars.API/Services/UserService.cs`：

```csharp
using Hangfire;

public class UserService
{
    private readonly IUserRepository _userRepository;
    private readonly IEmailService _emailService;
    private readonly IBackgroundJobClient _backgroundJobClient;
    private readonly ILogger<UserService> _logger;

    public UserService(
        IUserRepository userRepository,
        IEmailService emailService,
        IBackgroundJobClient backgroundJobClient,   // ✅ 新增
        ILogger<UserService> logger)
    {
        _userRepository = userRepository;
        _emailService = emailService;
        _backgroundJobClient = backgroundJobClient; // ✅ 新增
        _logger = logger;
    }
```

> **`IBackgroundJobClient` 是什么？**
>
> 这是 Hangfire 提供的接口，封装了 `BackgroundJob.Enqueue` 等静态方法的实例版本。
>
> 为什么用接口而不是直接调静态方法 `BackgroundJob.Enqueue(...)`？
>
> **可测试性**。静态方法无法在单元测试里被替换（Mock）， 而 `IBackgroundJobClient` 是接口，可以在测试里注入 `FakeBackgroundJobClient`， 验证"邮件任务是否被正确入队"而不真的发邮件。
>
> Hangfire 注册 `AddHangfire()` 后，`IBackgroundJobClient` 会自动注册到 DI 容器。

#### 4.4 修改 RegisterAsync

找到 `UserService.RegisterAsync` 方法，修改邮件发送部分：

```csharp
// 改之前
try
{
    await _emailService.SendEmailVerificationAsync(
        created.Email,
        created.EmailConfirmationToken!,
        cancellationToken);
}
catch (Exception ex)
{
    // 邮件发送失败不阻断注册流程
    // 用户已成功写入数据库，可以通过"重新发送验证邮件"功能补救
    _logger.LogWarning(ex, "Failed to send verification email to {Email}", created.Email);
}

_logger.LogInformation("New user registered: {Email}", created.Email);
```

```c#
// 改之后
// try/catch 不再需要：Hangfire 有内置重试机制（失败自动重试10次，指数退避）
// 邮件发送失败会在 Hangfire Dashboard 里显示，可以手动重试
_backgroundJobClient.Enqueue<IEmailService>(
    service => service.SendEmailVerificationAsync(
        created.Email,
        created.EmailConfirmationToken!,
        CancellationToken.None));  // Hangfire 序列化参数时不支持 CancellationToken，必须用 None

_logger.LogInformation(
    "New user registered: {Email}, verification email job enqueued", created.Email);
```

关键改动：

- `await _emailService.SendEmailConfirmationAsync(...)` → `_backgroundJobClient.Enqueue<IEmailService>(...)`
- 去掉了 `await`（不等待）
- 日志改为"job enqueued"，明确表示任务已入队而不是邮件已发送

#### 4.5 修改 ResendVerificationAsync

```c#
// 改之前
await _emailService.SendEmailVerificationAsync(
    user.Email, newToken, cancellationToken);

_logger.LogInformation("Verification email resent to: {Email}", email);
```

```c#
// 改之后
_backgroundJobClient.Enqueue<IEmailService>(
    service => service.SendEmailVerificationAsync(
        user.Email, newToken, CancellationToken.None));

_logger.LogInformation(
    "Verification email resend job enqueued for: {Email}", email);
```

#### 4.6 修改 ForgotPasswordAsync

同样找到 `ForgotPasswordAsync` 方法，修改邮件发送部分：

```csharp
// 改之前
await _emailService.SendPasswordResetAsync(
    user.Email, resetToken, cancellationToken);

_logger.LogInformation("Password reset email sent to: {Email}", email);
```

```c#
// 改之后
_backgroundJobClient.Enqueue<IEmailService>(
    service => service.SendPasswordResetAsync(
        user.Email, resetToken, CancellationToken.None));

_logger.LogInformation(
    "Password reset email job enqueued for: {Email}", email);
```

#### 4.7 不需要修改的地方

- `_emailService` 字段**保留**，`VerifyEmailAsync`、`ResetPasswordAsync` 等方法不涉及发邮件，不需要改
- `LoginAsync`、`GetCurrentUserAsync`、`UpdateCurrentUserAsync`、`MapToResponse` **完全不变**
- `VerifyEmailAsync`、`ResetPasswordAsync` **完全不变**



### 5. 更新测试

`UserService` 的构造函数多了 `IBackgroundJobClient` 依赖，现有的单元测试会编译失败。

#### 5.1 新建 FakeBackgroundJobClient

打开 `UUcars.Tests/Fakes/`，新建 `FakeBackgroundJobClient.cs`：

```csharp
using Hangfire;

namespace UUcars.Tests.Fakes;

/// <summary>
///     测试用的 BackgroundJobClient：记录入队的任务，不真正执行
/// </summary>
public class FakeBackgroundJobClient : IBackgroundJobClient
{
    // 记录所有入队的任务（方便在测试里断言"是否入队了"）
    public List<string> EnqueuedJobs { get; } = new();

    public string Enqueue(Job job, IState state)
    {
        EnqueuedJobs.Add(job.Method.Name);
        return Guid.NewGuid().ToString(); // 返回一个假的 Job ID
    }

    public bool ChangeState(string jobId, IState state, string? expectedCurrentState)
        => true;

    public string Create(Job job, IState state)
    {
        EnqueuedJobs.Add(job.Method.Name);
        return Guid.NewGuid().ToString();
    }
}
```

#### 5.2 更新 UserServiceTests 单元测试

打开 `UUcars.Tests/Services/UserServiceTests.cs`，在 `CreateService` 辅助方法里加入 `FakeBackgroundJobClient`：

```csharp
private static (UserService service, FakeBackgroundJobClient jobClient) CreateService(
    FakeUserRepository? userRepo = null)
{
    var jobClient = new FakeBackgroundJobClient();
    var config = new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["App:FrontendUrl"] = "https://localhost:5173"
        })
        .Build();

    var service = new UserService(
        userRepo ?? new FakeUserRepository(),
        new FakeEmailService(),
        jobClient,                              // ✅ 新增
        NullLogger<UserService>.Instance
    );

    return (service, jobClient);
}
```

**改为 Hangfire 后，测试逻辑如何调整？**

当前很多测试依赖 `FakeEmailService` 里存的 Token：

```c#
// 注册后从 FakeEmailService 里取出 Token 做后续操作
var token = emailService.SentVerificationEmails[0].Token;
await service.VerifyEmailAsync(token);
```

改为 Hangfire 后，邮件是"入队"而不是"直接发送"，`FakeBackgroundJobClient` 只记录了方法名，**没有记录 Token 参数**。这意味着这些测试无法再从邮件服务里取 Token。

**思路：直接从数据库（FakeUserRepository）取 Token**

不依赖邮件服务，注册后直接从 `repo` 里读用户的 `EmailConfirmationToken`：

```c#
var user = await repo.GetByEmailAsync("test@example.com");
var token = user!.EmailConfirmationToken;
```

这更符合测试的本质：测的是业务逻辑，不是邮件发送。

修改后的单元测试

```c#
public class UserServiceTests
{
    // v3 更新：
    // - 返回 (service, fakeBackgroundJobClient) 元组
    // - fakeEmailService 内部保留但不再从外部断言邮件内容
    //   原因：邮件改为 Hangfire 异步入队，不再直接发送
    //   Token 的验证改为从 FakeUserRepository 直接读取
    private static (UserService Service, FakeBackgroundJobClient JobClient)
        CreateService(FakeUserRepository repo)
    {
        var jwtSettings = Options.Create(new JwtSettings
        {
            Secret = "test-secret-key-at-least-32-characters!",
            ExpiresInMinutes = 60,
            Issuer = "TestIssuer",
            Audience = "TestAudience"
        });

        var fakeEmailService = new FakeEmailService();
        var fakeBackgroundJobClient = new FakeBackgroundJobClient();

        var service = new UserService(
            repo,
            new PasswordHasher<User>(),
            new JwtTokenGenerator(jwtSettings),
            fakeEmailService,
            fakeBackgroundJobClient,
            NullLogger<UserService>.Instance
        );

        return (service, fakeBackgroundJobClient);
    }

    // ===== 注册测试 =====

    [Fact]
    public async Task RegisterAsync_WithNewEmail_ShouldReturnUserResponseAndEnqueueEmailJob()
    {
        var repo = new FakeUserRepository();
        var (service, jobClient) = CreateService(repo);

        var result = await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        Assert.NotNull(result);
        Assert.Equal("test@example.com", result.Email);
        Assert.Equal("User", result.Role);

        // V3 更新：验证邮件 Job 已入队（不再验证邮件是否直接发送）
        Assert.Single(jobClient.EnqueuedJobs);
        Assert.Contains("SendEmailVerificationAsync", jobClient.EnqueuedJobs);
    }

    [Fact]
    public async Task RegisterAsync_WithExistingEmail_ShouldThrowUserAlreadyExistsException()
    {
        var repo = new FakeUserRepository();
        repo.Seed(new User
        {
            Id = 1,
            Email = "existing@example.com",
            Username = "existing",
            PasswordHash = "somehash",
            Role = UserRole.User
        });

        var (service, _) = CreateService(repo);

        await Assert.ThrowsAsync<UserAlreadyExistsException>(() => service.RegisterAsync(
            "newuser",
            "existing@example.com",
            "Test@123456"
        ));
    }

    [Fact]
    public async Task RegisterAsync_ShouldNotStorePasswordAsPlainText()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        var stored = await repo.GetByEmailAsync("test@example.com");
        Assert.NotNull(stored);
        Assert.NotEqual("Test@123456", stored.PasswordHash);
        Assert.True(stored.PasswordHash.Length > 20);
    }

    // ===== 登录测试 =====

    [Fact]
    public async Task LoginAsync_WithUnverifiedEmail_ShouldThrowEmailNotConfirmedException()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        // 注册后不验证邮箱，直接登录应被拒绝
        await Assert.ThrowsAsync<EmailNotConfirmedException>(() => service.LoginAsync(
            "test@example.com",
            "Test@123456"
        ));
    }

    [Fact]
    public async Task LoginAsync_WithVerifiedEmail_ShouldReturnLoginResponse()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        // V3 更新：Token 直接从 repo 读取，不再从 FakeEmailService 取
        // 原因：邮件改为异步入队，FakeEmailService 不再收到真实调用
        var user = await repo.GetByEmailAsync("test@example.com");
        var token = user!.EmailConfirmationToken;
        await service.VerifyEmailAsync(token!);

        var result = await service.LoginAsync(
            "test@example.com",
            "Test@123456"
        );

        Assert.NotNull(result);
        Assert.NotEmpty(result.Token);
    }

    [Fact]
    public async Task LoginAsync_WithWrongPassword_ShouldThrowInvalidCredentialsException()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        await Assert.ThrowsAsync<InvalidCredentialsException>(() => service.LoginAsync(
            "test@example.com",
            "WrongPassword"
        ));
    }

    [Fact]
    public async Task LoginAsync_WithNonExistentEmail_ShouldThrowInvalidCredentialsException()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await Assert.ThrowsAsync<InvalidCredentialsException>(() => service.LoginAsync(
            "notexist@example.com",
            "Test@123456"
        ));
    }

    // ===== 邮箱验证测试 =====

    [Fact]
    public async Task VerifyEmailAsync_WithValidToken_ShouldConfirmEmail()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        // V3 更新：直接从 repo 取 Token
        var user = await repo.GetByEmailAsync("test@example.com");
        var token = user!.EmailConfirmationToken;

        await service.VerifyEmailAsync(token!);

        var updated = await repo.GetByEmailAsync("test@example.com");
        Assert.True(updated!.EmailConfirmed);
        Assert.Null(updated.EmailConfirmationToken);
        Assert.Null(updated.EmailConfirmationTokenExpiry);
    }

    [Fact]
    public async Task VerifyEmailAsync_WithInvalidToken_ShouldThrowInvalidTokenException()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await Assert.ThrowsAsync<InvalidTokenException>(() => service.VerifyEmailAsync(
            "completely-wrong-token"
        ));
    }

    [Fact]
    public async Task VerifyEmailAsync_WithExpiredToken_ShouldThrowInvalidTokenException()
    {
        var repo = new FakeUserRepository();
        repo.Seed(new User
        {
            Id = 1,
            Email = "test@example.com",
            Username = "testuser",
            PasswordHash = "hash",
            Role = UserRole.User,
            EmailConfirmed = false,
            EmailConfirmationToken = "expired-token",
            EmailConfirmationTokenExpiry = DateTime.UtcNow.AddHours(-1)
        });

        var (service, _) = CreateService(repo);

        await Assert.ThrowsAsync<InvalidTokenException>(() => service.VerifyEmailAsync(
            "expired-token"
        ));
    }

    [Fact]
    public async Task ResendVerificationAsync_WithUnverifiedEmail_ShouldEnqueueEmailJob()
    {
        var repo = new FakeUserRepository();
        var (service, jobClient) = CreateService(repo);

        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        // 注册时已入队一次
        Assert.Single(jobClient.EnqueuedJobs);

        await service.ResendVerificationAsync("test@example.com");

        // 重发后共入队两次
        Assert.Equal(2, jobClient.EnqueuedJobs.Count);
        Assert.All(jobClient.EnqueuedJobs,
            job => Assert.Equal("SendEmailVerificationAsync", job));
    }

    [Fact]
    public async Task ResendVerificationAsync_WithNonExistentEmail_ShouldNotEnqueueJob()
    {
        var repo = new FakeUserRepository();
        var (service, jobClient) = CreateService(repo);

        // 不存在的邮箱：静默返回，不入队
        await service.ResendVerificationAsync("nobody@example.com");

        Assert.Empty(jobClient.EnqueuedJobs);
    }

    // ===== 密码重置测试 =====

    [Fact]
    public async Task ForgotPasswordAsync_WithValidVerifiedEmail_ShouldEnqueueResetEmailJob()
    {
        var repo = new FakeUserRepository();
        var (service, jobClient) = CreateService(repo);

        // 注册 + 验证邮箱
        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );
        var user = await repo.GetByEmailAsync("test@example.com");
        await service.VerifyEmailAsync(user!.EmailConfirmationToken!);

        // 发起重置密码
        await service.ForgotPasswordAsync("test@example.com");

        // 注册时入队一次(SendEmailVerificationAsync)
        // ForgotPassword 入队一次(SendPasswordResetAsync)
        Assert.Equal(2, jobClient.EnqueuedJobs.Count);
        Assert.Contains("SendPasswordResetAsync", jobClient.EnqueuedJobs);
    }

    [Fact]
    public async Task ForgotPasswordAsync_WithNonExistentEmail_ShouldNotEnqueueJob()
    {
        var repo = new FakeUserRepository();
        var (service, jobClient) = CreateService(repo);

        await service.ForgotPasswordAsync("nobody@example.com");

        Assert.Empty(jobClient.EnqueuedJobs);
    }

    [Fact]
    public async Task ForgotPasswordAsync_WithUnverifiedEmail_ShouldNotEnqueueJob()
    {
        var repo = new FakeUserRepository();
        var (service, jobClient) = CreateService(repo);

        // 注册但不验证邮箱
        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );

        // 清空注册时产生的入队记录，专注测试 ForgotPassword 的行为
        jobClient.EnqueuedJobs.Clear();

        // 未验证的账号不能重置密码，不应入队
        await service.ForgotPasswordAsync("test@example.com");

        Assert.Empty(jobClient.EnqueuedJobs);
    }

    [Fact]
    public async Task ResetPasswordAsync_WithValidToken_ShouldUpdatePasswordAndClearToken()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        // 注册 + 验证邮箱
        await service.RegisterAsync(
            "testuser",
            "test@example.com",
            "Test@123456"
        );
        var user = await repo.GetByEmailAsync("test@example.com");
        await service.VerifyEmailAsync(user!.EmailConfirmationToken!);

        // 发起重置，Token 直接从 repo 读
        await service.ForgotPasswordAsync("test@example.com");
        var updatedUser = await repo.GetByEmailAsync("test@example.com");
        var resetToken = updatedUser!.ResetPasswordToken;

        // 用新密码重置
        await service.ResetPasswordAsync(resetToken!, "NewPassword@123");

        // 验证：新密码可以登录
        var loginResult = await service.LoginAsync(
            "test@example.com",
            "NewPassword@123"
        );
        Assert.NotEmpty(loginResult.Token);

        // 验证：旧密码不能再登录
        await Assert.ThrowsAsync<InvalidCredentialsException>(() => service.LoginAsync(
            "test@example.com",
            "Test@123456"
        ));

        // 验证：Token 已清除，不能重复使用
        var finalUser = await repo.GetByEmailAsync("test@example.com");
        Assert.Null(finalUser!.ResetPasswordToken);
        Assert.Null(finalUser.ResetPasswordTokenExpiry);
    }

    [Fact]
    public async Task ResetPasswordAsync_WithInvalidToken_ShouldThrowInvalidTokenException()
    {
        var repo = new FakeUserRepository();
        var (service, _) = CreateService(repo);

        await Assert.ThrowsAsync<InvalidTokenException>(() => service.ResetPasswordAsync(
            "invalid-token",
            "NewPassword@123"
        ));
    }

    [Fact]
    public async Task ResetPasswordAsync_WithExpiredToken_ShouldThrowInvalidTokenException()
    {
        var repo = new FakeUserRepository();
        repo.Seed(new User
        {
            Id = 1,
            Email = "test@example.com",
            Username = "testuser",
            PasswordHash = "hash",
            Role = UserRole.User,
            EmailConfirmed = true,
            ResetPasswordToken = "expired-reset-token",
            ResetPasswordTokenExpiry = DateTime.UtcNow.AddHours(-1)
        });

        var (service, _) = CreateService(repo);

        await Assert.ThrowsAsync<InvalidTokenException>(() => service.ResetPasswordAsync(
            "expired-reset-token",
            "NewPassword@123"
        ));
    }
}
```

#### 5.3 更新集成测试

**问题所在**

集成测试里取 Token 的方式是：

```c#
// IntegrationTestBase.cs
var verifyToken = Factory.FakeEmail.SentVerificationEmails
    .Last(x => x.Email == email).Token;

// CoreFlowIntegrationTests.cs
var verifyToken = Factory.FakeEmail.SentVerificationEmails
    .Last(x => x.Email == "test@example.com").Token;
```

改为 Hangfire 后，`UserService.RegisterAsync` 调用的是：

```c#
_backgroundJobClient.Enqueue<IEmailService>(
    service => service.SendEmailVerificationAsync(...));
```

**`IEmailService` 不再被直接调用**，所以 `FakeEmailService.SentVerificationEmails` 永远是空列表，`Last()` 会抛 `InvalidOperationException`，测试直接崩。

**解决思路**

和单元测试一样：**直接从数据库查 Token**，不再依赖 `FakeEmailService`。

集成测试有真实的数据库（Testcontainers SQL Server），可以直接通过 `DbContext` 查询。

需要在 `SqlServerTestFactory` 里暴露一个查询 Token 的方法。

##### 修改一：`SqlServerTestFactory.cs`

**移除 `FakeEmail` 属性，改为暴露 `DbContext` 或直接提供查 Token 的辅助方法：**

```csharp
public class SqlServerTestFactory : WebApplicationFactory<Program>, IAsyncLifetime
{
    // ✅ 移除：不再需要 FakeEmail
    // public FakeEmailService FakeEmail { get; } = new();

    // ✅ 新增：暴露 DbContext 查询能力，供 IntegrationTestBase 直接查 Token
    public AppDbContext GetDbContext()
    {
        var scope = Services.CreateScope();
        return scope.ServiceProvider.GetRequiredService<AppDbContext>();
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.ConfigureServices(services =>
        {
            // 原有：替换 DbContext（不变）
            // ...

            // ✅ 移除：不再需要替换 IEmailService 为 FakeEmailService
            // var emailDescriptor = services.SingleOrDefault(...)
            // services.Remove(emailDescriptor);
            // services.AddSingleton<IEmailService>(FakeEmail);

            // ✅ 新增：替换 IBackgroundJobClient 为 Fake
            // 原因：不能在测试里真正调用 Hangfire（需要 SQL Server Hangfire 系统表）
            // FakeBackgroundJobClient 静默处理入队，不真正执行任务
            var jobClientDescriptor = services.SingleOrDefault(
                d => d.ServiceType == typeof(IBackgroundJobClient));
            if (jobClientDescriptor != null)
                services.Remove(jobClientDescriptor);

            services.AddSingleton<IBackgroundJobClient>(new FakeBackgroundJobClient());
        });

        builder.UseEnvironment("Testing");
    }

    // InitializeDatabaseAsync 和 CleanDatabaseAsync 完全不变
}
```

> **为什么要替换 `IBackgroundJobClient`？**
>
> Hangfire 注册后，`IBackgroundJobClient` 的真实实现会尝试把 Job 写入 SQL Server 的 Hangfire 系统表（`HangFire.Job` 等）。
>
> 但集成测试用的是 Testcontainers 临时数据库，`InitializeDatabaseAsync` 只跑了你的业务 Migration，没有 Hangfire 系统表。真实的 `IBackgroundJobClient` 一调用就会报错：表不存在。
>
> 替换为 `FakeBackgroundJobClient` 后，`Enqueue` 调用静默成功，不真正写任何东西。

##### 修改二：`IntegrationTestBase.cs`

**取 Token 的方式从 `FakeEmailService` 改为直接查数据库：**

```c#
protected async Task<string> RegisterAndLoginAsync(
    string email = "test@example.com",
    string username = "testuser",
    string password = "Test@123456")
{
    // Step 1：注册
    await Client.PostAsync("/auth/register", JsonContent(new
    {
        username, email, password
    }));

    // Step 2：直接从数据库取 EmailConfirmationToken
    // V3 更新：邮件改为 Hangfire 异步入队，FakeEmailService 不再收到调用
    // Token 已写入数据库，直接查比依赖 FakeEmailService 更可靠
    using var db = Factory.GetDbContext();
    var user = await db.Users
        .FirstOrDefaultAsync(u => u.Email == email.ToLower());
    var verifyToken = user!.EmailConfirmationToken;

    // Step 3：验证邮箱
    await Client.GetAsync($"/auth/verify-email?token={verifyToken}");

    // Step 4：登录拿 JWT
    var loginResponse = await Client.PostAsync("/auth/login", JsonContent(new
    {
        email, password
    }));

    var result = await DeserializeAsync<ApiResponseWrapper<LoginData>>(loginResponse);
    return result?.Data?.Token ?? string.Empty;
}
```

##### 修改三：`CoreFlowIntegrationTests.cs`

**`Login_WithValidCredentials_ShouldReturnToken` 里同样改为查数据库取 Token：**

```c#
[Fact]
public async Task Login_WithValidCredentials_ShouldReturnToken()
{
    await Client.PostAsync("/auth/register", JsonContent(new
    {
        username = "testuser",
        email = "test@example.com",
        password = "Test@123456"
    }));

    // V3 更新：直接从数据库取 Token
    using var db = Factory.GetDbContext();
    var user = await db.Users
        .FirstOrDefaultAsync(u => u.Email == "test@example.com");
    var verifyToken = user!.EmailConfirmationToken;

    await Client.GetAsync($"/auth/verify-email?token={verifyToken}");

    var response = await Client.PostAsync("/auth/login", JsonContent(new
    {
        email = "test@example.com",
        password = "Test@123456"
    }));

    Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    var result = await DeserializeAsync<ApiResponseWrapper<LoginData>>(response);
    Assert.NotNull(result?.Data?.Token);
    Assert.NotEmpty(result!.Data!.Token);
}
```

##### 修改四：AddServices 扩展方法

测试时，我们不需要注册 Hangfire 框架以及相关的中间件，因此直接跳过。

```c#
public static class HangfireExtensions
{
    public static IServiceCollection AddHangfireServices(
        this IServiceCollection services,
        IConfiguration configuration,
        IWebHostEnvironment environment // 新增
    )
    {
        // ✅ Testing 环境完全跳过 Hangfire 配置
        // 原因：AddHangfire 的 UseSqlServerStorage 会尝试连接数据库初始化系统表
        // Testcontainers 的数据库里没有 Hangfire 系统表，直接崩溃
        // Testing 环境只需要 FakeBackgroundJobClient（在 SqlServerTestFactory 里注册）
        if (environment.IsEnvironment("Testing"))
            return services;

        // 其余内容不变

        return services;
    }
}
```

同时修改注册服务的参数

```c#
    // Hangfire服务
    builder.Services.AddHangfireServices(builder.Configuration, builder.Environment);
```



##### 总结

| 文件                          | 修改内容                                                     |
| ----- |  |
| `SqlServerTestFactory.cs`     | 移除 `FakeEmail` 属性 + 移除替换 `IEmailService` 的代码 + 新增替换 `IBackgroundJobClient` 为 `FakeBackgroundJobClient` + 新增 `GetDbContext()` 方法 |
| `IntegrationTestBase.cs`      | `RegisterAndLoginAsync` 里取 Token 改为查数据库              |
| `CoreFlowIntegrationTests.cs` | `Login_WithValidCredentials` 里取 Token 改为查数据库         |
| 其余集成测试                  | **完全不变**，都通过 `RegisterAndLoginAsync` 取 Token，只改一处即可 |



### 6. 定期清除token

Hangfire除了能实现异步队列（BackgroundJob.Enqueue）的功能外，也能实现定时任务（RecurringJob.AddOrUpdate）。

我们使用 Hangfire 定期清理 Token。

#### 6.1. 新建 TokenCleanupService

新建 `UUcars.API/Services/TokenCleanupService.cs`：

```csharp
using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;

namespace UUcars.API.Services;

/// <summary>
///     负责清理数据库里的过期 Token
///     由 Hangfire 每天凌晨定时调用
/// </summary>
public class TokenCleanupService
{
    private readonly AppDbContext _context;
    private readonly ILogger<TokenCleanupService> _logger;

    public TokenCleanupService(AppDbContext context, ILogger<TokenCleanupService> logger)
    {
        _context = context;
        _logger = logger;
    }

    public async Task CleanExpiredTokensAsync()
    {
        var now = DateTime.UtcNow;

        // 清理过期的密码重置 Token
        // 找出所有 ResetPasswordTokenExpiry 已过期的用户，清空他们的 Token 字段
        var expiredPasswordResets = await _context.Users
            .Where(u => u.ResetPasswordTokenExpiry != null
                        && u.ResetPasswordTokenExpiry < now)
            .ToListAsync();

        if (expiredPasswordResets.Count > 0)
        {
            foreach (var user in expiredPasswordResets)
            {
                user.ResetPasswordToken = null;
                user.ResetPasswordTokenExpiry = null;
                user.UpdatedAt = now;
            }

            await _context.SaveChangesAsync();

            _logger.LogInformation(
                "Cleaned {Count} expired password reset tokens",
                expiredPasswordResets.Count);
        }
        else
        {
            _logger.LogInformation("No expired password reset tokens found");
        }
    }
}
```

> **为什么不直接用 `ExecuteDeleteAsync`（批量删除）？**
>
> `ExecuteDeleteAsync` 是 EF Core 7+ 的批量操作，性能更好，但对 Token 清理来说， 我们需要把 Token 字段清空（设为 null），而不是删除整行用户记录。 所以这里是 `ExecuteUpdate` 更合适，但为了代码清晰易懂， 先用标准的"查出来再改"方式，数量不大时性能没有区别。
>
> V3 学习阶段先写清楚逻辑，性能优化不是这里的重点。

#### 6.2 封装定时任务扩展方法

在现有的扩展方法里封装新的方法，并使用TokenCleanupService

```c#
public static class HangfireExtensions
{
    public static IServiceCollection AddHangfireServices(this IServiceCollection services, IConfiguration configuration)
    {
        ...
    }

    // 注册定时任务（Recurring Jobs）
    // 在 app.UseHangfire() 里调用，确保在应用完全启动后执行
    public static void UseHangfireJobs(this IApplicationBuilder app)
    {
        // 过期 Token 清理任务
        // Cron.Daily = 每天凌晨 00:00 执行
        // 凌晨执行原因：流量最低，对用户无感知
        RecurringJob.AddOrUpdate<TokenCleanupService>(
            "cleanup-expired-tokens", // 任务 ID（唯一标识，方便在 Dashboard 里识别）
            service => service.CleanExpiredTokensAsync(),
            Cron.Daily, // 执行频率
            new RecurringJobOptions
            {
                TimeZone = TimeZoneInfo.Utc // 统一用 UTC，避免时区问题
            }
        );
    }
}
```

#### 6.3 使用定时任务扩展方法

在主程序的中间件管道部分使用

```c#
...
app.UseCors(CorsExtensions.PolicyName);
app.UseRateLimiter();
app.UseAuthentication();
app.UseAuthorization();

...
// 定时清除过期token
app.UseHangfireJobs();

app.MapControllers();
app.Run();
```



### 7. Hangfire面板

Hangfire 提供了控制面板，通过自定义配置，可以使用。

控制面板需要权限判断，比如只有管理员的角色才可以访问。

Hangfire Dashboard 有自己的访问控制接口 `IDashboardAuthorizationFilter`，我们需要实现它来把 Dashboard 的访问权限接入已有的 JWT + Role 认证体系。

新建 `UUcars.API/Auth/HangfireAdminAuthorizationFilter.cs`：

```csharp
using Hangfire.Dashboard;

namespace UUcars.API.Auth;

/// <summary>
///     Hangfire Dashboard 访问授权过滤器
///     只允许已认证的 Admin 角色用户访问 /hangfire 路由
/// </summary>
public class HangfireAdminAuthorizationFilter : IDashboardAuthorizationFilter
{
    public bool Authorize(DashboardContext context)
    {
        var httpContext = context.GetHttpContext();

        // 必须已认证（登录）
        if (!httpContext.User.Identity?.IsAuthenticated ?? true)
            return false;

        // 必须是 Admin 角色
        return httpContext.User.IsInRole("Admin");
    }
}
```

> **注意：开发环境的特殊处理**
>
> 在本地开发时，你可能想直接访问 Dashboard 而不用每次都登录 Admin 账号。 可以在 `DashboardOptions` 里加判断：
>
> ```csharp
> Authorization = app.Environment.IsDevelopment()
>  ? new[] { new HangfireLocalDevAuthorizationFilter() }   // 开发环境：直接放行
>  : new[] { new HangfireAdminAuthorizationFilter() }      // 生产环境：必须 Admin
> ```
>
> 其中 `HangfireLocalDevAuthorizationFilter` 直接 `return true`。
>
> ```c#
> using Hangfire.Dashboard;
>
> namespace UUcars.API.Auth;
>
> /// <summary>
> /// 开发环境专用：直接放行，不做任何认证检查
> /// 只在 IsDevelopment() 时使用，生产环境永远不用这个
> /// </summary>
> public class HangfireLocalDevAuthorizationFilter : IDashboardAuthorizationFilter
> {
>     public bool Authorize(DashboardContext context)
>     {
>         return true;
>     }
> }
> ```
>
> 也可以为了保持一致性（开发环境和生产环境行为一致，避免"在我机器上好好的"问题）， 统一使用 `HangfireAdminAuthorizationFilter`。 开发时直接用 Admin 账号登录再访问 Dashboard。



**挂载 Hangfire相关中间件**

在 `app.Build()` 之后的中间件管道部分，加入 Hangfire 相关中间件：

完整的中间件顺序应该是：

```csharp
...

app.UseCors(CorsExtensions.PolicyName);
app.UseRateLimiter();
app.UseAuthentication();
app.UseAuthorization();

// ✅ 非 Testing 环境才挂载 Hangfire Dashboard 和定时任务
if (!app.Environment.IsEnvironment("Testing"))
{
    // ✅ Hangfire Dashboard（在认证之后）
    app.UseHangfireDashboard("/hangfire", new DashboardOptions
    {
        Authorization = app.Environment.IsDevelopment()
            ? new[] { new HangfireLocalDevAuthorizationFilter() } // 开发：直接放行
            : new[] { new HangfireAdminAuthorizationFilter() } // 生产：必须 Admin
    });
    // 定时清除过期token
    app.UseHangfireJobs();
}

app.MapControllers();
app.Run();
```



###  8. Application Insights 接入

#### 为什么要接入 Application Insights？

V2 的 Serilog 配置把日志输出到控制台和文件。本地开发时没问题，但在 Azure Container Apps 上：

- 日志分散在容器实例里，多实例时查日志很麻烦
- 文件日志在容器重启后丢失
- 没有统一的查询界面

Application Insights 是 Azure 的统一可观测性平台：

- 所有日志集中存储，可跨实例查询
- 自动收集请求追踪、异常、性能指标
- 提供 KQL（Kusto Query Language）查询界面
- 免费额度：5GB/月，对学习项目完全够用

#### 8.1 安装 NuGet 包

```bash
dotnet add package Serilog.Sinks.ApplicationInsights --version 4.0.0
dotnet add package Microsoft.ApplicationInsights.AspNetCore --version 2.22.0
```

#### 8.2 在 Azure Portal 创建 Application Insights 资源

1. 进入 [portal.azure.com](https://portal.azure.com/)

2. 搜索 **Application Insights** → 创建

3. 配置：
    - 订阅：选择你的订阅
    - 资源组：选择和 Container Apps 相同的资源组（如 `uucars-rg`）
    - 名称：`uucars-appinsights`
    - 区域：和 Container Apps 相同的区域
    - 资源模式：**基于工作区**（推荐，可以和 Log Analytics 整合）

4. 创建完成后，进入资源 → **概述** → 复制 **连接字符串** 格式类似：

    ```
    InstrumentationKey=5b68dc35-74f5-4651-b081-e8cd17527ffb;IngestionEndpoint=https://australiaeast-1.in.applicationinsights.azure.com/;LiveEndpoint=https://australiaeast.livediagnostics.monitor.azure.com/;ApplicationId=e7f5c240-d73b-4987-adcb-a1aa860c5634
    ```



#### 8.3 配置 Connection String

**本地开发（`appsettings.Development.json`）：**

不在本地配置 Application Insights，本地只用控制台输出，避免把开发时的测试日志发到 Azure。

```json
{
  "ApplicationInsights": {
    "ConnectionString": ""
  }
}
```

**生产环境（Azure Container Apps 环境变量）：**

Azure Portal → Container Apps → `uucars-api` → **环境变量** → 添加：

```
ApplicationInsights__ConnectionString = InstrumentationKey=xxx;IngestionEndpoint=https://...
```

> **为什么用双下划线 `__`？**
>
> ASP.NET Core 的配置系统用 `__` 表示嵌套层级， 等价于 `appsettings.json` 里的 `{ "ApplicationInsights": { "ConnectionString": "xxx" } }`。

#### 8.4 更新 Serilog 配置

打开 `UUcars.API/Program.cs`，找到 Serilog 的 Bootstrap Logger 配置，更新 `UseSerilog` 部分：

```csharp
builder.Host.UseSerilog((context, services, configuration) =>
{
    configuration
        .ReadFrom.Configuration(context.Configuration)
        .ReadFrom.Services(services)
        .WriteTo.Console()
        .WriteTo.File(
            "logs/uucars-.log",
            rollingInterval: RollingInterval.Day,
            retainedFileCountLimit: 30
        );

    // V3 修复：原本用 GetRequiredService<TelemetryConfiguration>()，
    // 一旦该服务未被成功注册就会直接抛 InvalidOperationException，
    // 导致 builder.Build() 失败、应用启动崩溃（2026-06 在 Container App
    // 上线后实际发生过一次，根因是订阅状态变动后 AI SDK 的服务注册
    // 出现了异常，具体内部原因未完全定位，详见 PR 描述）。
    //
    // 改用 GetService（允许返回 null）+ 判空，把"是否启用 Application
    // Insights 日志"降级为非关键路径：即使该服务因为任何原因未注册成功，
    // 应用本身依然能正常启动并提供核心业务功能，只是会失去 AI 日志能力。
    //
    // else 分支打印 Console 警告，是为了避免这种"静默失效"难以察觉——
    // 万一以后又复现类似问题，至少能在 Container App 的 Console log
    // stream 里看到提示，而不是悄无声息地丢失可观测性却毫无察觉。
    var aiConnStr = context.Configuration["ApplicationInsights:ConnectionString"];
    if (!string.IsNullOrEmpty(aiConnStr))
    {
        var telemetryConfig = services.GetService
            <Microsoft.ApplicationInsights.Extensibility.TelemetryConfiguration>();

        if (telemetryConfig != null)
            configuration.WriteTo.ApplicationInsights(telemetryConfig, new TraceTelemetryConverter());
        else
            Console.WriteLine("[WARNING] ApplicationInsights ConnectionString 已配置，" +
                              "但 TelemetryConfiguration 服务未成功注册，AI 日志功能未启用。");
    }
});
```

同时在服务注册里加入 Application Insights SDK：

```csharp
// ── Application Insights 服务 ──
// V3 修复：原本用 if (!string.IsNullOrEmpty(aiConnectionString)) 包裹，
// 只在配置了 ConnectionString 时才注册，目的是避免本地开发环境
// 把测试日志发到 Azure，同时省去不必要的初始化开销。
//
// 但这种"按需注册"模式存在隐患：UseSerilog 的 lambda 里（见下方）
// 同样独立判断了一次 ConnectionString 是否为空，两边的判断理论上该同步，
// 但 AddApplicationInsightsTelemetry() 内部的注册逻辑不完全透明，
// 实测出现过"传入了合法的 ConnectionString，却没有把
// TelemetryConfiguration 真正注册进 DI 容器"的情况，导致下游
// GetRequiredService<TelemetryConfiguration> 直接抛异常，整个应用启动崩溃。
//
// 改为无条件注册：AddApplicationInsightsTelemetry 即使传入空字符串
// 也不会报错，只是会处于"禁用遥测"状态（不发送数据），但依然会把
// TelemetryConfiguration 服务注册进容器。这样可以从根上保证该服务
// 一定存在，避免"注册条件"和"使用条件"不同步导致的崩溃。
var aiConnectionString = builder.Configuration["ApplicationInsights:ConnectionString"];
builder.Services.AddApplicationInsightsTelemetry(options => { options.ConnectionString = aiConnectionString; });

```

#### 8.5 验证 Application Insights 接收到日志

部署到 Azure 后（或者本地配置了 Connection String 后），验证步骤：

1. 进入 Azure Portal → Application Insights → **日志（Logs）**
2. 在查询编辑器里运行以下 KQL 查询（掌握这 4 个，工作中够用）：

**查询最近 1 小时的错误日志：**

```kusto
traces
| where timestamp > ago(1h)
| where severityLevel >= 3    // 3 = Warning, 4 = Error, 5 = Critical
| project timestamp, message, severityLevel, customDimensions
| order by timestamp desc
```

**查询响应时间超过 1 秒的请求：**

```kusto
requests
| where timestamp > ago(1h)
| where duration > 1000       // 单位：毫秒
| project timestamp, name, url, duration, resultCode
| order by duration desc
```

**查询某个用户的操作轨迹（按 UserId）：**

```kusto
traces
| where timestamp > ago(24h)
| where customDimensions["UserId"] == "123"
| project timestamp, message, customDimensions
| order by timestamp asc
```

**查询某个接口的调用频率（每 5 分钟）：**

```kusto
requests
| where timestamp > ago(1h)
| where name contains "Cars"  // 过滤包含 "Cars" 的接口
| summarize count() by bin(timestamp, 5m), name
| render timechart
```



### 9. 本地验证

#### 9.1 确保 SQL Server 正在运行

```bash
docker ps | grep sqlserver
```

如果没有运行：

```bash
docker-compose up -d sqlserver
```

#### 9.2 启动 API

```bash
cd UUcars.API
dotnet run
```

第一次启动时，Hangfire 会自动在数据库里创建系统表。查看日志，应该看到类似：

```
[Information] Starting Hangfire Server...
[Information] Hangfire Server started. Queues: 'default'
```

#### 9.3 访问 Hangfire Dashboard

用浏览器打开：`http://localhost:5085/hangfire`

你需要先登录 Admin 账号（通过前端登录页，或者直接用 Swagger/Scalar 登录获取 Token），然后才能访问 Dashboard。

Dashboard 里能看到：

- **Enqueued**：待处理的任务
- **Processing**：正在处理的任务
- **Succeeded**：已成功的任务
- **Failed**：失败的任务（可以手动重试）
- **Recurring**：定时任务列表

#### 9.4 测试邮件异步化

用 Scalar（`http://localhost:5065/scalar`）或 curl 注册一个新用户：

```bash
curl -X POST http://localhost:5065/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "username": "testuser11",
    "email": "test111@example.com",
    "password": "Test@1234"
  }'
```

预期行为：

1. **立即收到 201 响应**（不再等待邮件发送）

2. 查看控制台日志，看到：

    ```
    [Information] User 5 registered, email confirmation job enqueued
    ```

    注意：不是"email sent"，是"job enqueued"

3. 刷新 Hangfire Dashboard → **Enqueued** 或 **Succeeded** 里能看到 `SendEmailConfirmationAsync` 任务

#### 9.5 测试 TokenCleanupService 定时任务

不需要等到凌晨验证。可以在 Hangfire Dashboard 里手动触发：

1. Dashboard → **Recurring Jobs**
2. 找到 `cleanup-expired-tokens`
3. 点击 **Trigger now**
4. 切到 **Succeeded** 标签，确认任务执行成功



### 10. 编译和测试

```bash
dotnet build
```

预期：

```
Build succeeded.
    0 Warning(s)
    0 Error(s)
dotnet test
```

预期：

```
Test summary: total: XX, failed: 0, succeeded: XX
```

如果有测试失败，检查：

- `UserServiceTests` 的 `CreateService` 方法是否更新了 `IBackgroundJobClient` 参数
- `FakeBackgroundJobClient` 是否正确实现了接口
- 集成测试的 `SqlServerTestFactory` 是否需要处理 Hangfire（**通常不需要**，集成测试走 HTTP 管道，`IBackgroundJobClient` 已经注册在 DI 里，Hangfire Server 不影响测试）



### 11. Git 提交

```bash
# 确认所有修改
git status

# 暂存所有修改
git add .

# 提交
git commit -m "feat: Hangfire background jobs - async email sending + token cleanup + Application insights"

# 推送
git push origin feature/v3-hangfire

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-hangfire \
  -m "merge: feature/v3-hangfire into develop"
git push origin develop

# 删除功能分支（本地 + 远程）
git branch -d feature/v3-hangfire
git push origin --delete feature/v3-hangfire
```



### Step 60 完成状态

```
知识点：
✅ 理解同步邮件发送的脆弱性，以及异步队列的价值
✅ 理解 Hangfire 的核心架构（Client → SQL Server → Server → Service）
✅ 理解 Fire-and-Forget vs Recurring Job 的区别和适用场景
✅ 理解 BackgroundJob.Enqueue<T>() 的正确用法（类型参数 + DI 解析）
✅ 理解为什么用 IBackgroundJobClient 接口而不是静态方法（可测试性）
✅ 理解 Hangfire Dashboard 的访问控制（IDashboardAuthorizationFilter）
✅ 理解 Application Insights 在云端可观测性中的角色
✅ 掌握 4 个工作中常用的 KQL 查询

实现：
✅ 安装 Hangfire + Hangfire.SqlServer
✅ HangfireExtensions（服务注册 + Dashboard + 定时任务注册）
✅ HangfireAdminAuthorizationFilter（Admin 才能访问 Dashboard）
✅ TokenCleanupService（清理过期密码重置 Token）
✅ UserService.RegisterAsync 改为异步入队
✅ UserService.ForgotPasswordAsync 改为异步入队
✅ FakeBackgroundJobClient（单元测试用）
✅ UserServiceTests 更新（验证"入队"而不是"发送"）
✅ Application Insights 接入（Serilog Conditional Sink）
✅ 4 个 KQL 查询（错误日志、慢请求、用户轨迹、接口频率）
✅ 本地验证：注册后立即返回201，Dashboard 能看到任务
✅ dotnet build + dotnet test 通过
✅ Git commit + 合并回 develop 完成
```



## Step 61 · Refresh Token 机制

### 这一步做什么

Step 60 解决了邮件发送的脆弱性。现在来解决认证体系里一个同样真实的问题：**用户体验差的 Token 过期策略**。

V2 的认证流程，Token 的生命周期是这样的：

```
用户登录
  → 服务端签发 AccessToken（JWT，60分钟有效）
  → 前端存入 localStorage / authStore
  → 用户操作一切正常

60分钟后：
  → 前端发请求 → 服务端验证 Token → 401 Unauthorized
  → 前端收到 401 → 清除 authStore → 跳转登录页
  → 用户被迫重新登录
```

这个流程有两个问题：

**问题一：用户体验差**

- 用户正在填写一个表单（比如发布车辆），突然页面跳转到登录页，填写的内容全部丢失

**问题二：安全和便利的矛盾**

- AccessToken 有效期太短（10分钟）→ 用户频繁被踢出，体验差
- AccessToken 有效期太长（7天）→ Token 被盗后攻击者有很长时间可以使用，安全风险高

Refresh Token 机制是解决这个矛盾的标准方案：

```
AccessToken：有效期短（60分钟），用于 API 请求认证
RefreshToken：有效期长（7天），只用于换取新的 AccessToken，存在 HttpOnly Cookie 里

正常流程：
  → AccessToken 过期 → 前端自动用 RefreshToken 换新 AccessToken
  → 用户无感知，继续操作

攻击者盗取 AccessToken：
  → 最多只有 60 分钟可用，之后失效

攻击者盗取 RefreshToken（比 AccessToken 更难，因为在 HttpOnly Cookie 里）：
  → Token 轮换：每次刷新后旧 Token 立即作废
  → 可以检测到 Token 被重复使用（安全告警）
```





### 理解 HttpOnly Cookie 的安全意义

在讲实现之前，先把一个关键的安全概念想清楚。

**为什么 AccessToken 放 Response Body，RefreshToken 放 HttpOnly Cookie？**

**AccessToken（放 Body/localStorage）：**

```
1. 服务器通过 Response Body 把 Token 传过来
   （前端怎么知道 Token 是什么？就是从 Body 里读的）

2. 前端 JS 读取 Body 里的 Token
   然后存到 localStorage

3. 之后每次请求从 localStorage 取出来
   放到 Authorization: Bearer xxx 头里
```

- 前端 JS 需要读取它，然后放在每个请求的 `Authorization: Bearer xxx` 头里
- 所以必须让 JS 能访问到
- 风险：如果网站有 XSS 漏洞，攻击者的 JS 能读取到 Token

**RefreshToken（放 HttpOnly Cookie）：**

```
Cookie 方式：
  服务器 → Set-Cookie Header 设置 → 浏览器自动存
  前端 JS 完全不参与，浏览器自己管
```

- `HttpOnly` 属性：浏览器不允许 JS 读取这个 Cookie
- 只有浏览器发请求时会自动带上，后端能读到，前端 JS 永远读不到
- 所以即使有 XSS 漏洞，攻击者的 JS 也无法读取 RefreshToken
- 这就是为什么 RefreshToken 比 AccessToken 更难被盗

```
攻击者的 JS 能做什么：
  ✅ 读 localStorage → 拿到 AccessToken（有效期 60 分钟）
  ❌ 读 HttpOnly Cookie → 拿不到 RefreshToken

这就是两者分开存储的安全价值。
```

**Cookie 的完整安全属性：**

```
Set-Cookie: refreshToken=xxx;
  HttpOnly;           ← JS 无法读取
  Secure;             ← 只通过 HTTPS 传输（生产环境必须）
  SameSite=Strict;    ← 只在同源请求里发送（防 CSRF）
  Path=/auth;         ← 只在 /auth 路径下发送（减少暴露范围）
  Max-Age=604800;     ← 7天有效期（秒）
```



### Token 轮换（Token Rotation）

Refresh Token 还有一个重要的安全机制：**每次使用后立即作废，换新的**。

```
用户持有 RefreshToken_A（有效）
  → 调 POST /auth/refresh
  → 服务端：
      1. 验证 RefreshToken_A 有效
      2. 生成新的 AccessToken
      3. 生成新的 RefreshToken_B
      4. 把 RefreshToken_A 标记为 IsRevoked = true
      5. 返回新 AccessToken + 设置 RefreshToken_B 到 Cookie
  → 用户现在持有 RefreshToken_B（有效），RefreshToken_A 已作废
```

**为什么这样更安全？**

如果攻击者在某个时间点盗取了 RefreshToken_A：

- 正常用户先用了 → RefreshToken_A 作废，换了 RefreshToken_B
- 攻击者后用 RefreshToken_A → 发现已作废 → **可以检测到 Token 被重复使用**
- 系统可以据此撤销所有相关 Token，强制用户重新登录

这叫 **Refresh Token Rotation**，是 OAuth 2.0 推荐的最佳实践。



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-refresh-token
git push -u origin feature/v3-refresh-token
```



### 2. 数据库：新建 RefreshTokens 表

RefreshToken要存储到数据库，这样服务端才有权限管理状态，因此我们需要新的一张数据库表

#### 2.1 新建实体类

新建 `UUcars.API/Entities/RefreshToken.cs`：

```csharp
namespace UUcars.API.Entities;

public class RefreshToken
{
    public int Id { get; set; }

    /// <summary>
    /// Token 本体：随机生成的不透明字符串（不是 JWT）
    /// 存数据库，每次使用后作废（Token 轮换）
    /// </summary>
    public string Token { get; set; } = string.Empty;

    /// <summary>
    /// 所属用户
    /// </summary>
    public int UserId { get; set; }
    public User User { get; set; } = null!;

    /// <summary>
    /// 过期时间：7天后
    /// </summary>
    public DateTime ExpiresAt { get; set; }

    /// <summary>
    /// 是否已被撤销
    /// true = 已使用过（Token 轮换）或用户主动登出
    /// </summary>
    public bool IsRevoked { get; set; } = false;

    public DateTime CreatedAt { get; set; }
}
```

#### 2.2 给 User 实体加导航属性

打开 `UUcars.API/Entities/User.cs`，加入导航属性：

```csharp
// 在现有导航属性的最后加入
public ICollection<RefreshToken> RefreshTokens { get; set; } = [];
```

#### 2.3 新建 EF Core 配置

新建 `UUcars.API/Data/Configurations/RefreshTokenConfiguration.cs`：

```csharp
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using UUcars.API.Entities;

namespace UUcars.API.Data.Configurations;

public class RefreshTokenConfiguration : IEntityTypeConfiguration<RefreshToken>
{
    public void Configure(EntityTypeBuilder<RefreshToken> builder)
    {
        builder.HasKey(rt => rt.Id);

        builder.Property(rt => rt.Token)
            .IsRequired()
            .HasMaxLength(256);

        // Token 必须唯一：防止碰撞，也方便快速查找
        builder.HasIndex(rt => rt.Token)
            .IsUnique();

        // 查询时常见的过滤条件：UserId + IsRevoked + ExpiresAt
        // 加复合索引加速验证查询
        builder.HasIndex(rt => new { rt.UserId, rt.IsRevoked, rt.ExpiresAt })
            .HasDatabaseName("IX_RefreshTokens_UserId_IsRevoked_ExpiresAt");

        builder.Property(rt => rt.ExpiresAt)
            .IsRequired();

        builder.Property(rt => rt.IsRevoked)
            .IsRequired()
            .HasDefaultValue(false);

        builder.Property(rt => rt.CreatedAt)
            .IsRequired();

        // 关联 User
        builder.HasOne(rt => rt.User)
            .WithMany(u => u.RefreshTokens)
            .HasForeignKey(rt => rt.UserId)
            .OnDelete(DeleteBehavior.Cascade); // 用户删除时，其所有 RefreshToken 跟着删
    }
}
```

#### 2.4 在 AppDbContext 里注册

打开 `UUcars.API/Data/AppDbContext.cs`，加入 DbSet：

```csharp
public DbSet<RefreshToken> RefreshTokens => Set<RefreshToken>();
```

`ApplyConfigurationsFromAssembly` 会自动扫描 `RefreshTokenConfiguration`，不需要手动注册。

#### 2.5 生成 Migration

```bash
cd UUcars.API
dotnet ef migrations add AddRefreshTokensTable
```

检查生成的 Migration 文件，确认：

- 创建了 `RefreshTokens` 表（Id、Token、UserId、ExpiresAt、IsRevoked、CreatedAt）
- 创建了 `IX_RefreshTokens_Token`（唯一索引）
- 创建了 `IX_RefreshTokens_UserId_IsRevoked_ExpiresAt`（复合索引）
- 添加了 `Users` 表到 `RefreshTokens` 的外键约束

```bash
dotnet ef database update
```

预期输出：

```
Applying migration '20240xxx_AddRefreshTokensTable'.
Done.
```



### 3. Repository 层

#### 3.1 新建接口

新建 `UUcars.API/Repositories/IRefreshTokenRepository.cs`：

```csharp
using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public interface IRefreshTokenRepository
{
    /// <summary>
    /// 根据 Token 字符串查找（验证时使用）
    /// </summary>
    Task<RefreshToken?> GetByTokenAsync(
        string token,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 保存新的 RefreshToken
    /// </summary>
    Task AddAsync(
        RefreshToken refreshToken,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 撤销单个 Token（登出 / Token 轮换时使用）
    /// </summary>
    Task RevokeAsync(
        RefreshToken refreshToken,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 撤销某个用户的所有 Token（强制全设备登出时使用）
    /// </summary>
    Task RevokeAllByUserIdAsync(
        int userId,
        CancellationToken cancellationToken = default);
}
```

#### 3.2 EF Core 实现

新建 `UUcars.API/Repositories/EfRefreshTokenRepository.cs`：

```csharp
using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public class EfRefreshTokenRepository : IRefreshTokenRepository
{
    private readonly AppDbContext _context;

    public EfRefreshTokenRepository(AppDbContext context)
    {
        _context = context;
    }

    public async Task<RefreshToken?> GetByTokenAsync(
        string token,
        CancellationToken cancellationToken = default)
    {
        return await _context.RefreshTokens
            // Include User 是因为后续需要用 user.Id 签发新的 AccessToken
            .Include(rt => rt.User)
            .FirstOrDefaultAsync(rt => rt.Token == token, cancellationToken);
    }

    public async Task AddAsync(
        RefreshToken refreshToken,
        CancellationToken cancellationToken = default)
    {
        _context.RefreshTokens.Add(refreshToken);
        await _context.SaveChangesAsync(cancellationToken);
    }

    public async Task RevokeAsync(
        RefreshToken refreshToken,
        CancellationToken cancellationToken = default)
    {
        refreshToken.IsRevoked = true;
        await _context.SaveChangesAsync(cancellationToken);
    }

    public async Task RevokeAllByUserIdAsync(
        int userId,
        CancellationToken cancellationToken = default)
    {
        // EF Core 7+ 批量更新，不需要先 Select 再逐条修改
        await _context.RefreshTokens
            .Where(rt => rt.UserId == userId && !rt.IsRevoked)
            .ExecuteUpdateAsync(
                setters => setters.SetProperty(rt => rt.IsRevoked, true),
                cancellationToken);
    }
}
```



### 4. DTOs

#### 4.1 新增 RefreshTokenResponse

新建 `UUcars.API/DTOs/RefreshTokenResponse.cs`：

```csharp
namespace UUcars.API.DTOs.Auth;

public class RefreshTokenResponse
{
    /// <summary>
    /// 新签发的 AccessToken
    /// 前端收到后更新 authStore，替换旧的 Token
    /// </summary>
    public string AccessToken { get; set; } = string.Empty;
}
```

> **为什么 Response 里只有 AccessToken，没有 RefreshToken？**
>
> 新的 RefreshToken 通过 `Set-Cookie` 响应头写入 HttpOnly Cookie， 不出现在 Response Body 里。 这样前端 JS 永远无法读到 RefreshToken，只能依赖浏览器自动管理 Cookie。

#### 4.2 新增 LogoutRequest（可选）

`POST /auth/logout` 不需要 Request Body——RefreshToken 从 Cookie 里读， UserId 从 JWT Claims 里读。不需要额外的 DTO。



### 5. Service 层

#### 5.1 新建 RefreshTokenService

新建 `UUcars.API/Services/RefreshTokenService.cs`：

```csharp
using UUcars.API.Auth;
using UUcars.API.Data;
using UUcars.API.Entities;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;

namespace UUcars.API.Services;

public class RefreshTokenService
{
    private readonly IRefreshTokenRepository _refreshTokenRepository;
    private readonly JwtTokenGenerator _jwtTokenGenerator;
    private readonly AppDbContext _context;
    private readonly ILogger<RefreshTokenService> _logger;

    // RefreshToken 有效期：7天
    private const int RefreshTokenExpiryDays = 7;

    public RefreshTokenService(
        IRefreshTokenRepository refreshTokenRepository,
        JwtTokenGenerator jwtTokenGenerator,
        AppDbContext context,
        ILogger<RefreshTokenService> logger)
    {
        _refreshTokenRepository = refreshTokenRepository;
        _jwtTokenGenerator = jwtTokenGenerator;
        _context = context;
        _logger = logger;
    }

    /// <summary>
    /// 生成新的 RefreshToken 并存入数据库
    /// 在登录成功后调用
    /// </summary>
    public async Task<RefreshToken> CreateRefreshTokenAsync(
        int userId,
        CancellationToken cancellationToken = default)
    {
        var refreshToken = new RefreshToken
        {
            Token = TokenGenerator.Generate(),
            UserId = userId,
            ExpiresAt = DateTime.UtcNow.AddDays(RefreshTokenExpiryDays),
            IsRevoked = false,
            CreatedAt = DateTime.UtcNow
        };

        await _refreshTokenRepository.AddAsync(refreshToken, cancellationToken);
        return refreshToken;
    }

    /// <summary>
    /// 验证 RefreshToken，签发新的 AccessToken + RefreshToken（Token 轮换）
    /// </summary>
    public async Task<(string NewAccessToken, RefreshToken NewRefreshToken)> RefreshAsync(
        string token,
        CancellationToken cancellationToken = default)
    {
        // 1. 根据 Token 字符串查找记录
        var existingToken = await _refreshTokenRepository
            .GetByTokenAsync(token, cancellationToken);

        // 2. Token 不存在
        if (existingToken == null)
        {
            _logger.LogWarning("Refresh attempt with unknown token");
            throw new InvalidTokenException();
        }

        // 3. Token 已被撤销
        // ⚠️ 重要安全检查：如果已撤销的 Token 被使用，说明可能发生了 Token 盗用
        if (existingToken.IsRevoked)
        {
            _logger.LogWarning(
                "Revoked refresh token used for user {UserId}. Possible token theft detected.",
                existingToken.UserId);

            // 安全措施：撤销该用户的所有 Token，强制重新登录
            // 这是防止 Token 盗用的关键步骤
            await _refreshTokenRepository.RevokeAllByUserIdAsync(
                existingToken.UserId, cancellationToken);

            throw new InvalidTokenException();
        }

        // 4. Token 已过期
        if (existingToken.ExpiresAt < DateTime.UtcNow)
        {
            _logger.LogInformation(
                "Expired refresh token used for user {UserId}",
                existingToken.UserId);
            throw new InvalidTokenException();
        }

        var user = existingToken.User;

        // 5. Token 轮换：撤销旧 Token
        await _refreshTokenRepository.RevokeAsync(existingToken, cancellationToken);

        // 6. 签发新 AccessToken
        var newAccessToken = _jwtTokenGenerator.GenerateToken(user);

        // 7. 生成新 RefreshToken
        var newRefreshToken = new RefreshToken
        {
            Token = TokenGenerator.Generate(),
            UserId = user.Id,
            ExpiresAt = DateTime.UtcNow.AddDays(RefreshTokenExpiryDays),
            IsRevoked = false,
            CreatedAt = DateTime.UtcNow
        };

        await _refreshTokenRepository.AddAsync(newRefreshToken, cancellationToken);

        // 8. 一次性保存（旧 Token 撤销 + 新 Token 创建，保证原子性）
        await _context.SaveChangesAsync(cancellationToken);

        _logger.LogInformation(
            "Refresh token rotated for user {UserId}", user.Id);

        return (newAccessToken, newRefreshToken);
    }

    /// <summary>
    /// 撤销当前用户的 RefreshToken（登出）
    /// </summary>
    public async Task RevokeAsync(
        string token,
        CancellationToken cancellationToken = default)
    {
        var existingToken = await _refreshTokenRepository
            .GetByTokenAsync(token, cancellationToken);

        // Token 不存在或已撤销：静默处理，不报错
        // 原因：前端可能重复调登出接口，或 Token 已过期被清理，都应该返回成功
        if (existingToken == null || existingToken.IsRevoked)
        {
            _logger.LogInformation("Logout: token not found or already revoked");
            return;
        }

        await _refreshTokenRepository.RevokeAsync(existingToken, cancellationToken);

        _logger.LogInformation(
            "Refresh token revoked for user {UserId}", existingToken.UserId);
    }
}
```



### 6. 更新 AuthController

我们现在需要把 RefreshToken 写入 Cookie，而 Cookie 是 HTTP 协议层的概念，属于 Controller 的职责。因此，我们需要在 Controller 层处理：

```
Controller 层：处理 HTTP 请求和响应（Headers、Cookies、状态码）
Service 层：处理业务逻辑（Token生成、验证、轮换、存储）
```

完整的controller操作如下：

```
AuthController.Login()
  → 调用 UserService.LoginAsync()        ← 验证用户名密码（Service）
  → 调用 RefreshTokenService.CreateAsync() ← 生成并存储RefreshToken（Service）
  → SetRefreshTokenCookie(token, expiry)  ← 写Cookie（Controller私有方法）
  → 返回 AccessToken 在 Response Body

AuthController.Refresh()
  → 从 Request.Cookies 读 RefreshToken   ← 读Cookie（Controller）
  → 调用 RefreshTokenService.RefreshAsync() ← 验证+轮换（Service）
  → SetRefreshTokenCookie(newToken, expiry) ← 写新Cookie（Controller）
  → 返回新 AccessToken 在 Response Body

AuthController.Logout()
  → 从 Request.Cookies 读 RefreshToken   ← 读Cookie（Controller）
  → 调用 RefreshTokenService.RevokeAsync() ← 撤销（Service）
  → Response.Cookies.Delete("refreshToken") ← 删Cookie（Controller）
  → 返回 200
```

#### 6.1 新建 SetRefreshTokenCookie 私有方法：

对于access token, 我们直接写入Response Body的

```c#
return new LoginResponse
{
    Token = token,
    ExpiresAt = DateTime.UtcNow.AddMinutes(60),
    User = MapToResponse(user)
};
```

```c#
return Ok(ApiResponse<LoginResponse>.SuccessResult(result));
```

但是，对于refresh token, 我们需要写入 `Set-Cookie` 响应头，不出现在 Body 里。 因此封装如下私有方法

```csharp
[ApiController]
[Route("auth")]
public class AuthController : ControllerBase
{
	...
    /// 其他公开接口不变

    /// <summary>
    /// 把 RefreshToken 写入 HttpOnly Cookie
    /// 提取为私有方法：Login 和 Refresh 都需要调用
    /// </summary>
    private void SetRefreshTokenCookie(string token, DateTime expiresAt)
    {
        var cookieOptions = new CookieOptions
        {
            HttpOnly = true,     // JS 无法读取
            Secure = true,       // 只通过 HTTPS 传输
            SameSite = SameSiteMode.Strict, // 防 CSRF
            Expires = expiresAt, // 和 RefreshToken 过期时间一致
            Path = "/"           // 全站发送，避免非/auth路径下无法携带Cookie
        };

        // 开发环境：Secure=false（本地没有 HTTPS）
        // 通过环境变量判断，避免本地开发时 Cookie 无法设置
        if (HttpContext.RequestServices
            .GetRequiredService<IWebHostEnvironment>()
            .IsDevelopment())
        {
            cookieOptions.Secure = false;
        }

        Response.Cookies.Append("refreshToken", token, cookieOptions);
    }
}
```

从而实现 Access Token 和 Refresh Token 分别传递的形式：

```
Response Body（Json）  ← Ok(ApiResponse<LoginResponse>) 这一行
  └── data.token = AccessToken（前端JS能读到，存authStore）

Response Header（Set-Cookie）  ← SetRefreshTokenCookie() 这一行
  └── refreshToken = RefreshToken（HttpOnly，前端JS读不到）
```



#### 6.2 更新登录接口：响应里加 RefreshToken Cookie

打开 `UUcars.API/Controllers/AuthController.cs`。

**注入 RefreshTokenService：**

```csharp
private readonly UserService _userService;
private readonly RefreshTokenService _refreshTokenService; // ✅ 新增
private readonly ILogger<AuthController> _logger;

public AuthController(
    UserService userService,
    RefreshTokenService refreshTokenService, // ✅ 新增
    ILogger<AuthController> logger)
{
    _userService = userService;
    _refreshTokenService = refreshTokenService;
    _logger = logger;
}
```

**更新 Login 方法：**

找到现有的 `Login` 方法，在返回 AccessToken 的同时，把 RefreshToken 写入 Cookie：

```csharp
[HttpPost("login")]
// 使用限流
// ✅ 登录：每IP每分钟10次
[EnableRateLimiting(RateLimitPolicies.Login)]
public async Task<IActionResult> Login(
    [FromBody] LoginRequest request,
    CancellationToken cancellationToken)
{
    var result = await _userService.LoginAsync(request.Email, request.Password, cancellationToken);

    // ✅ 新增：生成 RefreshToken 并写入 HttpOnly Cookie

    var refreshToken=await _refreshTokenService.CreateRefreshTokenAsync(result.User.Id, cancellationToken);
    SetRefreshTokenCookie(refreshToken.Token, refreshToken.ExpiresAt);

    // 登录成功返回 200 OK（不是 201，登录不是"创建资源"）
    return Ok(ApiResponse<LoginResponse>.Ok(result, "Login successful."));
}
```

#### 6.3 新增 Refresh 接口

在 `AuthController` 里加入：

```csharp
/// <summary>
/// 用 RefreshToken 换取新的 AccessToken
/// RefreshToken 从 HttpOnly Cookie 里自动读取，不需要前端手动传
/// </summary>
[HttpPost("refresh")]
[EnableRateLimiting(RateLimitPolicies.Write)]
public async Task<IActionResult> Refresh(CancellationToken cancellationToken)
{
    // 从 Cookie 里读取 RefreshToken
    // 前端不需要传任何 Body，浏览器自动携带 Cookie
    if (!Request.Cookies.TryGetValue("refreshToken", out var token)
        || string.IsNullOrEmpty(token))
        return Unauthorized(ApiResponse<object>.Fail("Refresh token not found"));

    var (newAccessToken, newRefreshToken) = await _refreshTokenService
        .RefreshAsync(token, cancellationToken);

    // 更新 Cookie（新的 RefreshToken 覆盖旧的）
    SetRefreshTokenCookie(newRefreshToken.Token, newRefreshToken.ExpiresAt);

    var response = new RefreshTokenResponse
    {
        AccessToken = newAccessToken
    };

    return Ok(ApiResponse<RefreshTokenResponse>.Ok(response, "token refreshed"));
}
```

#### 6.4 新增 Logout 接口

```csharp
/// <summary>
/// 登出：撤销当前设备的 RefreshToken，清除 Cookie
/// </summary>
[HttpPost("logout")]
[EnableRateLimiting(RateLimitPolicies.Write)]
public async Task<IActionResult> Logout(CancellationToken cancellationToken)
{
    // 从 Cookie 里读取 RefreshToken
    Request.Cookies.TryGetValue("refreshToken", out var token);

    // 撤销 Token（即使 Token 不存在也静默处理）
    if (!string.IsNullOrEmpty(token)) await _refreshTokenService.RevokeAsync(token, cancellationToken);

    // 清除 Cookie
    Response.Cookies.Delete("refreshToken", new CookieOptions
    {
        Path = "/" // 和 SetRefreshTokenCookie 里的 Path 保持一致，否则删不掉
    });

    return Ok(ApiResponse<object>.Ok("Logged out successfully"));
}
```



### 7. 更新 RateLimitPolicies 常量

打开 `UUcars.API/Configurations/RateLimitPolicies.cs`（或你存放常量的位置）， 确认有以下条目（Step 59 应已有，确认一下）：

```csharp
public static class RateLimitPolicies
{
    public const string Register = "register";
    public const string Login = "login";
    public const string ForgotPassword = "forgot-password";
    public const string ResendVerification = "resend-verification";
    public const string Browse = "browse";
    public const string Write = "write";
}
```

`/auth/refresh` 和 `/auth/logout` 用 `Write` 策略，无需新增。



### 8. 注册依赖

打开 `UUcars.API/Program.cs`，在服务注册区域加入：

```csharp
// ── Refresh Token ──────────────────────────────────
builder.Services.AddScoped<IRefreshTokenRepository, EfRefreshTokenRepository>();
builder.Services.AddScoped<RefreshTokenService>();
```



### 9. 更新 TokenCleanupService（复用 Hangfire）

Step 60 里已经创建了 `TokenCleanupService`，现在把 RefreshToken 的清理逻辑也加进去：

打开 `UUcars.API/Services/TokenCleanupService.cs`，更新 `CleanExpiredTokensAsync`：

```csharp
namespace UUcars.API.Services.Hangfire;

using Microsoft.EntityFrameworkCore;
using Data;

/// <summary>
///     负责清理数据库里的过期 Token
///     由 Hangfire 每天凌晨定时调用
/// </summary>
public class TokenCleanupService
{
    private readonly AppDbContext _context;
    private readonly ILogger<TokenCleanupService> _logger;

    public TokenCleanupService(AppDbContext context, ILogger<TokenCleanupService> logger)
    {
        _context = context;
        _logger = logger;
    }

    public async Task CleanExpiredTokensAsync()
    {
        var now = DateTime.UtcNow;

        // 清理过期的密码重置 Token
        // 找出所有 ResetPasswordTokenExpiry 已过期的用户，清空他们的 Token 字段
        var expiredPasswordResets = await _context.Users
            .Where(u => u.ResetPasswordTokenExpiry != null
                        && u.ResetPasswordTokenExpiry < now)
            .ToListAsync();

        if (expiredPasswordResets.Count > 0)
        {
            foreach (var user in expiredPasswordResets)
            {
                user.ResetPasswordToken = null;
                user.ResetPasswordTokenExpiry = null;
                user.UpdatedAt = now;
            }

            await _context.SaveChangesAsync();

            _logger.LogInformation(
                "Cleaned {Count} expired password reset tokens",
                expiredPasswordResets.Count);
        }

        else
        {
            _logger.LogInformation("No expired password reset tokens found");
        }

        // ── 清理过期或已撤销的 RefreshToken ──────────────
        // 使用 EF Core 批量删除（ExecuteDeleteAsync），性能更好
        // 这里是真正的删除行，而不是清空字段，所以用 Delete
        var deletedCount = await _context.RefreshTokens
            .Where(rt => rt.IsRevoked || rt.ExpiresAt < now)
            .ExecuteDeleteAsync();

        if (deletedCount > 0)
            _logger.LogInformation(
                "Cleaned {Count} expired or revoked refresh tokens", deletedCount);
        else
            _logger.LogInformation("No expired refresh tokens found");
    }
}
```



### 10. 前端：Axios 拦截器自动刷新

这是前端这一步的核心工作：实现**无感知的 Token 自动刷新**。

#### 10.1 理解当前前端的认证流程

V2 的 Axios 实例（`src/api/client.ts` ）请求拦截器：

```typescript
// =============================================
// 请求拦截器：自动附加 JWT Token
// =============================================
// 每次请求发出前，从 localStorage 取出 Token 附加到请求头
// 这样所有需要认证的接口不需要手动传 Token
apiClient.interceptors.request.use((config) => {
  const token = localStorage.getItem("accessToken");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

```

和响应拦截器：

```typescript
// 现有代码（处理 401 / 429 等）
// =============================================
// 响应拦截器：统一处理响应和错误
// =============================================
apiClient.interceptors.response.use(
  (response) => {
    ...
    }

    return response;
  },
  (error: AxiosError) => {
    // ✅ 处理 429 Too Many Requests
    ...

    // 处理用户 Token 过期时
    if (error.response?.status === 401) {
      localStorage.removeItem("accessToken");
      // 跳转登录页，带上当前路径方便登录后回跳
      window.location.href = `/login?redirect=${encodeURIComponent(window.location.pathname)}`;
      return Promise.reject(new Error("Session expired, please login again"));
    }

    // 请求失败（HTTP 4xx / 5xx / 网络错误）
   ...
  },
);
```

问题：

- 每次请求都从 localStorage 直接读取 Token。Access Token 短期有效（60 分钟），持久化意义不大，且存在 localStorage 中有 XSS 风险（JavaScript 可以读取）。
- 响应拦截器里，收到 401 就立即跳登录页，没有尝试用 RefreshToken 刷新。

更新思路：

- Access Token 不再持久化到 localStorage，而是每次请求时直接从 authStore 读取（authStore 是唯一数据源，拦截器刷新后也会更新 authStore）。
- 响应拦截器里，对401的响应进行refresh token的处理，换取新的access token

#### 10.2 更新 authStore

打开 `src/store/authStore.ts`，需要加入 `setAccessToken` 方法（供拦截器更新 Token 用）：

```typescript
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { User } from "@/types";

interface AuthState {
  user: User | null;
  accessToken: string | null;

  // 登录成功后调用：保存用户信息和 Token
  setAuth: (user: User, token: string) => void;

  // ✅ 新增：只更新 AccessToken（拦截器刷新后调用）
  // 不影响 user 信息，只替换 Token
  setAccessToken: (token: string) => void;

  // 退出登录：清除所有状态
  logout: () => void;

  // 判断当前是否已登录
  isAuthenticated: () => boolean;
}

export const useAuthStore = create<AuthState>()(
  // persist 中间件：把 store 的状态同步到 localStorage
  // 页面刷新后状态不会丢失，用户不需要重新登录
  persist(
    (set, get) => ({
      user: null,
      accessToken: null,

      setAuth: (user, token) => {
        // ✅ 移除：不再把 accessToken 单独存 localStorage
        // 原因：accessToken 短期有效（60分钟），持久化意义不大
        // 且存在 localStorage 里有 XSS 风险（JS 可以读取）
        // 刷新页面后通过 /auth/refresh 重新获取，RefreshToken 在 HttpOnly Cookie 里
        set({ user, accessToken: token });
      },

      // ✅ 新增：拦截器刷新成功后调用，只更新 Token
      setAccessToken: (token) => {
        set({ accessToken: token });
      },

      clearAuth: () => {
        // ✅ 移除：不再需要单独清 localStorage 的 accessToken
        // persist 中间件会自动把 null 同步到 localStorage
        set({ user: null, accessToken: null });
      },

      isAuthenticated: () => {
        return get().accessToken !== null && get().user !== null;
      },
    }),
    {
      name: "auth-storage", // localStorage 里的 key 名称
      // ✅ 更新：只持久化 user，不持久化 accessToken
      // 原因：
      // 1. accessToken 60分钟过期，持久化后刷新页面拿到的可能是过期 Token
      // 2. 存 localStorage 有 XSS 风险
      // 3. 刷新页面时拦截器会自动用 RefreshToken（HttpOnly Cookie）换新 AccessToken
      //    用户无感知，不需要持久化 accessToken
      partialize: (state) => ({
        user: state.user,
      }),
    },
  ),
);

```

##### Access Token 的存储方式

`partialize` 会把 Access Token 排除在 localStorage 之外。这项选择的权衡如下：

- 如果把 Access Token 存入 localStorage，刷新页面后可以立即使用，但存在 XSS 风险。
- 如果不存入，刷新页面后 Access Token 为 `null`，需要先调用 `/auth/refresh` 重新获取。

当用户刷新页面时：

1. authStore 中的 Access Token 为 `null`，因为它没有存入 localStorage。
2. 第一个 API 请求发出后收到 401。
3. 拦截器调用 `/auth/refresh`，浏览器会携带 Cookie 中的 Refresh Token。
4. 刷新成功后取得新的 Access Token，并重试原请求。
5. 用户无需重新登录。

这个流程会产生一次额外的刷新请求，但避免了将 Access Token 持久化到 localStorage。

#### 10.3 更新 Axios 拦截器

打开 `src/api/client.ts`，**完整替换**响应拦截器：

```typescript
// src/api/client.ts
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import type { ApiResponse } from "@/types";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/authStore";

// 创建 Axios 实例
// 所有请求都基于这个实例，统一配置 baseURL 和超时
const apiClient = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL,
  timeout: 10000, // 10秒超时
  headers: {
    "Content-Type": "application/json",
  },
  // ✅ 新增：允许跨域请求携带 Cookie
  // 原因：RefreshToken 存在 HttpOnly Cookie 里
  // withCredentials=true 告诉浏览器在跨域请求时携带 Cookie
  // 需要后端 CORS 同步配置 AllowCredentials()
  withCredentials: true,
});

// =============================================
// 请求拦截器：自动附加 JWT Token
// =============================================
// 每次请求发出前，从 localStorage 取出 Token 附加到请求头
// 这样所有需要认证的接口不需要手动传 Token
apiClient.interceptors.request.use((config) => {
  // ✅ 从 authStore 读取 accessToken
  // 不再从 localStorage 直接读
  // 原因：accessToken 不再持久化到 localStorage
  // authStore 是唯一数据源，拦截器刷新后也会更新 authStore
  const token = useAuthStore.getState().accessToken;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// =============================================
// 响应拦截器：统一处理响应和错误
// =============================================
apiClient.interceptors.response.use(
  (response) => {
    // 204 No Content：没有响应体（DELETE 接口），直接放行
    if (response.status === 204) {
      return response;
    }

    // 请求成功（HTTP 2xx）
    // 后端所有接口都用 ApiResponse<T> 包装
    // 直接解包返回 data 字段，调用方不需要每次都写 response.data.data
    const apiResponse = response.data as ApiResponse<unknown>;

    if (!apiResponse.success) {
      // HTTP 状态码是 2xx，但业务逻辑失败（success: false）
      // 把业务错误信息包装成 Error 抛出，调用方统一用 catch 处理
      return Promise.reject(new Error(apiResponse.message ?? "Request failed"));
    }

    return response;
  },

  async (error: AxiosError) => {
    // error.config 包含了失败请求的完整配置（url、method、headers等）
    // 用 as 做类型断言，告诉 TypeScript 这个对象的类型
    // & { _retry?: boolean } 是交叉类型：在 Axios 原有类型基础上，
    // 扩展一个我们自己加的 _retry 字段
    // 原因：InternalAxiosRequestConfig 里没有 _retry，
    // 不声明的话 TypeScript 会报错"该属性不存在"
    const originalRequest = error.config as InternalAxiosRequestConfig & {
      // _retry 标志：防止无限重试
      // 第一次 401 → _retry 为 undefined（falsy）→ 进入刷新逻辑 → 设为 true
      // 刷新后重试原请求 → 如果还是 401 → _retry 为 true → 跳过刷新 → 走普通错误处理
      _retry?: boolean;
    };

    // =============================================
    // 处理 401 Token 过期：自动刷新后重试
    // =============================================
    if (error.response?.status === 401 && !originalRequest._retry) {
      // 标记这个请求已经尝试过刷新
      // 防止刷新后重试的请求再次触发刷新（死循环）
      originalRequest._retry = true;

      try {
        // 调用刷新接口
        // 用原生 axios 而不是 apiClient 的原因：
        // 避免触发 apiClient 自己的拦截器（否则刷新失败又触发401，又来刷新，死循环）
        // withCredentials：携带 HttpOnly Cookie 里的 RefreshToken
        // RefreshToken 由浏览器自动附加，前端 JS 不需要（也无法）手动读取
        const response = await axios.post(
          `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
          null,
          { withCredentials: true },
        );

        // 从响应里取出新的 AccessToken
        // 后端返回格式：{ success: true, data: { accessToken: "..." } }
        const newAccessToken = response.data.data.accessToken;

        // 把新 Token 存入 authStore（内存），供后续请求使用
        // 不存 localStorage 的原因：AccessToken 短期有效，持久化意义不大
        // 且 localStorage 可被 JS 读取，有 XSS 风险
        useAuthStore.getState().setAccessToken(newAccessToken);

        // 用新 Token 更新原请求的 Authorization 头，然后重新发送
        // 对调用方完全透明：await apiClient.get("/cars") 最终正常返回数据
        // 用户不知道中间发生了一次 Token 刷新
        originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;
        return apiClient(originalRequest);
      } catch {
        // 刷新失败：说明 RefreshToken 也过期了或被撤销（比如已在其他设备登出）
        // 无法继续保持登录状态，必须让用户重新登录

        // 清除前端的用户状态（authStore + localStorage 里的 user）
        useAuthStore.getState().clearAuth();

        // 跳转登录页
        // 带上当前路径（redirect 参数），登录成功后可以回到原来的页面
        window.location.href = `/login?redirect=${encodeURIComponent(window.location.pathname)}`;

        return Promise.reject(new Error("Session expired, please login again"));
      }
    }

    // =============================================
    // 处理 429 Too Many Requests（原有逻辑不变）
    // =============================================
    if (error.response?.status === 429) {
      // 读取 Retry-After 响应头（后端返回的秒数）
      const retryAfterHeader = error.response.headers["retry-after"];
      const seconds = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 60; // 没有 Retry-After 头就默认提示60秒

      // 用 sonner toast 给用户友好提示
      toast.error(
        `Too many requests. Please wait ${seconds} seconds before trying again.`,
        { duration: 5000 },
      );

      // 返回一个标准格式的错误，让调用方知道是限流问题
      return Promise.reject(
        new Error(`Rate limited. Retry after ${seconds}s.`),
      );
    }

    // =============================================
    // 处理其他错误（原有逻辑不变）
    // =============================================
    if (error.response) {
      // 请求失败（HTTP 4xx / 5xx / 网络错误）
      // 服务端返回了错误响应
      const apiResponse = error.response.data as ApiResponse<unknown>;
      const message = apiResponse?.message ?? "An error occurred";
      return Promise.reject(new Error(message));
    }

    if (error.code === "ECONNABORTED") {
      return Promise.reject(new Error("Request timeout, please try again"));
    }

    // 网络错误（断网等）
    return Promise.reject(
      new Error("Network error, please check your connection"),
    );
  },
);

export default apiClient;

```

#### 10.4 更新登录逻辑

登录成功后，后端会在 Set-Cookie 里设置 RefreshToken。 前端只需要存 AccessToken 和用户信息，不需要处理 Cookie。

打开登录逻辑（ `LoginPage.tsx`  Hook 里）：

登录逻辑不变

```typescript
const onSubmit = async (data: LoginForm) => {
    // 清除上次的服务端错误
    setServerError(null);

    try {
      // 调用登录 API
      const result = await authApi.login(data);

      // 登录成功：把用户信息和 Token 存入 Zustand
      // setAuth 内部只会把写入 result.user 到 localStorage
      setAuth(result.user, result.token);

      // 跳转
      // 有来源页就跳回去，没有的话 Admin 跳管理页、普通用户跳首页
      ...
    } catch (error) {
      ...
    }
  };
```

#### 10.5 更新登出逻辑

登出时需要调后端 `/auth/logout` 接口，让服务端撤销 RefreshToken：

路由表中添加logout路由

```ts
// src/api/auth.ts
import apiClient from "./client";
import type {
  LoginRequest,
  LoginResponse,
  RegisterRequest,
  User,
  ApiResponse,
} from "@/types";

export const authApi = {

  ...

  // 新增logout接口
  logout: async (): Promise<void> => {
    await apiClient.post<ApiResponse<void>>("/auth/logout");
  },

  ...
};

```

更新logout逻辑

调用后端接口， 清除后端token

```typescript
// src/components/Layout.ts

const handleLogout = async () => {
    try {
      // 通知后端撤销 RefreshToken
      // 后端会把数据库里的 IsRevoked 设为 true，并清除 Cookie
      // 即使这个请求失败（网络问题），前端也要继续登出
      await authApi.logout();
    } catch {
      // 静默处理：不能因为后端失败导致用户无法登出
    } finally {
      // 清除前端状态（authStore + localStorage 里的 user）
      clearAuth();
      // 关闭移动端菜单
      setMobileOpen(false);
      // 跳转首页
      navigate("/");
    }
  };
```



### 11. 处理 CORS（允许 Cookie 跨域）

V2 的 CORS 配置需要更新，允许携带 Credentials（Cookie）。

打开 `UUcars.API/Extensions/CorsExtensions.cs`：

```csharp
namespace UUcars.API.Extensions;

public static class CorsExtensions
{
    // CORS 策略名称，在注册和使用时保持一致
    public const string PolicyName = "UUcarsCorsPolicy";

    public static IServiceCollection AddUUcarsCors(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        // 从配置文件读取允许的前端地址列表
        var allowedOrigins = configuration
            .GetSection("Cors:AllowedOrigins")
            .Get<string[]>() ?? [];

        services.AddCors(options =>
        {
            options.AddPolicy(PolicyName, policy =>
            {
                policy
                    // 只允许配置里指定的域名，不用 AllowAnyOrigin
                    // 原因：AllowAnyOrigin 表示任何网站都可以调用你的 API，
                    // 配合 AllowCredentials（允许携带 Cookie）时甚至会报错——
                    // 浏览器要求：如果允许携带凭证，Origin 不能是通配符
                    .WithOrigins(allowedOrigins)

                    // 允许所有 HTTP 方法（GET、POST、PUT、DELETE 等）
                    .AllowAnyMethod()

                    // 允许所有请求头（Content-Type、Authorization 等）
                    .AllowAnyHeader()

                    // 允许携带凭证（Cookie）
                    // V3 的 Refresh Token 存在 HttpOnly Cookie 里，需要这个
                    .AllowCredentials();
            });
        });

        return services;
    }
}
```

> **为什么必须加 `AllowCredentials()`？**
>
> 浏览器的 CORS 机制：当请求配置了 `withCredentials: true`， 服务端必须在响应头里返回 `Access-Control-Allow-Credentials: true`， 浏览器才会把 Cookie 发出去。
>
> `AllowCredentials()` 就是让 ASP.NET Core 自动加这个响应头。 如果不加，Cookie 永远不会被发送，RefreshToken 机制完全失效。

### 12. 应用初始化时静默刷新（auth state rehydration）

#### 12.1 有什么问题?

当前的方案中， accessToken只存内存（zustand - authStore，不persist），refreshToken存httpOnly cookie，localStorage只persist user信息。

刷新页面后会发生：

- zustand内存清空 → `accessToken = null`
- localStorage里的`user`还在（zustand persist恢复）
- refreshToken（cookie）还在

此时`isAuthenticated()`检查`accessToken !== null && user !== null`，因为`accessToken`是`null`，返回`false` → UI显示未登录。

#### 12.2 如何导致的？

理论上401拦截器可以兜底：发请求→401→自动refresh→重试成功。

但实际发现刷新后未登录，原因是：

1. 首页是公开路由（不经过`ProtectedRoute`），即使`isAuthenticated()`为`false`也不会跳转登录页，只是UI显示未登录样式
2. 首页本身可能不发任何需要鉴权的请求，所以401压根没机会触发
3. 没有任何代码在应用启动时主动调用`/auth/refresh`

也就是说：`accessToken`一旦变`null`，没有任何机制把它变回非null，除非用户偶然点击了一个需要鉴权的页面/操作，触发401→refresh的被动恢复链路。

#### 12.3 错误方案

通过把 `authStore` 里的 `isAuthenticated()`判断修改

```ts
isAuthenticated: () => {
        return get().user !== null;
      },
```

是否授权只依赖local storage里有没有user数据（登陆过），这样虽然可以解决登录后刷新页面是 渲染为已经登录的假象， 但和实际鉴权状态（accessToken是否有效）脱钩：

- `isAuthenticated()`语义从"现在能直接发请求"变成了"曾经登录过"
- 代价：刷新页面后，**第一个需要鉴权的请求必然先401再重试**，多了一次必然发生的失败往返，影响体验
- 隐患：未来任何依赖`isAuthenticated()===true`来判断"可以直接用accessToken"的代码都可能出错

#### 12.4 最终方案：应用启动时主动refresh

会话恢复（session restoration）或 **初始化时静默刷新（auth state rehydration）**。

核心思路：在`accessToken`被任何地方检查之前，先用refreshToken（cookie）主动换一次新的accessToken。

刷新页面后，先主动发送一次 Refresh Token 请求，再渲染页面。

##### 修改**`authStore.ts`**

- 新增`isInitializing`状态（初始为`true`）

    这个状态是必须的，否则 `ProtectedRoute` 在 初始化 完成之前就渲染了，会出现短暂的"未登录→已登录"闪烁。

- 新增 `initialize()`初始化方法：

    - 检查persist恢复的`user`是否存在
    - 存在 → 调用`/auth/refresh`（`withCredentials: true`带上cookie），成功则`setAccessToken`，失败则清空`user`
    - 不存在 → 直接结束
    - 最终都将`isInitializing`置为`false`

- `isAuthenticated()` 同时检查 `accessToken !== null && user !== null`（语义恢复正确）

```ts
interface AuthState {
  ...

  // 新增：是否在做启动时的token恢复
  isInitializing: boolean;

  ...

  // 新增：应用启动时调用，尝试用 refresh token 恢复登录态
  initialize: () => Promise<void>;
}

export const useAuthStore = create<AuthState>()(
  // persist 中间件：把 store 的状态同步到 localStorage
  // 页面刷新后状态不会丢失，用户不需要重新登录
  persist(
    (set, get) => ({
      user: null,
      accessToken: null,
      isInitializing: true, // 初始为true，应用启动时正在恢复

      ...

      initialize: async () => {
        const { user } = get();

        // localStorage里没有user信息 → 从未登录过，无需refresh
        if (!user) {
          set({ isInitializing: false });
          return;
        }

        // 有user信息 → 尝试用 refresh token (cookie) 换新的 access token
        try {
          const response = await axios.post(
            `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
            null,
            { withCredentials: true },
          );
          const newAccessToken = response.data.data.accessToken;
          set({ accessToken: newAccessToken, isInitializing: false });
        } catch {
          // refresh token也失效了 → 清除登录态
          set({ user: null, accessToken: null, isInitializing: false });
        }
      },
    }),
    {
      name: "auth-storage", // localStorage 里的 key 名称
      partialize: (state) => ({
        user: state.user,
      }),
    },
  ),
);

```

注意：调用接口时使用原生 `axios` 而不是 `apiClient`

```typescript
const response = await axios.post(
  `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
  null,
  { withCredentials: true }
);
```

`initialize()` 在 `apiClient` 拦截器之外运行，使用原生 `axios` 避免循环触发拦截器，并与拦截器中的刷新逻辑保持一致。

##### **新建`AuthInitializer`组件**

- `useEffect`中调用`initialize()`
- `isInitializing`为`true`时渲染loading占位
- 为`false`时渲染`children`（即整个路由树）

在 `RouterProvider` 渲染之前完成初始化，确保所有路由组件（包括 `ProtectedRoute`）看到的都是已经恢复好的认证状态。

```tsx
import { useEffect } from "react";
import { useAuthStore } from "@/stores/authStore";

export default function AuthInitializer({
  children,
}: {
  children: React.ReactNode;
}) {
  const initialize = useAuthStore((state) => state.initialize);
  const isInitializing = useAuthStore((state) => state.isInitializing);

  useEffect(() => {
    initialize();
  }, [initialize]);

  if (isInitializing) {
    return (
      <div
        className="flex h-screen w-full items-center justify-center"
        style={{ backgroundColor: "var(--color-bg)" }}
      >
        <div className="flex items-center gap-2">
          <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="var(--color-accent)"
              strokeWidth="4"
            />
            <path
              className="opacity-75"
              fill="var(--color-accent)"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
            />
          </svg>
          <span
            className="text-sm"
            style={{ color: "var(--color-text-muted)" }}
          >
            Loading...
          </span>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}


```



##### 修改**`main.tsx`**

- 用`AuthInitializer`包裹`RouterProvider`
- `App.tsx`是死代码（main.tsx直接渲染router，未引用App.tsx），可删除或忽略

```tsx
...

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>

      <AuthInitializer>
        <RouterProvider router={router} />
      </AuthInitializer>


      <Toaster position="bottom-right" />
    </QueryClientProvider>
  </StrictMode>,
);

```

为什么这样组织

- `AuthInitializer`在`RouterProvider`渲染**之前**先跑`initialize()`,确保`ProtectedRoute`等组件被渲染时,`accessToken`已经恢复完毕(或确认无法恢复)。
- `Toaster`放在`AuthInitializer`外面,这样初始化期间loading画面也能正常弹toast(虽然这个场景一般不会触发)。

**总结：**

```
持久化 accessToken（方案A）：
  优点：实现简单，不需要 AuthInitializer，不需要 Loading 状态
  缺点：accessToken 在 localStorage 里，有 XSS 风险（理论上）

不持久化 + 静默刷新（方案B，你现在的）：
  优点：accessToken 只在内存，安全性更高
  缺点：多了 AuthInitializer 组件，每次刷新页面多一次网络请求
        需要处理 Loading 状态
```



### 13. 本地验证

#### 13.1 启动服务

```bash
# 确保 SQL Server 运行
docker-compose up -d sqlserver

# 启动 API
cd UUcars.API
dotnet run

# 启动前端
cd uucars-web
npm run dev
```

#### 13.2 验证登录后 Cookie 被设置

1. 用浏览器前端登录

2. 打开 DevTools → Application → Cookies → `http://localhost:5173`

3. 应该看到

    ```
    refreshToken
    ```

     Cookie：

    - `HttpOnly`：✅（值显示为 `(HttpOnly)` 或不可读）
    - `Path`：`/auth`
    - 有过期时间（7天后）

#### 13.3 验证 Token 自动刷新

模拟 AccessToken 过期的方法：

**方法一（快速）：** 临时把 JWT 有效期改为 10 秒，等待过期后操作页面，观察拦截器是否自动刷新。

```csharp
// 临时修改 JwtOptions 或 JwtTokenGenerator，把 ExpiresAt 改为 10 秒
// 验证完成后改回 60 分钟
```

**方法二（精确）：** 在 DevTools Console 里手动清除 accessToken：

```javascript
// 注入一个过期的假 Token，触发 401
const store = JSON.parse(localStorage.getItem('auth-storage'))
// 直接修改内存里的 store（需要找到对应的 zustand store）
```

**方法三（最简单）：** 在 Network 面板里观察正常使用时的请求序列：

1. 登录
2. 浏览车辆列表（应该有 `GET /cars` 请求，正常 200）
3. 在 Hangfire Dashboard 里手动删除刚才创建的 RefreshToken（模拟 Token 作废）
4. 再次操作 → 观察是否出现 `/auth/refresh` 请求 → 最终失败跳转登录页

#### 13.4 验证 Token 轮换

1. 登录
2. 等 AccessToken 快过期（或临时设短有效期）
3. 操作页面触发自动刷新
4. 用 Scalar 或 SQL 客户端查询 `RefreshTokens` 表
5. 应该看到：旧 Token `IsRevoked = 1`，新 Token `IsRevoked = 0`

#### 13.5 验证登出

1. 点击登出按钮
2. 查看 DevTools Network：应该有 `POST /auth/logout` 请求
3. Cookie 被清除（DevTools → Application → Cookies → refreshToken 消失）
4. 再次用旧的 refreshToken 调 `/auth/refresh` → 应该收到 401



### 14. 编译和测试

```bash
dotnet build
dotnet test
```

如果有单元测试需要更新（`AuthController` 或 `UserService` 相关）， 检查测试里的依赖注入是否需要加入 `RefreshTokenService`。

集成测试（`Testcontainers`）通常不需要修改—— 登录接口的集成测试只验证 AccessToken 的返回， RefreshToken 的 Cookie 是额外的，不影响已有断言。



### 15. Git 提交

```bash
git add .
git commit -m "feat: Refresh Token mechanism with token rotation and HttpOnly Cookie"
git push origin feature/v3-refresh-token

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-refresh-token \
  -m "merge: feature/v3-refresh-token into develop"
git push origin develop

# 删除功能分支
git branch -d feature/v3-refresh-token
git push origin --delete feature/v3-refresh-token
```



### Step 61 完成状态

```
知识点：
✅ 理解 AccessToken 和 RefreshToken 各自的职责和存储位置
✅ 理解 HttpOnly Cookie 的安全意义（防 XSS 读取 RefreshToken）
✅ 理解 Cookie 的完整安全属性（HttpOnly/Secure/SameSite/Path）
✅ 理解 Token 轮换（Rotation）的安全价值
✅ 理解已撤销 Token 被重复使用时的安全响应（撤销所有 Token）
✅ 理解 Axios 请求队列处理（多并发 401 只触发一次刷新）
✅ 理解 withCredentials=true 和 AllowCredentials() 的关联
✅ 理解 partialize 把 accessToken 排除在 localStorage 之外的原因

实现：
✅ RefreshToken 实体 + EF Core 配置 + 复合索引
✅ Migration: AddRefreshTokensTable
✅ IRefreshTokenRepository + EfRefreshTokenRepository
✅ RefreshTokenService（创建/刷新/撤销，含 Token 轮换逻辑）
✅ GenerateSecureToken（RandomNumberGenerator，密码学安全）
✅ AuthController：Login 写 Cookie + Refresh 接口 + Logout 接口
✅ SetRefreshTokenCookie 私有方法（开发/生产环境 Secure 属性判断）
✅ TokenCleanupService 更新（加入 RefreshToken 清理）
✅ Axios 拦截器完整实现（isRefreshing 标志 + failedQueue 队列）
✅ authStore 更新（setAccessToken 方法 + partialize 排除 accessTtoken
✅ CORS 更新（AllowCredentials）
✅ 实现应用初始化时静默刷新（auth state rehydration）
✅ 本地验证：Cookie 设置、自动刷新、Token 轮换、登出撤销
✅ dotnet build + dotnet test 通过
✅ Git commit + 合并回 develop 完成
```



## Step 62 · 乐观锁与并发安全（RowVersion）

### 这一步做什么

Step 61 完善了认证体系。现在来解决一个数据层面的真实问题：**并发竞态条件（Race Condition）**。

考虑以下两个场景：

**场景一：两个 Admin 同时审核同一辆车**

```
T1: Admin A 读取车辆（Status = PendingReview）
T1: Admin B 读取车辆（Status = PendingReview）
T2: Admin A 审核通过 → Status = Published → SaveChanges ✅
T2: Admin B 审核通过 → Status = Published → SaveChanges ✅（重复操作，没报错）
```

更危险的情况：

```
T1: Admin A 读取车辆（Status = PendingReview）
T1: Admin B 读取车辆（Status = PendingReview）
T2: Admin A 审核通过 → Status = Published
T2: Admin B 审核拒绝 → Status = Draft（把刚通过的车又退回了！）
```

A 刚通过的车，被 B 的"拒绝"操作悄悄覆盖，数据不一致。

**场景二：两个买家同时下单同一辆车**

```
T1: 买家A 读取车辆（Status = Published）→ 验证通过
T1: 买家B 读取车辆（Status = Published）→ 验证通过
T2: 买家A 创建订单 → Status = Sold → SaveChanges ✅
T2: 买家B 创建订单 → Status = Sold → SaveChanges ✅（同一辆车被卖了两次！）
```

这是真实生产系统里的高危问题。



### 乐观锁 vs 悲观锁

解决并发冲突有两种思路：

**悲观锁（Pessimistic Locking）：**

```
假设冲突一定会发生 → 操作前先锁住资源 → 其他人等着
类比：厕所门锁，进去先锁门，别人只能等
-- SQL Server 悲观锁
SELECT * FROM Cars WITH (UPDLOCK) WHERE Id = @id
```

缺点：

- 持锁期间其他请求全部阻塞，性能差
- 容易死锁（A 等 B 的锁，B 等 A 的锁）
- 适合冲突极高频的场景（秒杀抢购）

**乐观锁（Optimistic Locking）：**

```
假设冲突很少发生 → 操作时不加锁 → 提交时检查有没有人动过
类比：Google Docs 协作编辑，保存时如果别人改过同一段，提示冲突
```

实现原理：给每行数据加一个版本号（`RowVersion`），每次更新时版本号自动递增。

```
读取时：car.RowVersion = [0x01, 0x02, ...]
更新时：WHERE Id = @id AND RowVersion = [0x01, 0x02, ...]
        如果行不存在（RowVersion 已经被别人改了）→ 0 rows affected → 抛并发异常
```

优点：

- 不阻塞其他请求，性能好
- 适合冲突低频的场景（Admin 审核车辆、普通用户下单）

**UUcars 的场景属于低频冲突，乐观锁是正确选择。**



### EF Core 的 `RowVersion` 机制

EF Core 内置对乐观锁的支持，通过 `[Timestamp]` 特性配置：

```csharp
// 实体上加 RowVersion 字段
[Timestamp]
public byte[] RowVersion { get; set; } = [];

// EF Core 自动：
// 1. 映射为 SQL Server 的 rowversion（timestamp）类型，每次行更新自动递增
// 2. 在 UPDATE 语句里自动加 WHERE RowVersion = @originalRowVersion 条件
// 3. 如果影响行数为 0（说明 RowVersion 已变），抛 DbUpdateConcurrencyException
```

只需要：

1. 实体里加 `RowVersion` 字段
2. 在 Service 层捕获 `DbUpdateConcurrencyException`
3. 转换成 `ConcurrencyException`（409）抛出
4. `GlobalExceptionMiddleware` 自动处理（无需修改）



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-optimistic-lock
git push -u origin feature/v3-optimistic-lock
```



### 2. 新建 ConcurrencyException

异常目录（`UUcars.API/Exceptions/`）里已有完整的异常体系，`AppException` 是基类。 现在新增 `ConcurrencyException`，返回 409 Conflict。

新建 `UUcars.API/Exceptions/ConcurrencyException.cs`：

```csharp
namespace UUcars.API.Exceptions;

/// <summary>
///     并发冲突异常
///     当两个操作同时修改同一条数据，EF Core 检测到 RowVersion 不匹配时抛出
///     对应 HTTP 409 Conflict
/// </summary>
public class ConcurrencyException : AppException
{
    public ConcurrencyException() : base(StatusCodes.Status409Conflict,
        "The resource was modified by another operation. Please refresh and try again.")
    {
    }
}
```

> **为什么返回 409 Conflict？**
>
> HTTP 语义：409 表示"请求与资源当前状态冲突"。 并发冲突的本质就是：你想做的操作和数据库当前状态产生了冲突（别人先你一步改了它）。 比 500 更准确，让前端能区分"服务器出错"和"并发冲突"这两种情况，给出不同的提示。

`ConcurrencyException` 继承自 `AppException`，现有的 `GlobalExceptionMiddleware` 会 自动捕获它并返回 409.



### 3. 更新 Car 实体

打开 `UUcars.API/Entities/Car.cs`，加入 `RowVersion` 字段, 用于存储版本号：

- 同时使用特征标注 `[Timestamp]` , 它会告诉 EF Core 这个字段是并发令牌，EF Core 会在生成的 `UPDATE` 语句的 `WHERE` 子句里自动带上它。

```csharp
using System.ComponentModel.DataAnnotations;
using UUcars.API.Entities.Enums;

namespace UUcars.API.Entities;

public class Car : BaseEntity
{
    public string Title { get; set; } = string.Empty;
    public string Brand { get; set; } = string.Empty;
    public string Model { get; set; } = string.Empty;
    public int Year { get; set; }
    public decimal Price { get; set; }
    public int Mileage { get; set; }
    public string? Description { get; set; }   // 允许为 null

    // 外键 + 导航属性
    public int SellerId { get; set; }
    public User Seller { get; set; } = null!;

    public CarStatus Status { get; set; } = CarStatus.Draft;

    // ✅ 新增：乐观锁并发令牌
    // SQL Server rowversion 类型：每次行更新自动递增，不需要手动维护
    // EF Core 用它在 UPDATE 时加 WHERE RowVersion = @original 条件
    // 如果影响行数为 0，说明有人先改了这行 → 抛 DbUpdateConcurrencyException
    [Timestamp]
    public byte[] RowVersion { get; set; } = [];

    // 导航属性
    public ICollection<CarImage> Images { get; set; } = [];
    public ICollection<Order> Orders { get; set; } = [];
    public ICollection<Favorite> Favorites { get; set; } = [];
}
```

> **为什么用 `[Timestamp]` 而不是 Fluent API？**
>
> 两种方式等价，但 `[Timestamp]` 直接写在实体上，看代码时一眼就能看到这个字段是并发令牌， 不需要去 Configuration 文件里找。项目里其他实体已经用 Data Annotation 风格，保持一致。
>
> **乐观锁并发令牌 `RowVersion` 实际上存的是什么？？**
>
> 不是时间值（timestamp标注后，表面上好像是时间戳）， SQL Server 里 `rowversion`（对应 `[Timestamp]`）存的是一个**数据库级别的全局递增计数器**，跟时间没有任何关系。
>
> ```
> 数据库启动后维护一个内部计数器：1, 2, 3, 4, 5 ...
>
> 任何表的任何行被 UPDATE → 计数器 +1 → 把新值写入该行的 rowversion 字段
> ```
>
> 所以它实际上是个**全局版本号**，只是用 8 字节二进制表示：
>
> ```
> 0x0000000000000001  ← 第1次写入
> 0x0000000000000002  ← 第2次写入（可能是另一张表的另一行）
> 0x0000000000000047  ← 第71次写入
> ```
>
> **为什么叫 Timestamp??**
>
> 这是 SQL Server 早期的历史遗留命名，微软自己后来也觉得这名字不好，在 SQL Server 2008 就把类型改名成了 `rowversion`，但 `timestamp` 作为别名还保留着。`[Timestamp]` 这个 EF Core 特性名也是沿用了这个历史叫法。



### 4. 生成 Migration

```bash
cd UUcars.API
dotnet ef migrations add AddCarRowVersion
```

检查生成的 Migration 文件，确认：

- 给 `Cars` 表添加了 `RowVersion` 列（`rowversion` 类型）
- 没有其他意外改动

```bash
dotnet ef database update
```

预期输出：

```
Applying migration '20240xxx_AddCarRowVersion'.
Done.
```



### 5. 更新 AdminCarService

打开 `UUcars.API/Services/AdminCarService.cs`。

在 `ApproveAsync` 和 `RejectAsync` 里，把 `UpdateAsync` 包在 `try/catch` 里， 捕获 `DbUpdateConcurrencyException` 并转换为 `ConcurrencyException`：

```csharp
using Microsoft.EntityFrameworkCore;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services.Cache;

namespace UUcars.API.Services;

public class AdminCarService
{
    private readonly ICacheService _cache;
    private readonly ICarRepository _carRepository;
    private readonly ILogger<AdminCarService> _logger;

    public AdminCarService(
        ICarRepository carRepository,
        ILogger<AdminCarService> logger,
        ICacheService cache)
    {
        _carRepository = carRepository;
        _logger = logger;
        _cache = cache;
    }

    public async Task<CarResponse> ApproveAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        // 只有 PendingReview 状态才能审核通过
        if (car.Status != CarStatus.PendingReview)
            throw new CarStatusException(car.Id, car.Status, CarStatus.PendingReview);

        car.Status = CarStatus.Published;
        car.UpdatedAt = DateTime.UtcNow;

        try
        {
            var updated = await _carRepository.UpdateAsync(car, cancellationToken);

            // 车辆上架 → 公开列表变了 → 清掉公开列表的所有缓存
            await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

            _logger.LogInformation("Car {CarId} approved by admin, now Published", carId);

            return CarService.MapToResponse(updated);
        }
        catch (DbUpdateConcurrencyException)
        {
            // 两个 Admin 同时审核同一辆车：先提交的成功，后提交的触发这个异常
            // RowVersion 不匹配：说明这辆车在读取之后已经被其他操作修改了
            // 告诉调用方：请刷新后重试
            _logger.LogWarning(
                "Concurrency conflict when approving car {CarId}", carId);
            throw new ConcurrencyException();
        }
    }

    public async Task<CarResponse> RejectAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        // 同样只有 PendingReview 状态才能被拒绝
        if (car.Status != CarStatus.PendingReview)
            throw new CarStatusException(car.Id, car.Status, CarStatus.PendingReview);

        car.Status = CarStatus.Draft;
        car.UpdatedAt = DateTime.UtcNow;

        try
        {
            var updated = await _carRepository.UpdateAsync(car, cancellationToken);

            // 车辆退回 → 待审核列表变了 → 清待审核列表缓存
            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

            _logger.LogInformation(
                "Car {CarId} rejected by admin, returned to Draft", carId);

            return CarService.MapToResponse(updated);
        }
        catch (DbUpdateConcurrencyException)
        {
            _logger.LogWarning(
                "Concurrency conflict when rejecting car {CarId}", carId);
            throw new ConcurrencyException();
        }
    }

    // GetPendingCarsAsync 和 AdminDeleteAsync 不涉及并发冲突场景，保持不变
    public async Task<PagedResponse<CarResponse>> GetPendingCarsAsync(
        CarQueryRequest query,
        CancellationToken cancellationToken = default)
    {
       ...
    }

    public async Task AdminDeleteAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        ...
}
```



### 6. 更新 OrderService

打开 `UUcars.API/Services/OrderService.cs`。

只需要更新 `CreateAsync` 里的 `SaveChangesAsync` 部分，其余方法完全不变。

找到第6步的代码块，替换如下：

```csharp
// 6. 在同一个事务里保存订单和车辆状态变更
// EF Core 事务保证：订单创建和车辆状态变更要么同时成功，要么同时回滚
_context.Orders.Add(order);
_context.Cars.Update(car);

try
{
    await _context.SaveChangesAsync(cancellationToken);
}
catch (DbUpdateConcurrencyException)
{
    // 两个买家同时下单同一辆车：先提交的成功，后提交的触发这个异常
    // 此时车辆的 RowVersion 已经被第一个买家的操作更新了
    // 第二个买家持有的是旧 RowVersion，EF Core 检测到不匹配，抛出异常
    _logger.LogWarning(
        "Concurrency conflict when creating order for car {CarId}", request.CarId);
    throw new ConcurrencyException();
}

// ✅ 车辆变 Sold，从公开列表消失，清缓存
// 注意：缓存清理在 try/catch 外面
// 原因：只有 SaveChangesAsync 成功，才需要清缓存
// 如果抛了 ConcurrencyException，catch 里直接 throw，缓存清理代码不会执行
await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
```

同时在文件顶部加上 `using`（如果还没有）：

```csharp
using Microsoft.EntityFrameworkCore;
```



### 7. 前端处理 409

打开 `src/api/client.ts`，在响应拦截器的错误处理部分，在现有的 `429` 处理之前加入 `409` 处理：

```typescript
// =============================================
// 处理 409 Conflict（并发冲突）
// =============================================
if (error.response?.status === 409) {
  // 并发冲突：两个操作同时修改了同一条数据
  // 后端用乐观锁（RowVersion）检测到冲突，返回 409
  // 提示用户刷新后重试，不需要任何特殊的恢复逻辑
  const apiResponse = error.response.data as ApiResponse<unknown>;
  const message =
    apiResponse?.message ??
    "This resource was modified by another operation. Please refresh and try again.";

  toast.error(message, { duration: 5000 });

  return Promise.reject(new Error(message));
}
```

更新后响应拦截器的错误处理顺序：

```typescript
// 401 → 自动刷新 Token（原有）
// 409 → Toast 提示并发冲突  ← 新增
// 429 → Toast 提示限流（原有）
// 其他 4xx/5xx → 提取 message（原有）
// 超时 → 提示超时（原有）
// 网络错误 → 提示网络错误（原有）
```



### 8. 单元测试

进行AdminCarService 并发冲突测试。

新建 `UUcars.Tests/Services/AdminCarServiceTests.cs`，加入以下测试：

```csharp
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services;
using UUcars.Tests.Fakes;

namespace UUcars.Tests.Services;

public class AdminCarServiceTests
{
    [Fact]
    public async Task ApproveAsync_WhenConcurrencyConflict_ThrowsConcurrencyException()
    {
        // Arrange
        var fakeRepo = new ConcurrencyCarRepository();
        var service = new AdminCarService(
            fakeRepo,
            NullLogger<AdminCarService>.Instance,
            new FakeCacheService()
        );

        fakeRepo.Seed(new Car
        {
            Id = 1,
            Title = "Test Car",
            Brand = "Toyota",
            Model = "Corolla",
            Year = 2020,
            Price = 10000,
            Mileage = 50000,
            SellerId = 1,
            Status = CarStatus.PendingReview,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        });

        // Act & Assert
        await Assert.ThrowsAsync<ConcurrencyException>(() => service.ApproveAsync(1));
    }

    [Fact]
    public async Task RejectAsync_WhenConcurrencyConflict_ThrowsConcurrencyException()
    {
        // Arrange
        var fakeRepo = new ConcurrencyCarRepository();
        var service = new AdminCarService(
            fakeRepo,
            NullLogger<AdminCarService>.Instance,
            new FakeCacheService()
        );

        fakeRepo.Seed(new Car
        {
            Id = 1,
            Title = "Test Car",
            Brand = "Toyota",
            Model = "Corolla",
            Year = 2020,
            Price = 10000,
            Mileage = 50000,
            SellerId = 1,
            Status = CarStatus.PendingReview,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        });

        // Act & Assert
        await Assert.ThrowsAsync<ConcurrencyException>(() => service.RejectAsync(1));
    }
}

/// <summary>
///     专门用于测试并发冲突的假 Repository
///     UpdateAsync 固定抛 DbUpdateConcurrencyException，模拟 RowVersion 不匹配的场景
/// </summary>
///
/// <remarks>
///     为什么用显式接口实现而不是 override 或 new？
///
///     FakeCarRepository.UpdateAsync 不是 virtual，无法 override。
///
///     new（方法隐藏）虽然可以声明同名方法，但通过接口调用时走的仍是父类的实现，
///     因为 new 只影响继承链，不影响接口的方法映射。
///
///     显式接口实现（ICarRepository.UpdateAsync(...)）会直接绑定到
///     接口的方法映射上，优先级高于继承来的实现，所以通过接口调用时会走这里。
///
///     其他未显式实现的方法仍继承自 FakeCarRepository。
/// </remarks>
internal class ConcurrencyCarRepository : FakeCarRepository, ICarRepository
{
    Task<Car> ICarRepository.UpdateAsync(
        Car car,
        CancellationToken cancellationToken)
    {
        // 模拟乐观锁检测到 RowVersion 不匹配时抛出的异常
        throw new DbUpdateConcurrencyException(
            "Simulated concurrency conflict: RowVersion mismatch");
    }
}
```



### 9. 本地验证

#### 9.1 确认 Migration 生效

用数据库工具查看 `Cars` 表，确认有 `RowVersion` 列，类型是 `rowversion`（SQL Server 显示为 `timestamp`）。

#### 9.2 验证正常流程不受影响

用前端正常操作：

- 卖家发布车辆 → 提交审核
- Admin 审核通过
- 买家下单

确认所有正常流程不受影响（乐观锁不阻塞任何操作，只在真正冲突时才触发）。

#### 9.3 验证 409 响应和前端 Toast

用 Scalar（`http://localhost:5065/scalar`）验证：

1. 找一辆 `PendingReview` 状态的车，记录 `carId`
2. Admin 登录，拿到 Token
3. 调 `POST /admin/cars/{carId}/approve` → 200，车辆变为 `Published`
4. 再调一次 `POST /admin/cars/{carId}/approve` → 触发 `CarStatusException`（400），因为状态已不是 `PendingReview`

> **说明：** 手动模拟真正的 RowVersion 冲突需要两个请求在毫秒级同时到达， 实际验证通过单元测试覆盖。 前端 Toast 可以用 Scalar 直接调接口，构造一个会返回 409 的场景来验证显示效果。



### 10. 编译和测试

```bash
dotnet build
```

预期：

```bash
Build succeeded.
    0 Warning(s)
    0 Error(s)

```

```bash
dotnet test
```

预期：

```bash
Test summary: total: XX, failed: 0, succeeded: XX
```

新增了2个测试（`ApproveAsync_WhenConcurrencyConflict` 和 `RejectAsync_WhenConcurrencyConflict`）， 应该都通过。



### 11. Git 提交

```bash
git add .
git commit -m "feat: optimistic locking with RowVersion for concurrent car operations"
git push origin feature/v3-optimistic-lock

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-optimistic-lock \
  -m "merge: feature/v3-optimistic-lock into develop"
git push origin develop

# 删除功能分支
git branch -d feature/v3-optimistic-lock
git push origin --delete feature/v3-optimistic-lock
```



### Step 62 完成状态

```
知识点：
✅ 理解竞态条件（Race Condition）的本质和危害
✅ 理解乐观锁 vs 悲观锁的选择依据
✅ 理解 EF Core RowVersion 机制：
   - [Timestamp] 映射为 SQL Server rowversion 类型，每次行更新自动递增
   - EF Core 在 UPDATE 时自动加 WHERE RowVersion = @original 条件
   - 影响行数为 0 时抛 DbUpdateConcurrencyException
✅ 理解 409 Conflict 的 HTTP 语义（请求与资源当前状态冲突）
✅ 理解为什么 UUcars 适合乐观锁（低频冲突场景）
✅ 理解 new（方法隐藏）和 override（多态重写）的区别

实现：
✅ ConcurrencyException（继承 AppException，StatusCode = 409）
✅ GlobalExceptionMiddleware 自动处理（无需修改）
✅ Car 实体加 [Timestamp] RowVersion 字段
✅ Migration: AddCarRowVersion
✅ AdminCarService.ApproveAsync：try/catch DbUpdateConcurrencyException → ConcurrencyException
✅ AdminCarService.RejectAsync：try/catch DbUpdateConcurrencyException → ConcurrencyException
✅ OrderService.CreateAsync：try/catch DbUpdateConcurrencyException → ConcurrencyException
✅ 前端 client.ts：新增 409 处理（Toast 提示）
✅ 单元测试：ConcurrencyCarRepository + 2个并发冲突测试用例
✅ dotnet build + dotnet test 通过
✅ Git commit + 合并回 develop 完成
```



## Step 63 · 安全加固

### 这一步做什么

前面几步解决了性能（缓存、限流）和数据安全（并发）的问题。 这一步系统性地检查和修复 UUcars 里真实存在的安全问题。

现有的内容，存在如下一些安全问题：

1. **安全响应头**：缺少 `X-Content-Type-Options`、`X-Frame-Options` 等基础安全头 → 需要新增
2. **JWT 算法固定**：`TokenValidationParameters` 里没有明确限制算法 → 需要新增
3. **审计日志**：Admin 操作（审核通过/拒绝/强制删除）没有持久化的操作记录 → 需要新增



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-security
git push -u origin feature/v3-security
```



### 2. 安全响应头

#### 2.1 为什么要加安全响应头？

浏览器默认行为存在一些安全隐患：

- 不指定 `X-Content-Type-Options`：浏览器可能"嗅探"响应内容类型，把文本当 JS 执行
- 不指定 `X-Frame-Options`：网站可以被嵌入 iframe，用于点击劫持（Clickjacking）攻击
- 不指定 `Referrer-Policy`：跨域跳转时可能泄露完整的来源 URL（包括敏感的查询参数）

#### 2.2 如何解决？

使用安全响应头中间件

```c#
// 安全响应头中间件
// 在所有响应里加上基础安全头，防御常见的浏览器端攻击
app.Use(async (context, next) =>
{
    // 防止 MIME 类型嗅探
    // 浏览器严格按 Content-Type 处理响应，不会"猜测"内容类型
    // 防止攻击者上传带有 JS 代码的文件，被浏览器误当作脚本执行
    context.Response.Headers.XContentTypeOptions = "nosniff";

    // 防止点击劫持（Clickjacking）
    // 禁止本站页面被嵌入任何 iframe，无论是同源还是跨源
    // UUcars 没有被嵌入 iframe 的需求，DENY 是最严格也最合适的选择
    context.Response.Headers.XFrameOptions = "DENY";

    // 防止 Referrer 信息泄露
    // strict-origin-when-cross-origin：
    //   同源请求：发送完整 Referrer
    //   跨源请求：只发送来源（origin），不发送路径和查询参数
    // 避免把用户访问的具体路径（如带 token 的链接）泄露给第三方网站
    context.Response.Headers["Referrer-Policy"] = "no-referrer";

    await next();
});
```

打开 `UUcars.API/Program.cs`，在 `app.UseMiddleware<GlobalExceptionMiddleware>()` 之后、 `app.UseCors()` 之前，加入安全响应头中间件，无论请求是否跨域，安全头都生效。

完整的中间件顺序：

```csharp
app.UseMiddleware<GlobalExceptionMiddleware>();

// ✅ 安全响应头（新增）
app.Use(async (context, next) =>
{
    context.Response.Headers.XContentTypeOptions = "nosniff";
    context.Response.Headers.XFrameOptions = "DENY";
    context.Response.Headers["Referrer-Policy"] = "no-referrer";
    await next();
});

if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
    app.MapScalarApiReference(...);
}

app.UseCors(CorsExtensions.PolicyName);
app.UseRateLimiter();
app.UseAuthentication();
app.UseAuthorization();
// ...
```

> **为什么不加 `X-XSS-Protection`？**
>
> 这个响应头是早期浏览器（IE/旧版 Chrome）的内置 XSS 过滤器开关。 现代浏览器（Chrome 78+、Firefox、Safari）已经**移除**了这个过滤器的实现， 这个头对现代浏览器没有任何效果，加了也是无意义的代码。 真正现代的防护手段是 CSP（Content-Security-Policy），但 CSP 主要保护前端页面， 适合配置在 Azure Static Web Apps 的 `staticwebapp.config.json` 里，不属于后端 API 的职责。

> **为什么不用 `NWebsec` 之类的安全库？**
>
> 对于 3 个响应头，手写中间件比引入一个新的 NuGet 依赖更直观， 代码量相近，但不增加项目依赖和学习成本。

#### 2.3 封装扩展方法

把安全响应头配置的这部分封装出去，保证主程序整洁。

创建扩展方法`SecurityHeadersExtensions`

```c#
namespace UUcars.API.Extensions;

public static class SecurityHeadersExtensions
{
    public static IApplicationBuilder UseSecurityHeaders(this IApplicationBuilder app)
    {
        app.Use(async (context, next) =>
        {
            context.Response.Headers.XContentTypeOptions = "nosniff";
            context.Response.Headers.XFrameOptions = "DENY";
            context.Response.Headers["Referrer-Policy"] = "no-referrer";
            await next();
        });
        return app;
    }
}
```

替换使用扩展方法

```c#
// =============================================
// 中间件管道
// =============================================

// 全局异常处理，放最前面，兜住所有后续中间件的异常
app.UseMiddleware<GlobalExceptionMiddleware>();

// ✅ 安全响应头（新增）
app.UseSecurityHeaders();

// 开发环境才挂载 API 文档
if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
    app.MapScalarApiReference(options =>
        options
            .WithTitle("UUcars API Documentation")
            .WithTheme(ScalarTheme.Moon)
    );
}
...
```



### 3. JWT 算法固定

**什么问题？**

打开 `UUcars.API/Extensions/AuthExtensions.cs`，当前的 `TokenValidationParameters` 没有限制接受的签名算法。理论上存在 `alg:none` 攻击的风险——攻击者构造一个 不带签名的 Token，如果验证逻辑不够严格，可能被接受。

**如何修改？**

在 `TokenValidationParameters` 的最后加上 `ValidAlgorithms`：

```csharp
options.TokenValidationParameters = new TokenValidationParameters
{
    // ===== 签名验证 =====
    ValidateIssuerSigningKey = true,
    IssuerSigningKey = new SymmetricSecurityKey(
        Encoding.UTF8.GetBytes(jwtSettings.Secret)),

    // ===== Issuer 验证 =====
    ValidateIssuer = true,
    ValidIssuer = jwtSettings.Issuer,

    // ===== Audience 验证 =====
    ValidateAudience = true,
    ValidAudience = jwtSettings.Audience,

    // ===== 过期时间验证 =====
    ValidateLifetime = true,

    // ===== 时钟偏差 =====
    ClockSkew = TimeSpan.Zero,

    // ✅ 新增：明确限制只接受 HmacSha256 签名的 Token
    // 防止 alg:none 攻击：攻击者构造一个 alg 字段为 "none" 的 Token（无签名）
    // 不限制算法时，某些 JWT 库实现可能接受这种 Token，完全绕过签名验证
    // 明确指定后，任何不是 HmacSha256 签名的 Token 都会被直接拒绝
    ValidAlgorithms = [SecurityAlgorithms.HmacSha256]
};
```

只需要在现有 `TokenValidationParameters` 对象初始化器的最后加上 `ValidAlgorithms` 这一行， 其余配置完全不变。

> **实际风险有多大？**
>
> Microsoft 的 `System.IdentityModel.Tokens.Jwt` 库默认就拒绝 `alg:none` 的 Token， 这个漏洞在你的实现里发生的概率极低。但明确限制算法是防御纵深（Defense in Depth）的体现—— 即使库的默认行为将来改变，代码也不依赖那个隐含假设。这也是面试时能展示的安全意识。



### 4. 审计日志

#### 4.1 为什么需要审计日志？

当前 Admin 的操作（审核通过/拒绝/强制删除）只有 Serilog 的结构化日志：

```csharp
_logger.LogInformation("Car {CarId} approved by admin, now Published", carId);
```

这种日志有几个局限：

- 日志文件按保留策略自动清理（30天后删除）
- 不在数据库里，无法用 SQL 查询和筛选
- 无法在后台管理页面展示给 Admin 查看操作历史

审计日志把关键操作持久化到数据库，提供可查询、可追溯的操作记录。

#### 4.2 设计：接口 + 实现

和项目里其他外部依赖（`IEmailService`、`IStorageService`、`ICacheService`）保持一致的模式： 定义接口，方便单元测试用 Fake 实现替换，不需要真实数据库。

新建 `UUcars.API/Services/Audit/IAuditLogService.cs`：

```csharp
namespace UUcars.API.Services.Audit;

public interface IAuditLogService
{
    Task LogAsync(
        int adminId,
        string action,
        string entityType,
        int entityId,
        string? detail = null,
        CancellationToken cancellationToken = default);
}
```

#### 4.3 AuditLog 实体

新建 `UUcars.API/Entities/AuditLog.cs`：

```csharp
namespace UUcars.API.Entities;

/// <summary>
///     审计日志：记录 Admin 的关键操作
///     不继承 BaseEntity（不需要 UpdatedAt，审计日志只写入，不修改）
/// </summary>
public class AuditLog
{
    public int Id { get; set; }

    /// <summary>
    /// 操作者（Admin 用户）的 Id
    /// </summary>
    public int AdminId { get; set; }
    public User Admin { get; set; } = null!;

    /// <summary>
    /// 操作类型，例如："CarApproved" / "CarRejected" / "CarDeleted"
    /// </summary>
    public string Action { get; set; } = string.Empty;

    /// <summary>
    /// 被操作的实体类型，例如："Car"
    /// </summary>
    public string EntityType { get; set; } = string.Empty;

    /// <summary>
    /// 被操作的实体 Id
    /// </summary>
    public int EntityId { get; set; }

    /// <summary>
    /// 补充说明（可选）
    /// </summary>
    public string? Detail { get; set; }

    public DateTime CreatedAt { get; set; }
}
```

#### 4.4 操作类型常量

新建 `UUcars.API/Entities/AuditActions.cs`：

```csharp
namespace UUcars.API.Entities;

/// <summary>
///     审计日志操作类型常量
///     用常量而不是枚举，直接存字符串到数据库，查询时更直观
/// </summary>
public static class AuditActions
{
    public const string CarApproved = "CarApproved";
    public const string CarRejected = "CarRejected";
    public const string CarDeleted = "CarDeleted";
}
```

#### 4.5 EF Core 配置

新建 `UUcars.API/Data/Configurations/AuditLogConfiguration.cs`：

```csharp
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using UUcars.API.Entities;

namespace UUcars.API.Data.Configurations;

public class AuditLogConfiguration : IEntityTypeConfiguration<AuditLog>
{
    public void Configure(EntityTypeBuilder<AuditLog> builder)
    {
        builder.HasKey(a => a.Id);

        builder.Property(a => a.Action)
            .IsRequired()
            .HasMaxLength(50);

        builder.Property(a => a.EntityType)
            .IsRequired()
            .HasMaxLength(50);

        builder.Property(a => a.Detail)
            .HasMaxLength(500);

        builder.Property(a => a.CreatedAt)
            .IsRequired();

        // 关联 Admin 用户
        // Restrict：Admin 用户不能被删除（如果还有审计记录关联着他）
        // 保护审计记录的完整性，不让删除用户连带删除历史操作记录
        builder.HasOne(a => a.Admin)
            .WithMany()
            .HasForeignKey(a => a.AdminId)
            .OnDelete(DeleteBehavior.Restrict);

        // 常见查询场景：按操作类型筛选，按时间排序
        builder.HasIndex(a => new { a.Action, a.CreatedAt })
            .HasDatabaseName("IX_AuditLogs_Action_CreatedAt");
    }
}
```

#### 4.6 注册到 AppDbContext

打开 `UUcars.API/Data/AppDbContext.cs`，加入 DbSet：

```csharp
public DbSet<AuditLog> AuditLogs => Set<AuditLog>();
```

#### 4.7 实现 AuditLogService

新建 `UUcars.API/Services/Audit/AuditLogService.cs`：

```csharp
using UUcars.API.Data;
using UUcars.API.Entities;

namespace UUcars.API.Services.Audit;

public class AuditLogService : IAuditLogService
{
    private readonly AppDbContext _context;
    private readonly ILogger<AuditLogService> _logger;

    public AuditLogService(AppDbContext context, ILogger<AuditLogService> logger)
    {
        _context = context;
        _logger = logger;
    }

    public async Task LogAsync(
        int adminId,
        string action,
        string entityType,
        int entityId,
        string? detail = null,
        CancellationToken cancellationToken = default)
    {
        var auditLog = new AuditLog
        {
            AdminId = adminId,
            Action = action,
            EntityType = entityType,
            EntityId = entityId,
            Detail = detail,
            CreatedAt = DateTime.UtcNow
        };

        _context.AuditLogs.Add(auditLog);
        await _context.SaveChangesAsync(cancellationToken);

        _logger.LogInformation(
            "Audit: Admin {AdminId} performed {Action} on {EntityType} {EntityId}",
            adminId, action, entityType, entityId);
    }
}
```

#### 4.8 单元测试用的 Fake 实现

新建 `UUcars.Tests/Fakes/FakeAuditLogService.cs`：

```csharp
using UUcars.API.Services.Audit;

namespace UUcars.Tests.Fakes;

/// <summary>
///     测试用的审计日志服务：记录调用参数，不真正写数据库
///     和 FakeEmailService / FakeCacheService 保持一致的测试模式
/// </summary>
public class FakeAuditLogService : IAuditLogService
{
    public record LoggedEntry(
        int AdminId, string Action, string EntityType, int EntityId, string? Detail);

    public List<LoggedEntry> Entries { get; } = new();

    public Task LogAsync(
        int adminId,
        string action,
        string entityType,
        int entityId,
        string? detail = null,
        CancellationToken cancellationToken = default)
    {
        Entries.Add(new LoggedEntry(adminId, action, entityType, entityId, detail));
        return Task.CompletedTask;
    }
}
```

#### 4.9 更新 AdminCarService

`AdminCarService` 需要注入 `IAuditLogService` 和 `CurrentUserService`（从 Token 取当前 Admin Id）， 在三个操作里写审计记录。

打开 `UUcars.API/Services/AdminCarService.cs`：

```csharp
using Microsoft.EntityFrameworkCore;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services.Audit;
using UUcars.API.Services.Cache;

namespace UUcars.API.Services;

public class AdminCarService
{
    private readonly ICacheService _cache;
    private readonly ICarRepository _carRepository;
    private readonly ILogger<AdminCarService> _logger;
    private readonly IAuditLogService _auditLogService;       // ✅ 新增
    private readonly CurrentUserService _currentUserService;  // ✅ 新增

    public AdminCarService(
        ICarRepository carRepository,
        ILogger<AdminCarService> logger,
        ICacheService cache,
        IAuditLogService auditLogService,       // ✅ 新增
        CurrentUserService currentUserService)  // ✅ 新增
    {
        _carRepository = carRepository;
        _logger = logger;
        _cache = cache;
        _auditLogService = auditLogService;        // ✅ 新增
        _currentUserService = currentUserService;  // ✅ 新增
    }

    public async Task<CarResponse> ApproveAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        if (car.Status != CarStatus.PendingReview)
            throw new CarStatusException(car.Id, car.Status, CarStatus.PendingReview);

        car.Status = CarStatus.Published;
        car.UpdatedAt = DateTime.UtcNow;

        try
        {
            var updated = await _carRepository.UpdateAsync(car, cancellationToken);

            await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

            // ✅ 写审计日志
            // GetCurrentUserId 理论上不会返回 null（Controller 已用 [Authorize(Roles="Admin")] 保护）
            // 但做防御性判断，避免极端情况下空引用
            var adminId = _currentUserService.GetCurrentUserId();
            if (adminId.HasValue)
                await _auditLogService.LogAsync(
                    adminId.Value, AuditActions.CarApproved, "Car", carId,
                    cancellationToken: cancellationToken);

            _logger.LogInformation("Car {CarId} approved by admin, now Published", carId);

            return CarService.MapToResponse(updated);
        }
        catch (DbUpdateConcurrencyException)
        {
            _logger.LogWarning(
                "Concurrency conflict when approving car {CarId}", carId);
            throw new ConcurrencyException();
        }
    }

    public async Task<CarResponse> RejectAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        if (car.Status != CarStatus.PendingReview)
            throw new CarStatusException(car.Id, car.Status, CarStatus.PendingReview);

        car.Status = CarStatus.Draft;
        car.UpdatedAt = DateTime.UtcNow;

        try
        {
            var updated = await _carRepository.UpdateAsync(car, cancellationToken);

            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

            // ✅ 写审计日志
            var adminId = _currentUserService.GetCurrentUserId();
            if (adminId.HasValue)
                await _auditLogService.LogAsync(
                    adminId.Value, AuditActions.CarRejected, "Car", carId,
                    cancellationToken: cancellationToken);

            _logger.LogInformation(
                "Car {CarId} rejected by admin, returned to Draft", carId);

            return CarService.MapToResponse(updated);
        }
        catch (DbUpdateConcurrencyException)
        {
            _logger.LogWarning(
                "Concurrency conflict when rejecting car {CarId}", carId);
            throw new ConcurrencyException();
        }
    }

    public async Task<PagedResponse<CarResponse>> GetPendingCarsAsync(
        CarQueryRequest query,
        CancellationToken cancellationToken = default)
    {
        var page = query.Page < 1 ? 1 : query.Page;
        var pageSize = query.PageSize < 1 ? 20 : query.PageSize;
        pageSize = Math.Min(pageSize, 50);

        var cacheKey = CacheKeys.PendingCars(page, pageSize);

        return await _cache.GetOrSetAsync(cacheKey,
            async () =>
            {
                var (cars, totalCount) = await _carRepository.GetPagedAsync(
                    CarStatus.PendingReview,
                    query, cancellationToken);
                var items = cars.Select(CarService.MapToResponse).ToList();
                return PagedResponse<CarResponse>.Create(items, totalCount, page, pageSize);
            }, TimeSpan.FromSeconds(30), cancellationToken);
    }

    public async Task AdminDeleteAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        if (car == null)
            throw new CarNotFoundException(carId);

        if (car.Status == CarStatus.Deleted)
            throw new CarStatusException(car.Id, car.Status, CarStatus.Published);

        var previousStatus = car.Status;
        car.Status = CarStatus.Deleted;
        car.UpdatedAt = DateTime.UtcNow;

        await _carRepository.UpdateAsync(car, cancellationToken);

        if (previousStatus == CarStatus.Published)
            await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);

        if (previousStatus == CarStatus.PendingReview)
            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

        // ✅ 写审计日志
        var adminId = _currentUserService.GetCurrentUserId();
        if (adminId.HasValue)
            await _auditLogService.LogAsync(
                adminId.Value, AuditActions.CarDeleted, "Car", carId,
                detail: $"Previous status: {previousStatus}",
                cancellationToken: cancellationToken);

        _logger.LogInformation(
            "Car {CarId} forcefully deleted by admin (was {Status}), cache invalidated",
            carId, previousStatus);
    }
}
```

#### 4.10 新建审计日志查询接口

新建 `UUcars.API/DTOs/Responses/AuditLogResponse.cs`：

```csharp
namespace UUcars.API.DTOs.Responses;

public class AuditLogResponse
{
    public int Id { get; set; }
    public int AdminId { get; set; }
    public string AdminUsername { get; set; } = string.Empty;
    public string Action { get; set; } = string.Empty;
    public string EntityType { get; set; } = string.Empty;
    public int EntityId { get; set; }
    public string? Detail { get; set; }
    public DateTime CreatedAt { get; set; }
}
```

在 `AdminCarService` 里加入查询方法。这个方法需要直接查 `AuditLogs` 表， 所以需要额外注入 `AppDbContext`（其余方法不依赖它，只有这一个查询方法用到）：

```csharp
using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;   // ✅ 新增

// 构造函数加入 AppDbContext
private readonly AppDbContext _context; // ✅ 新增：仅用于审计日志查询

public AdminCarService(
    ICarRepository carRepository,
    ILogger<AdminCarService> logger,
    ICacheService cache,
    IAuditLogService auditLogService,
    CurrentUserService currentUserService,
    AppDbContext context)              // ✅ 新增
{
    _carRepository = carRepository;
    _logger = logger;
    _cache = cache;
    _auditLogService = auditLogService;
    _currentUserService = currentUserService;
    _context = context;                // ✅ 新增
}

// 在 AdminDeleteAsync 之后加入这个新方法
public async Task<PagedResponse<AuditLogResponse>> GetAuditLogsAsync(
    int page,
    int pageSize,
    CancellationToken cancellationToken = default)
{
    page = page < 1 ? 1 : page;
    pageSize = Math.Min(pageSize < 1 ? 20 : pageSize, 50);

    var query = _context.AuditLogs
        .Include(a => a.Admin)
        .OrderByDescending(a => a.CreatedAt);

    var totalCount = await query.CountAsync(cancellationToken);

    var logs = await query
        .Skip((page - 1) * pageSize)
        .Take(pageSize)
        .ToListAsync(cancellationToken);

    var items = logs.Select(a => new AuditLogResponse
    {
        Id = a.Id,
        AdminId = a.AdminId,
        AdminUsername = a.Admin?.Username ?? string.Empty,
        Action = a.Action,
        EntityType = a.EntityType,
        EntityId = a.EntityId,
        Detail = a.Detail,
        CreatedAt = a.CreatedAt
    }).ToList();

    return PagedResponse<AuditLogResponse>.Create(items, totalCount, page, pageSize);
}
```

#### 4.11 更新 AdminController

打开 `UUcars.API/Controllers/AdminController.cs`，加入审计日志查询接口。 路由放在 `GetPendingCars` 之后，和现有风格一致：

```csharp
// GET /admin/audit-logs
[HttpGet("audit-logs")]
public async Task<IActionResult> GetAuditLogs(
    [FromQuery] int page = 1,
    [FromQuery] int pageSize = 20,
    CancellationToken cancellationToken = default)
{
    var result = await _adminCarService.GetAuditLogsAsync(page, pageSize, cancellationToken);
    return Ok(ApiResponse<PagedResponse<AuditLogResponse>>.Ok(result));
}
```

`AdminController` 不需要新增任何注入——`_adminCarService` 已经存在， 新方法 `GetAuditLogsAsync` 也定义在 `AdminCarService` 里。

需要在文件顶部加上 DTO 的 using：

```csharp
using UUcars.API.DTOs.Responses; // 已存在，AuditLogResponse 在这个命名空间下
```

#### 4.12 注册到 DI

打开 `Program.cs`，在 Admin 模块注册部分加入：

```csharp
// Admin 模块
builder.Services.AddScoped<AdminCarService>();
builder.Services.AddScoped<IAuditLogService, AuditLogService>(); // ✅ 新增
```

记得在文件顶部加 using：

```csharp
using UUcars.API.Services.Audit;
```

#### 4.13 生成 Migration

```bash
cd UUcars.API
dotnet ef migrations add AddAuditLogsTable \
  --output-dir Data/Migrations
```

检查 Migration 文件，确认：

- 创建了 `AuditLogs` 表
- 有 `IX_AuditLogs_Action_CreatedAt` 索引
- 有 `AdminId` 外键指向 `Users` 表

```bash
dotnet ef database update
```



### 5. 本地验证

#### 5.1 验证安全响应头

启动 API 后，用浏览器 DevTools → Network，查看任意接口的响应头：

```
X-Content-Type-Options: nosniff                  ✅
X-Frame-Options: DENY                             ✅
Referrer-Policy: strict-origin-when-cross-origin  ✅
```

#### 5.2 验证 JWT 算法固定

正常登录获取的 Token 应该完全不受影响，登录、刷新、所有需要认证的接口都正常工作。

可选验证：用 [jwt.io](https://jwt.io/) 构造一个 `alg: none` 的伪造 Token， 调用任何需要认证的接口，应该收到 401（这个验证之前就会被拒绝，加了 `ValidAlgorithms` 后多一层明确的防护）。

#### 5.3 验证审计日志

1. Admin 登录
2. 审核通过一辆车（`POST /admin/cars/{id}/approve`）
3. 调 `GET /admin/audit-logs`
4. 返回的列表里应该有一条 `CarApproved` 记录

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": 1,
        "adminId": 1,
        "adminUsername": "admin",
        "action": "CarApproved",
        "entityType": "Car",
        "entityId": 5,
        "detail": null,
        "createdAt": "2024-..."
      }
    ],
    "totalCount": 1,
    "page": 1,
    "pageSize": 20,
    "totalPages": 1
  }
}
```



### 6. 编译和测试

```bash
dotnet build
```

预期：

```
Build succeeded.
    0 Warning(s)
    0 Error(s)
```

**`AdminCarServiceTests` 需要更新构造函数调用：**

`AdminCarService` 构造函数多了 `IAuditLogService`、`CurrentUserService`、`AppDbContext` 三个依赖。 由于 `IAuditLogService` 已经是接口，直接用 `FakeAuditLogService` 替换，不需要引入 InMemory 数据库。

但 `GetAuditLogsAsync` 这一个方法依赖 `AppDbContext` 做真实查询，这个方法本身不在 现有的并发冲突测试范围内，单元测试只需要传一个能正常构造的 `AppDbContext` 实例 （用 InMemory provider，仅用于让构造函数能成功创建对象，不在并发测试里触发它）：

```csharp
// AdminCarServiceTests.cs 里更新 CreateService 辅助方法
private static AdminCarService CreateAdminService(
    ICarRepository carRepository,
    ICacheService? cache = null,
    IAuditLogService? auditLogService = null)
{
    // AppDbContext 只用于满足构造函数依赖（GetAuditLogsAsync 才会真正用到它）
    // 并发冲突测试（ApproveAsync/RejectAsync）不涉及这个依赖
    var options = new DbContextOptionsBuilder<AppDbContext>()
        .UseInMemoryDatabase(Guid.NewGuid().ToString())
        .Options;
    var context = new AppDbContext(options);

    var httpContextAccessor = new HttpContextAccessor();
    var currentUserService = new CurrentUserService(httpContextAccessor);

    return new AdminCarService(
        carRepository,
        NullLogger<AdminCarService>.Instance,
        cache ?? new FakeCacheService(),
        auditLogService ?? new FakeAuditLogService(),
        currentUserService,
        context
    );
}
```

> **为什么这里还是要用 InMemory Database？**
>
> `IAuditLogService` 已经接口化，写审计日志的逻辑用 `FakeAuditLogService` 完全隔离了， 这是正确的测试模式。但 `GetAuditLogsAsync` 直接查询 `_context.AuditLogs`（没有走 Repository 抽象），所以 `AdminCarService` 仍然需要一个能实例化的 `AppDbContext`。 这里的 InMemory Database 只是为了让构造函数能正常工作，并发冲突的两个测试用例完全不会 触碰到这个 `_context`，职责依然是清晰分离的。

更新两个并发冲突测试，使用新的辅助方法：

```csharp
[Fact]
public async Task ApproveAsync_WhenConcurrencyConflict_ThrowsConcurrencyException()
{
    var fakeRepo = new ConcurrencyCarRepository();
    var service = CreateAdminService(fakeRepo);

    fakeRepo.Seed(new Car
    {
        Id = 1,
        Title = "Test Car",
        Brand = "Toyota",
        Model = "Corolla",
        Year = 2020,
        Price = 10000,
        Mileage = 50000,
        SellerId = 1,
        Status = CarStatus.PendingReview,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    });

    await Assert.ThrowsAsync<ConcurrencyException>(
        () => service.ApproveAsync(1));
}

[Fact]
public async Task RejectAsync_WhenConcurrencyConflict_ThrowsConcurrencyException()
{
    var fakeRepo = new ConcurrencyCarRepository();
    var service = CreateAdminService(fakeRepo);

    fakeRepo.Seed(new Car
    {
        Id = 1,
        Title = "Test Car",
        Brand = "Toyota",
        Model = "Corolla",
        Year = 2020,
        Price = 10000,
        Mileage = 50000,
        SellerId = 1,
        Status = CarStatus.PendingReview,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    });

    await Assert.ThrowsAsync<ConcurrencyException>(
        () => service.RejectAsync(1));
}
```

**新增一个测试，验证审计日志真正被调用：**

```csharp
[Fact]
public async Task ApproveAsync_WhenSuccessful_WritesAuditLog()
{
    var fakeRepo = new FakeCarRepository();
    var fakeAuditLog = new FakeAuditLogService();
    var service = CreateAdminService(fakeRepo, auditLogService: fakeAuditLog);

    fakeRepo.Seed(new Car
    {
        Id = 1,
        Title = "Test Car",
        Brand = "Toyota",
        Model = "Corolla",
        Year = 2020,
        Price = 10000,
        Mileage = 50000,
        SellerId = 1,
        Status = CarStatus.PendingReview,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    });

    await service.ApproveAsync(1);

    // 注意：GetCurrentUserId 在测试环境里没有真实 HttpContext，会返回 null
    // 所以 AdminCarService 里的 if (adminId.HasValue) 判断会跳过写审计日志
    // 这个测试验证的是"流程不报错"，真正的审计写入在集成测试里验证
    Assert.Empty(fakeAuditLog.Entries);
}
```

> **这个测试揭示了一个问题**：单元测试环境里 `CurrentUserService.GetCurrentUserId()` 永远拿不到真实的 Admin Id（没有真实的 HTTP 请求上下文），所以审计日志在单元测试层面 验证不到"真的写入了"，只能验证"流程不报错"。真正验证审计日志的写入需要在**集成测试**里做 （集成测试用真实的 HTTP 请求，`CurrentUserService` 能从真实 JWT 里解析出 Admin Id）。

**集成测试新增一个用例**（在 `CoreFlowIntegrationTests.cs` 或对应的 Admin 流程测试文件里）：

```csharp
[Fact]
public async Task AdminApprove_WhenSuccessful_CreatesAuditLogEntry()
{
    // 注册卖家、发布车辆、提交审核（复用现有的 RegisterAndLoginAsync 辅助方法）
    var sellerToken = await RegisterAndLoginAsync("seller@example.com");
    Client.DefaultRequestHeaders.Authorization =
        new AuthenticationHeaderValue("Bearer", sellerToken);

    var createResponse = await Client.PostAsync("/cars", JsonContent(new
    {
        title = "Test Car", brand = "Toyota", model = "Corolla",
        year = 2020, price = 10000m, mileage = 50000
    }));
    var car = await DeserializeAsync<ApiResponseWrapper<CarData>>(createResponse);
    var carId = car!.Data!.Id;

    await Client.PostAsync($"/cars/{carId}/submit", null);

    // Admin 登录并审核
    var adminToken = await LoginAsAdminAsync(); // 使用现有辅助方法登录 Seed 中的 Admin 账号
    Client.DefaultRequestHeaders.Authorization =
        new AuthenticationHeaderValue("Bearer", adminToken);

    await Client.PostAsync($"/admin/cars/{carId}/approve", null);

    // 验证审计日志接口能查到这条记录
    var auditResponse = await Client.GetAsync("/admin/audit-logs");
    var auditResult = await DeserializeAsync<ApiResponseWrapper<PagedAuditLogData>>(auditResponse);

    Assert.Equal(HttpStatusCode.OK, auditResponse.StatusCode);
    Assert.Contains(auditResult!.Data!.Items,
        log => log.Action == "CarApproved" && log.EntityId == carId);
}
```

Admin 测试账号由 `IntegrationTestBase` 中的 `LoginAsAdminAsync` 辅助方法登录。

```bash
dotnet test
```

预期：

```
Test summary: total: XX, failed: 0, succeeded: XX
```



### 7. Git 提交

```bash
git add .
git commit -m "feat: security hardening - security headers, JWT algorithm fix, audit logs"
git push origin feature/v3-security

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-security \
  -m "merge: feature/v3-security into develop"
git push origin develop

# 删除功能分支
git branch -d feature/v3-security
git push origin --delete feature/v3-security
```



#### 8. 合并到 main（v3.1 里程碑）

Step 60-63 全部完成，达到 v3.1 里程碑。

```bash
git checkout main
git pull origin main
git merge --no-ff develop \
  -m "release: v3.1 - Infrastructure + Auth + Concurrency + Security"
git tag -a v3.1 \
  -m "v3.1: Hangfire + Refresh Token + Optimistic Lock + Security Hardening"
git push origin main
git push origin main --tags
git checkout develop
```

推送到 main 后，GitHub Actions 自动触发：

- ✅ 单元测试 + 集成测试
- ✅ Docker 镜像构建并推送到 ghcr.io
- ✅ 后端部署到 Azure Container Apps
- ✅ 前端部署到 Azure Static Web Apps



### Step 63 完成状态

```
安全检查结果（确认无需修复）：
✅ IDOR 检查：所有 Ownership 验证均已正确实现
✅ 文件上传安全：FileValidator 已有类型白名单 + 大小限制
✅ 缓存逻辑检查：DeleteAsync 仅删 Draft 车辆不影响缓存；
                   AdminDeleteAsync 已按前状态正确清缓存
✅ 日志脱敏检查：无密码/Token 泄露

新增实现：
✅ 安全响应头（X-Content-Type-Options / X-Frame-Options / Referrer-Policy）
✅ JWT 算法固定（ValidAlgorithms = HmacSha256）
✅ IAuditLogService 接口 + AuditLogService 实现
✅ FakeAuditLogService（单元测试用，和现有 Fake 模式一致）
✅ AuditLog 实体 + AuditActions 常量 + EF Core 配置
✅ Migration: AddAuditLogsTable
✅ AdminCarService 三个操作写审计日志（Approve / Reject / Delete）
✅ GET /admin/audit-logs 分页查询接口
✅ AuditLogResponse DTO
✅ AdminCarServiceTests 更新（FakeAuditLogService + 新增审计写入测试）
✅ 集成测试新增：验证审计日志真实写入并可查询
✅ dotnet build + dotnet test 通过
✅ Git commit + 合并回 develop 完成
✅ v3.1 里程碑合并 main，触发 CI/CD 部署

知识点：
✅ 理解为什么安全响应头能以极低成本关闭常见攻击面
✅ 理解 alg:none 攻击的原理，以及 ValidAlgorithms 的防御纵深意义
✅ 理解审计日志和应用日志（Serilog）的本质区别（可查询 vs 临时排查）
✅ 理解接口化设计在测试中的价值：单元测试只验证流程逻辑，
   真实写入效果交给集成测试验证（这是分层测试策略的体现）
```



## Step 64 · 车辆发布升级①（批量上传）

### 这一步做什么

V2 的图片上传体验有一个明显短板：**一次只能上传一张**。

```
当前流程：选一张 → 预览 → 点上传 → 等待 → 再选一张 → 预览 → 点上传 → 等待 → ...
一辆车通常需要 5-10 张图，这个流程要重复很多次。
```

这一步要解决这个问题：**批量上传**，一次选多张，每张独立显示上传状态和重试按钮。

**为什么批量上传需要新接口，而不是前端循环调单文件接口？**

技术上前端可以写 `for` 循环逐一调 `POST /cars/{id}/images`，但有一个真实的竞态问题：

```
场景：车辆已有 8 张图，上限 10 张，用户选了 5 张并行上传

并行请求A：查到当前 8 张 → 8+1=9 ≤ 10 → 允许
并行请求B：查到当前 8 张 → 8+1=9 ≤ 10 → 允许
并行请求C：查到当前 8 张 → 8+1=9 ≤ 10 → 允许
并行请求D：查到当前 8 张 → 8+1=9 ≤ 10 → 允许
并行请求E：查到当前 8 张 → 8+1=9 ≤ 10 → 允许

最终：8 + 5 = 13 张，超过了上限 ❌
```

每个请求各自独立查询"当前已有多少张图"，"查询数量"和"写入数据"之间存在时间窗口，多个请求可以同时挤进这个窗口。前端循环无法解决这个问题，因为校验逻辑本来就在服务端每次单独执行。

批量接口在一次请求里统一校验 `已有数量 + 本次数量 > 上限`，不存在竞态问题。

同时所有图片的数据库写入在一个事务里完成，不会出现"传了 5 张，只成功插入 3 张"的中间状态。



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-image-upload
git push -u origin feature/v3-image-upload
```



### 2. 扩展 ICarImageRepository

批量上传需要两个当前仓储层没有的能力：

- 查询一辆车现有的所有图片（用于计算已有数量）
- 一次性批量插入多条图片记录（对应"一个事务、不出现部分成功"）。

打开 `UUcars.API/Repositories/ICarImageRepository.cs`：

```csharp
public interface ICarImageRepository
{
    ...

    // ✅ 新增：批量添加，一次性插入多张图片，同一个事务里完成
    Task<List<CarImage>> AddRangeAsync(
        List<CarImage> images, CancellationToken cancellationToken = default);

    // ✅ 新增：根据车辆 Id 查询该车辆的所有图片
    // 批量上传时用于计算已有数量
    Task<List<CarImage>> GetByCarIdAsync(
        int carId, CancellationToken cancellationToken = default);
}
```

打开 `UUcars.API/Repositories/EfCarImageRepository.cs`，实现新方法：

```csharp
public class EfCarImageRepository : ICarImageRepository
{
    ...

    // ✅ 新增：批量添加
    // AddRange 把所有实体一次性加入追踪器，
    // 只调用一次 SaveChangesAsync，在同一个事务里写入
    // 要么全部成功，要么全部失败，不会出现中间状态
    public async Task<List<CarImage>> AddRangeAsync(
        List<CarImage> images, CancellationToken cancellationToken = default)
    {
        _context.CarImages.AddRange(images);
        await _context.SaveChangesAsync(cancellationToken);
        return images;
    }

    // ✅ 新增：查询车辆的所有图片
    public async Task<List<CarImage>> GetByCarIdAsync(
        int carId, CancellationToken cancellationToken = default)
    {
        return await _context.CarImages
            .Where(ci => ci.CarId == carId)
            .ToListAsync(cancellationToken);
    }
}
```



### 3. 新增 DTO

前端要一次传多个文件，对应的 HTTP 请求是 `multipart/form-data`，里面会有多个文件字段，都用同一个字段名。ASP.NET Core 能自动把"同名的多个文件字段"收集成一个集合，接收类型是 `IFormFileCollection`。现有的单文件 DTO 装不下多个文件，需要一个新的批量请求 DTO。

新建 `UUcars.API/DTOs/Requests/CarImageBatchAddRequest.cs`：

```csharp
namespace UUcars.API.DTOs.Requests;

// 批量图片上传请求
// IFormFileCollection：对应 multipart/form-data 里多个同名文件字段
// 前端用同一个字段名（"files"）多次 append，后端自动收集成这个集合
public class CarImageBatchAddRequest
{
    public IFormFileCollection Files { get; set; } = null!;
}
```



### 4. CarService 新增方法

批量上传的 Service 方法，本质上是把"要不要允许这次批量操作"和"具体怎么执行"分成两个阶段：

**第一阶段：全部校验完再动手**，原因是——一旦开始往 R2 传文件，就没有回头路了（R2 没有事务回滚的概念）。所以必须先把所有可能导致失败的判断都做完，确认这批文件"值得传"之后，才真正开始传。校验分三层，顺序不能颠倒：

1. **权限校验**：车辆是否存在、是否属于当前用户、状态是否是 Draft（这些和"传不传图片"无关，是最基础的前提，理应最先判断）
2. **数量上限校验**：查一次现有图片数量，加上这次要传的数量，判断是否超过 10 张——这是阶段一要解决的核心问题（竞态防护），必须在真正上传前做
3. **逐一校验每个文件本身**（大小、类型）：只要有一个文件不合法，整批直接拒绝，不做"部分成功"——原因是批量操作里部分成功会让用户困惑（不知道哪几张失败了），全部通过才处理是更简单可靠的设计

**第二阶段：校验全部通过后，才真正执行上传和写库**，这里涉及一个容易忽略的问题——R2 和数据库是两个完全独立的外部系统，没有办法用一个事务把它们绑在一起。所以要想清楚执行顺序：

- **必须先传 R2、拿到真实可访问的 URL，再拿这个 URL 去写数据库**，不能反过来。反过来的话，数据库里会先出现一条指向"实际还不存在"的 R2 地址的记录，用户此时刷新页面会看到一张加载失败的图。
- 因为 R2 的 API 本身不支持"一次请求传多个文件"（这是对象存储协议的天然限制），所以对 R2 的调用只能是循环、逐个进行；但对数据库的写入，用 1.1 里新增的 `AddRangeAsync` 做成真正的批量（一次事务）。
- 这个设计权衡下，如果中途 R2 上传失败（比如传到第 3 张网络断了），前面已经传成功的文件会变成"孤儿文件"（R2 上有文件、数据库没记录，因为循环还没走完 `AddRangeAsync` 根本不会被调用）。这是当前阶段接受的权衡：宁可 R2 端偶尔留下没人引用的孤儿文件，也不允许数据库记录指向一个实际不存在的文件。孤儿文件清理不在本次需求范围内，暂不处理。

**上传顺序还顺带解决了排序**：新图片的 `SortOrder` 要从"现有图片的最大排序值 + 1"开始往后排，这样这批新图会接在已有图片后面，不会打乱已有顺序。

打开 `UUcars.API/Services/CarService.cs`，在 `DeleteImageAsync` 之后加入：

```csharp
// ✅ 新增：批量添加图片
public async Task<List<CarImageResponse>> AddImagesBatchAsync(
    int carId,
    int currentUserId,
    CarImageBatchAddRequest request,
    CancellationToken cancellationToken = default)
{
    var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

    if (car == null)
        throw new CarNotFoundException(carId);

    if (car.SellerId != currentUserId)
        throw new ForbiddenException();

    if (car.Status != CarStatus.Draft)
        throw new CarStatusException(car.Id, car.Status, CarStatus.Draft);

    // 数量上限校验：一辆车最多 10 张图
    // 在后端统一校验，避免前端并行上传时的竞态问题
    const int maxImagesPerCar = 10;
    var existingImages = await _carImageRepository.GetByCarIdAsync(carId, cancellationToken);
    if (existingImages.Count + request.Files.Count > maxImagesPerCar)
        throw new AppException(
            StatusCodes.Status400BadRequest,
            $"A car can have at most {maxImagesPerCar} images. " +
            $"Currently has {existingImages.Count}, attempted to add {request.Files.Count}.");

    // 逐一校验每个文件（大小、类型）
    // 任何一个文件不合法，整批都拒绝，不做"部分成功"
    // 原因：批量操作里出现部分成功对用户来说很困惑，
    // 不知道哪几张失败了，全部通过才处理是更简洁可靠的设计
    foreach (var file in request.Files)
    {
        var (isValid, error) = FileValidator.Validate(file);
        if (!isValid)
            throw new AppException(StatusCodes.Status400BadRequest, error!);
    }

    // 新图片从当前最大 SortOrder 之后开始排
    var currentMaxSortOrder = existingImages.Count > 0
        ? existingImages.Max(i => i.SortOrder)
        : -1;

    // 逐个上传到 R2（R2/S3 本身不支持批量上传，仍需逐个调用）
    // 数据库写入是批量的（AddRangeAsync 一次性提交）
    var newImages = new List<CarImage>();
    var sortOrder = currentMaxSortOrder + 1;

    foreach (var file in request.Files)
    {
        var fileName = FileValidator.GenerateFileName(file.FileName);

        string imageUrl;
        await using (var stream = file.OpenReadStream())
        {
            imageUrl = await _storageService.UploadAsync(
                stream, fileName, file.ContentType, cancellationToken);
        }

        newImages.Add(new CarImage
        {
            CarId = carId,
            ImageUrl = imageUrl,
            SortOrder = sortOrder
        });

        sortOrder++;
    }

    // 一次性批量写入数据库
    var created = await _carImageRepository.AddRangeAsync(newImages, cancellationToken);

    _logger.LogInformation(
        "{Count} images added to car {CarId} by seller {SellerId}",
        created.Count, carId, currentUserId);

    return created.Select(MapToImageResponse).ToList();
}
```



### 5. CarsController 新增接口

打开 `UUcars.API/Controllers/CarsController.cs`，在现有 `AddImage` 之后加入：

```csharp
// POST /cars/{id}/images/batch
[HttpPost("{id:int}/images/batch")]
[Authorize]
[EnableRateLimiting(RateLimitPolicies.Write)]
public async Task<IActionResult> AddImagesBatch(
    int id,
    [FromForm] CarImageBatchAddRequest request,
    CancellationToken cancellationToken)
{
    var currentUserId = _currentUserService.GetCurrentUserId();
    if (currentUserId == null)
        return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

    var images = await _carService.AddImagesBatchAsync(
        id, currentUserId.Value, request, cancellationToken);

    return StatusCode(StatusCodes.Status201Created,
        ApiResponse<List<CarImageResponse>>.Ok(images, "Images added successfully."));
}
```

> **为什么用 `[FromForm]`？**
>
> 这个接口要接收文件，文件只能通过 `multipart/form-data` 传输，对应 `[FromForm]`。



### 6. 扩展 cars.ts

前端要把用户一次选中的多个文件打包进一次请求，用同一个字段名（`files`）多次 `append`，后端的 `IFormFileCollection` 会自动收集。

打开 `src/api/cars.ts`，在现有 `uploadImage` 之后加入：

```typescript
// ✅ 新增：批量上传图片
// 同一个字段名 "files" 多次 append，后端 IFormFileCollection 自动收集
uploadImagesBatch: async (
  carId: number,
  files: File[]
): Promise<CarImage[]> => {
  const formData = new FormData();
  files.forEach((file) => formData.append("files", file));
  const response = await apiClient.post<ApiResponse<CarImage[]>>(
    `/cars/${carId}/images/batch`,
    formData,
    { headers: { "Content-Type": "multipart/form-data" } }
  );
  return response.data.data!;
},
```



### 7. 重写 ImageUploader 组件

现有 `ImageUploader.tsx` 的流程是：点击选择 → 选中一个文件 → 本地生成预览 → 用户看到预览后再点一次 "Upload" 按钮 → 调 `carsApi.uploadImage(carId, file)` 上传这一个文件。

对应的状态设计也是围绕"只处理一个文件"展开的：

```tsx
const [previewUrl, setPreviewUrl] = useState<string | null>(null);
const [selectedFile, setSelectedFile] = useState<File | null>(null);
```

`previewUrl` 和 `selectedFile` 都是单个值，不是数组。批量场景下需要同时追踪一组文件，而不是一个。

#### 7.1 状态结构从"一个文件"换成"一组文件，且每个各自独立"

批量场景下，5 张图里有 1 张失败，只应该那一张显示失败，另外 4 张不受影响。这要求每个文件的状态必须分开存，不能像原来那样只有一个 `selectedFile` 变量。所以需要一个数组，数组里每一项对应一个文件，各自带自己的预览地址和上传状态。

替换原来的状态为：

```tsx
interface PendingFile {
  id: string; // 临时 id，用来在数组里定位到这一项，React key 也用它
  file: File;
  previewUrl: string;
  status: "uploading" | "error";
  error?: string;
}

const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
```

`status` 只设计成两态：`"uploading"` 和 `"error"`。批量场景下文件是"选完立即上传"，不存在"选完但还没开始传"这个中间等待状态，所以不需要一个 `"pending"` 态占位。

`id` 用一个临时字符串（不是数据库 Id，因为这时候文件还没上传，数据库里根本没有这条记录），只用来在数组里找到对应的这一项，以及给 React 的 `key`。

#### 7.2 input 允许一次选多个文件，并在选择时做数量拦截

要支持批量，input 本身要加 `multiple`，这样`handleFileChange` 才能拿到全部选中的文件

```tsx
<input
  ref={inputRef}
  type="file"
  accept="image/jpeg,image/png,image/webp"
  multiple // 加上 multiple
  className="hidden"
  onChange={handleFileChange}
/>
```

现有 `handleFileChange` 只取 `e.target.files?.[0]`，就算 input 支持多选，代码也只会处理第一个文件。

```tsx
const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
  const file = e.target.files?.[0];
  if (!file) return;

  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
  }

  const url = URL.createObjectURL(file);
  setPreviewUrl(url);
  setSelectedFile(file);
};
```

`handleFileChange` 要能拿到全部选中的文件，并且在选择的当下就判断"这次选的加上已有的会不会超过上限"。数量拦截放在这一步做，是因为不合格的话应该直接拒绝、不生成任何预览、不发任何请求，越早拦截越好。修改如下：

定义`MAX_IMAGES` 常量， 值取 10，跟后端 `AddImagesBatchAsync` 里的上限保持一致。

```tsx
const MAX_IMAGES=10;
```

实现 `handleFileChange`选择多个文件，并做数量拦截

```tsx
const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
  const files = e.target.files;
  if (!files || files.length === 0) return;

  // FileList 转成真正的数组，才能用 map 之类的数组方法
  const fileArray = Array.from(files);

  // 数量上限：已有图片数 + 正在处理的数 + 这次新选的数，超过就拒绝，不发任何请求
  const totalAfter = images.length + pendingFiles.length + fileArray.length;
  if (totalAfter > MAX_IMAGES) {
    toast.error(
      `A car can have at most ${MAX_IMAGES} images. ` +
        `Currently has ${images.length + pendingFiles.length}, ` +
        `you selected ${fileArray.length}.`
    );
    if (inputRef.current) inputRef.current.value = "";
    return;
  }

  // 后续操作
    ...
};
```

> `e.target.files` 拿到的是 `FileList`，不是数组，没有 `.map`，所以先用 `Array.from` 转一次。`MAX_IMAGES` 是新增的常量，值取 10，跟后端 `AddImagesBatchAsync` 里的上限保持一致。

更新`pendingFiles`: 把 `fileArray` 转成 `PendingFile[]`, 每个文件包装成一个 PendingFile, 并各自生成本地预览、状态先标记为 uploading.

```tsx
// 每个文件包装成一个 PendingFile：各自生成本地预览、状态先标记为 uploading
const newPendingFiles: PendingFile[] = fileArray.map((file) => ({
  id: `pending-${Date.now()}-${Math.random()}`,
  file,
  previewUrl: URL.createObjectURL(file),
  status: "uploading",
}));

setPendingFiles((prev) => [...prev, ...newPendingFiles]);
```

#### 7.3 上传逻辑——从"点按钮触发一次 mutation"改成"选完立即各自上传"

原来的流程是"选完看预览，用户再点一次 Upload"。批量场景下，一次要处理好几个文件，让用户对着每个文件都点一次确认没有意义，所以改成"选完立即自动开始上传"。

同时，因为每个文件的上传状态要单独维护（对应第二步的 `pendingFiles` 数组），原来用 `useMutation` 包一个"上传"动作的方式不太合适——`useMutation` 更适合"一个独立的动作，触发一次、看一次结果"，不太方便表达"数组里每一项各自独立在跑"这种情况。改成一个普通的 `async function`，直接操作 `pendingFiles` 数组里对应的那一项，逻辑更直接。

原来的 `uploadMutation`：

```tsx
const uploadMutation = useMutation({
  mutationFn: (file: File) => carsApi.uploadImage(carId, file),
  onSuccess: () => {
    toast.success("Image uploaded!");
    setPreviewUrl(null);
    setSelectedFile(null);
    queryClient.invalidateQueries({ queryKey: ["car", carId] });
  },
  onError: (error) => {
    toast.error(error.message);
  },
});
```

替换成一个普通函数：

```tsx
// 每次调用只负责一个文件，成功了把它从 pendingFiles 里移除，
// 失败了只把这一项标记成 error，不影响列表里其他文件
const uploadSingleFile = async (pendingId: string, file: File) => {
  try {
    await carsApi.uploadImagesBatch(carId, [file]);

    // 上传成功：从 pendingFiles 里移除这一项，并释放它的预览 URL（避免内存泄漏）
    setPendingFiles((prev) => {
      const target = prev.find((p) => p.id === pendingId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((p) => p.id !== pendingId);
    });

    queryClient.invalidateQueries({ queryKey: ["car", carId] });
  } catch (error) {
    // 上传失败：只把这一项标记为 error，其他文件的状态不受影响
    const message = error instanceof Error ? error.message : "Upload failed";
    setPendingFiles((prev) =>
      prev.map((p) =>
        p.id === pendingId ? { ...p, status: "error", error: message } : p
      )
    );
  }
};
```

> 这里调用的是 `carsApi.uploadImagesBatch`，不是原来的 `carsApi.uploadImage`——单文件接口一次只能传一个，即使只传一张也用批量接口，这样每张图片走的都是同一套后端校验逻辑（数量上限、事务写入），不需要维护两套上传路径。

回到 `handleFileChange`，第二步生成完 `newPendingFiles` 之后，紧接着要让每个文件立即开始上传：

```tsx
setPendingFiles((prev) => [...prev, ...newPendingFiles]);

// 选完立即各自开始上传，不需要再手动点确认
newPendingFiles.forEach((p) => uploadSingleFile(p.id, p.file));

if (inputRef.current) inputRef.current.value = "";
```

#### 7.4 渲染部分——展示每个文件各自的状态，去掉手动确认上传的 UI

原来"选择后显示预览 + 点 Upload 按钮"这段是围绕单个文件设计的，现在要展示的是一个数组，每一项要能单独显示"上传中"或"失败重试"，不需要确认按钮（因为已经自动开始上传了）。

原来这一段

```tsx
{previewUrl && selectedFile && (
  <div className="space-y-2">
    <img src={previewUrl} alt="Preview" className="h-40 w-40 rounded-lg object-cover" />
    <p className="text-sm text-gray-500">{selectedFile.name}</p>
    <Button
      type="button"
      size="sm"
      onClick={() => uploadMutation.mutate(selectedFile)}
      disabled={uploadMutation.isPending}
    >
      {uploadMutation.isPending ? "Uploading..." : "Upload"}
    </Button>
  </div>
)}
```

替换成遍历 `pendingFiles`，每一项根据 `status` 显示不同的遮罩：

```tsx
{pendingFiles.length > 0 && (
  <div className="flex flex-wrap gap-3">
    {pendingFiles.map((pending) => (
      <div key={pending.id} className="relative">
        <img
          src={pending.previewUrl}
          alt="Preview"
          className="h-24 w-24 rounded-lg object-cover"
        />

        {/* 上传中：遮罩提示 */}
        {pending.status === "uploading" && (
          <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/40">
            <span className="text-xs font-medium text-white">Uploading...</span>
          </div>
        )}

        {/* 上传失败：这一项单独显示重试按钮，不影响其他项 */}
        {pending.status === "error" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-lg bg-black/60">
            <AlertCircle className="h-4 w-4 text-red-400" />
            <button
              type="button"
              onClick={() => uploadSingleFile(pending.id, pending.file)}
              className="flex items-center gap-0.5 text-[10px] font-medium text-white hover:text-red-300"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              Retry
            </button>
          </div>
        )}
      </div>
    ))}
  </div>
)}
```

"重试"按钮点击时直接再调一次 `uploadSingleFile`，传的还是这一项自己的 `id` 和 `file`——不需要额外的重试逻辑，复用的是同一个函数。

已上传图片那块（`images.map(...)`、删除按钮）不用动，批量上传不影响这部分。

选择按钮的文案从 "Select Image" 改成 "Add Images"，因为现在一次可以加多张：

```tsx
<Button type="button" variant="outline" onClick={() => inputRef.current?.click()}>
  Add Images
</Button>
```





### 8. 补全测试 FakeCarImageRepository

`ICarImageRepository` 新增了两个方法，`FakeCarImageRepository` 要同步实现，否则编译不过。

完整更新 `UUcars.Tests/Fakes/FakeCarImageRepository.cs`：

```csharp
using UUcars.API.Entities;
using UUcars.API.Repositories;

namespace UUcars.Tests.Fakes;

public class FakeCarImageRepository : ICarImageRepository
{
    ...

    // ✅ 新增
    public Task<List<CarImage>> AddRangeAsync(
        List<CarImage> images, CancellationToken cancellationToken = default)
    {
        foreach (var image in images)
        {
            image.Id = _nextId++;
            _store[image.Id] = image;
        }
        return Task.FromResult(images);
    }

    // ✅ 新增
    public Task<List<CarImage>> GetByCarIdAsync(
        int carId, CancellationToken cancellationToken = default)
    {
        var images = _store.Values.Where(i => i.CarId == carId).ToList();
        return Task.FromResult(images);
    }
}
```



### 9. 新增单元测试

批量上传的核心逻辑是"数量超限要拒绝"和"非车主要拒绝"，对应两个测试。测试里需要构造假的 `IFormFile`/`IFormFileCollection`——单元测试不依赖真实文件系统或网络，用内存 `MemoryStream` 包一个假文件即可；`IFormFileCollection` 没有现成的空实现，需要自己包一层。

打开 `UUcars.Tests/Services/CarServiceTests.cs`，在现有测试之后加入：

```csharp
// ===== 批量上传图片（Step 64① 新增）=====

[Fact]
public async Task AddImagesBatchAsync_WhenExceedsMaxImages_ShouldThrowAppException()
{
    var repo = new FakeCarRepository();
    var imageRepo = new FakeCarImageRepository();
    repo.Seed(new Car { Id = 1, SellerId = 10, Status = CarStatus.Draft });

    // 已有 8 张图
    for (var i = 0; i < 8; i++)
        imageRepo.Seed(new CarImage { CarId = 1, SortOrder = i });

    var service = CreateService(repo, imageRepo);

    // 再传 3 张，8 + 3 = 11，超过上限 10
    var request = new CarImageBatchAddRequest
    {
        Files = new FakeFormFileCollection(
            CreateFakeFormFile("a.jpg"),
            CreateFakeFormFile("b.jpg"),
            CreateFakeFormFile("c.jpg"))
    };

    await Assert.ThrowsAsync<AppException>(
        () => service.AddImagesBatchAsync(1, 10, request));
}

[Fact]
public async Task AddImagesBatchAsync_WhenNotOwner_ShouldThrowForbiddenException()
{
    var repo = new FakeCarRepository();
    var imageRepo = new FakeCarImageRepository();
    repo.Seed(new Car { Id = 1, SellerId = 10, Status = CarStatus.Draft });
    var service = CreateService(repo, imageRepo);

    var request = new CarImageBatchAddRequest
    {
        Files = new FakeFormFileCollection(CreateFakeFormFile("a.jpg"))
    };

    // userId = 99 不是车主
    await Assert.ThrowsAsync<ForbiddenException>(
        () => service.AddImagesBatchAsync(1, 99, request));
}

// ===== 辅助：构造假的 IFormFile / IFormFileCollection =====

private static IFormFile CreateFakeFormFile(string fileName)
{
    var content = "fake image content"u8.ToArray();
    var stream = new MemoryStream(content);
    return new FormFile(stream, 0, content.Length, "files", fileName)
    {
        Headers = new HeaderDictionary(),
        ContentType = "image/jpeg"
    };
}
```

在 `CarServiceTests` 类的大括号外（文件末尾）加入辅助类：

```csharp
// IFormFileCollection 的测试用实现
// ASP.NET Core 没有提供开箱即用的空实现，包一层 List<IFormFile> 即可
internal class FakeFormFileCollection : List<IFormFile>, IFormFileCollection
{
    public FakeFormFileCollection(params IFormFile[] files) : base(files) { }

    public IFormFile? GetFile(string name) =>
        this.FirstOrDefault(f => f.Name == name);

    public IReadOnlyList<IFormFile> GetFiles(string name) =>
        this.Where(f => f.Name == name).ToList();

    IFormFile? IFormFileCollection.this[string name] => GetFile(name);
}
```

文件顶部确认有以下 using：

```csharp
using Microsoft.AspNetCore.Http;
using UUcars.API.DTOs.Requests;
```



### 10. 本地验证

#### 10.1 验证批量上传 + 本地预览

1. 进入 Draft 状态的车辆编辑页
2. 点击 "Add Images"，选择 3 张图片
3. 应该立即看到 3 张图的本地预览，并显示 "Uploading..." 遮罩
4. 上传完成后遮罩消失，图片进入已上传区域
5. 第一张图显示 "Cover" 标记和蓝色边框

#### 10.2 验证独立失败重试

1. 断网状态下选择几张图片
2. 应该看到每张图独立显示 "Retry" 按钮（不是所有图一起失败）
3. 恢复网络后点 "Retry"，只重传这一张

#### 10.3 验证数量上限

1. 已有 8 张图的车辆，选择 5 张
2. 前端立即弹出 Toast，不发起任何请求
3. 用 Scalar 尝试直接调 `POST /cars/{id}/images/batch` 传 5 张（已有 8 张）
4. 后端应该返回 400



### 11. 编译和测试

```bash
dotnet build
```

预期：

```
Build succeeded.
    0 Warning(s)
    0 Error(s)
dotnet test
```

新增 2 个测试用例，预期全部通过。



### Step 64① 完成状态

```
后端：
✅ ICarImageRepository 新增 AddRangeAsync / GetByCarIdAsync
✅ EfCarImageRepository 实现两个新方法
✅ CarImageBatchAddRequest DTO
✅ CarService.AddImagesBatchAsync
   - 数量上限校验（后端统一，防并发竞态）
   - 文件逐一校验（全部通过才处理，不做部分成功）
   - R2 逐个上传 + 数据库批量写入（AddRangeAsync 一个事务）
✅ POST /cars/{id}/images/batch

前端：
✅ cars.ts 新增 uploadImagesBatch
✅ ImageUploader 新建：
   - multiple 文件选择（<input multiple>）
   - 本地预览（URL.createObjectURL，选完立即显示）
   - 每张图独立上传状态（uploading / error）
   - 失败时显示 Retry 按钮（单张独立重试，不影响其他图）
   - 前端数量上限校验（立即提示，不发请求）

测试：
✅ FakeCarImageRepository 新增两个方法
✅ CarServiceTests 新增 2 个用例（数量超限、非车主）
✅ FakeFormFileCollection 辅助类

✅ 本地验证通过
✅ dotnet build + dotnet test 通过
```



## Step 64 · 车辆发布升级②（拖拽排序）

### 这一步做什么

批量上传解决了"一次传多张"，但新问题随之而来：封面图目前只能是"最早上传的那张"，想换封面只能删掉重传。

这一步要解决这个问题：**拖拽排序**，上传后可以拖动图片调整顺序，第一张自动成为封面。



### 为什么用拖拽而不是"上移/下移"按钮？

"上移/下移"按钮实现更简单，但对图片这种视觉化内容，拖拽更直观——用户能直接"看着"图片移到目标位置，不需要反复点按钮试探。

`@dnd-kit` 是目前 React 生态里维护最活跃、React 18+ 兼容性最好的拖拽库，相比已停止维护的 `react-beautiful-dnd` 更适合这个项目。

图片列表展示时永远是按 `CarImage.SortOrder` 排序的（`ImageGallery.tsx` 和 `CarService.MapToDetailResponse` 里都是 `OrderBy(i => i.SortOrder)`）。所以"拖拽排序"归根结底就是改写每张图片对应记录的 `SortOrder` 值，拖拽本身只是前端交互，最终都要落到这个字段上。



### 1. 后端：扩展 ICarImageRepository

排序需要两件事：验证提交上来的图片 Id 都属于这辆车（IDOR 防护，需要查询一辆车的所有图片，这个能力已经有了——`GetByCarIdAsync`，直接复用），以及一次性把整组图片的新排序值批量写回数据库（这是新能力）。

打开 `UUcars.API/Repositories/ICarImageRepository.cs`，追加一个方法：

```csharp
using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public interface ICarImageRepository
{
    ...
    // ✅ 新增：批量更新排序
    Task UpdateSortOrdersAsync(
        List<CarImage> images, CancellationToken cancellationToken = default);
}
```

打开 `UUcars.API/Repositories/EfCarImageRepository.cs`，实现新方法：

```csharp
    // ✅ 新增：批量更新排序
    // images 列表里每个对象的 SortOrder 已在 Service 层设置好新值
    // UpdateRange 把每个实体标记为 Modified，SaveChangesAsync 时生成对应 UPDATE 语句
    public async Task UpdateSortOrdersAsync(
        List<CarImage> images, CancellationToken cancellationToken = default)
    {
        _context.CarImages.UpdateRange(images);
        await _context.SaveChangesAsync(cancellationToken);
    }
```



### 2. 后端：新增 DTO

前端拖拽结束后，提交的不是"把 A 和 B 换一下"这种增量指令，而是这组图片当前应该是什么顺序的完整快照。这样后端不需要理解"移动"这个动作，只需要按提交的顺序整体覆盖写入。

新建 `UUcars.API/DTOs/Requests/CarImageReorderRequest.cs`：

```csharp
namespace UUcars.API.DTOs.Requests;

public class CarImageReorderRequest
{
// 单张图片的新的排序值
public class CarImageOrderItem
{
    public int ImageId { get; set; }
    public int SortOrder { get; set; }
}

// 排序请求：一次性提交整组图片的新顺序
public class CarImageReorderList
{
    public List<CarImageOrderItem> Items { get; set; } = [];
}
}
```



### 3. CarService 新增方法

排序的 Service 方法要先过基础权限校验（车辆存在、是车主、状态是 Draft，和批量上传一样），然后是这一步特有的**IDOR 防护**：

如果不检查请求里的 `ImageId` 是否真的属于这辆车，恶意用户可以在请求体里塞入别人车辆的图片 Id，后端如果直接信任并写入，就会把别人车辆的排序也改了——这是一次未经授权的跨资源修改。所以要先把这辆车真实存在的所有图片 Id 取出来做一个集合，请求里任何一个 Id 不在这个集合里，直接拒绝整个请求。

校验通过后：

- 才在内存里把每张图对应的 `SortOrder` 改成新值（前端指定的新数字），
- 再调新增的 `UpdateSortOrdersAsync` 统一批量写回。
- 最后排列一次（`OrderBy`），把数据按新的顺序返回

打开 `UUcars.API/Services/CarService.cs`，在 `AddImagesBatchAsync` 之后加入：

```csharp
// ✅ 新增：调整图片排序
public async Task<List<CarImageResponse>> ReorderImagesAsync(int carId,
    int currentUserId,
    CarImageReorderRequest.CarImageReorderList request,
    CancellationToken cancellationToken = default)
{
    //基础权限校验
    var car = await _carRepository.GetByIdAsync(carId, cancellationToken);
    if (car == null) throw new CarNotFoundException(carId);
    if (car.SellerId != currentUserId) throw new ForbiddenException();
    if (car.Status != CarStatus.Draft) throw new CarStatusException(car.Id, car.Status, CarStatus.Draft);

    // 取出这辆车的所有图片，验证请求里的 ImageId 都属于这辆车
    // IDOR 防护：防止用户把别人车辆的 ImageId 塞进来
    var existingImages = await _carImageRepository.GetByCarIdAsync(carId, cancellationToken);
    var existingImageIds = existingImages.Select(i => i.Id).ToList();
    foreach (var item in request.Items)
        if (!existingImageIds.Contains(item.ImageId))
            throw new CarImageNotFoundException(item.ImageId);

    // 找到图片，并改成新的排序值
    foreach (var item in request.Items)
    {
        var image = existingImages.First(i => i.Id == item.ImageId);
        image.SortOrder = item.SortOrder;
    }

    // 统一批量写回
    await _carImageRepository.UpdateSortOrdersAsync(existingImages, cancellationToken);
    _logger.LogInformation(
        "Images reordered for car {CarId} by seller {SellerId}", carId, currentUserId);

    // 把数据按新的顺序返回
    return existingImages.OrderBy(i => i.SortOrder).Select(MapToImageResponse).ToList();
}
```



### 4. CarsController 新增接口

排序请求是纯 JSON 数据（不含文件），所以用标准 `[FromBody]` 绑定，和批量上传的 `[FromForm]` 不同——这也是两者唯一的接口层面差异，其余风格（鉴权、限流）保持一致。

打开 `UUcars.API/Controllers/CarsController.cs`，在 `AddImagesBatch` 之后加入：

```csharp
// 新增排序接口
// PUT /cars/{id}/images/reorder
[HttpPut("{id:int}/images/reorder")]
[Authorize]
[EnableRateLimiting(RateLimitPolicies.Write)]
public async Task<IActionResult> ReorderImages(int id, [FromBody] CarImageReorderRequest request,
    CancellationToken cancellationToken)
{
    // 验证是否登录
    var currentUserId = _currentUserService.GetCurrentUserId();
    if (currentUserId == null) return Unauthorized(ApiResponse<object>.Fail("Invalid token."));
    // 是登录用户
    var images = await _carService.ReorderImagesAsync(
        id, currentUserId.Value, request, cancellationToken);

    return Ok(ApiResponse<List<CarImageResponse>>.Ok(images, "Images reordered successfully."));
}
```



### 5. 安装拖拽库

```bash
cd uucars-web
npm install @dnd-kit/core @dnd-kit/sortable @dnd-kit/utilities
```



### 6. 前端：扩展 cars.ts

新增排序请求的 API 函数

打开 `src/api/cars.ts`，在 `uploadImagesBatch` 之后加入：

```typescript
// ✅ 新增：调整图片排序
reorderImages: async (
  carId: number,
  items: { imageId: number; sortOrder: number }[]
): Promise<CarImage[]> => {
  const response = await apiClient.put<ApiResponse<CarImage[]>>(
    `/cars/${carId}/images/reorder`,
    { items }
  );
  return response.data.data!;
},
```



### 7. 更新 ImageUploader 组件

拖拽这个动作，从用户角度看是连续的一气呵成：按下 → 移动 → 松开。但拆到代码实现层面，要分成三个独立的阶段：

1. **感知阶段**：浏览器要能识别出"用户现在正在拖拽一个东西"，而不是普通的点击或者页面滚动。这要靠监听指针按下/移动/松开这类原生事件来实现，并且要有一个判断标准："移动了多少距离才算真的开始拖，而不是手抖或者正常点击"。
2. **追踪阶段**：拖拽进行中，要实时知道"正在拖的是哪一个元素"、"当前悬停在哪一个元素附近"。这要求每一个可能被拖拽、或者可能被"拖到它上面"的元素，都提前登记进一个名册，这样拖拽过程中才能拿当前指针位置去比对，算出离哪个元素最近。
3. **结算阶段**：松手那一刻，要根据"最初拖的是谁"和"最后停在哪"这两个信息，算出一份新的排列顺序，再把这份新顺序应用到界面（视觉更新）、以及提交给后端（持久化）。

#### 7.1 新增一个本地的 `localImages` 状态

拖拽这个交互要求"手一松开，图片立刻跳到新位置"，不能等后端接口返回了才更新界面（那样会有明显卡顿）。`images` 是父组件传入的 prop，当前直接用于渲染，子组件不能直接修改它。

```tsx
{images.length > 0 && (
  <div className="flex flex-wrap gap-3">
    {images.map((image) => (
      <div key={image.id} className="relative">
        <img src={image.imageUrl} alt="Car" className="h-24 w-24 rounded-lg object-cover" />
        <button onClick={() => deleteMutation.mutate(image.id)} ...>×</button>
      </div>
    ))}
  </div>
)}
```

所以需要拷贝一份到本地 state，拖拽时先改这份本地拷贝，界面立刻响应（乐观更新）；而接口调用是异步在后台进行的。

```tsx
export default function ImageUploader({ carId, images }: ImageUploaderProps) {
  // 已上传的图片顺序（本地副本，拖拽时先在本地更新，再异步调接口）
  const [localImages, setLocalImages] = useState(images);

  // images prop 变化时（比如上传成功后 invalidateQueries 触发重新拉取），
  // 同步更新本地已上传图片列表
  if (images !== localImages && images.length !== localImages.length) {
    setLocalImages(images);
  }

  // pendingFiles：本次选中、还没成功上传完的文件列表
  // 每一项都有自己的 status，互不影响
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  ...
}
```

`handleFileChange` 里原来用 `images.length` 判断数量上限的地方，也要跟着改成 `localImages.length`——因为现在真正展示给用户的、代表"当前有几张图"的数据来源是 `localImages`，不是 `images`：

```tsx

export default function ImageUploader({ carId, images }: ImageUploaderProps) {
  // 已上传的图片顺序（本地副本，拖拽时先在本地更新，再异步调接口）
  const [localImages, setLocalImages] = useState(images);

  // images prop 变化时（比如上传成功后 invalidateQueries 触发重新拉取），
  // 同步更新本地已上传图片列表
  if (images !== localImages && images.length !== localImages.length) {
    setLocalImages(images);
  }

  ...

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    ...

    // 数量上限：已有图片数 + 正在处理的数 + 这次新选的数，超过上限就拒绝，不发任何请求
    const totalAfter = localImages.length + pendingFiles.length + fileArray.length;
    if (totalAfter > MAX_IMAGES) {
      toast.error(
        `A car can have at most ${MAX_IMAGES} images. ` +
          `Currently has ${localImages.length + pendingFiles.length}, ` +
          `you selected ${fileArray.length}.`
      );
      if (inputRef.current) inputRef.current.value = "";
      return;
    }

    ...
  };

    ...
}
```

#### 7.2 实现拖拽

拖拽这个手势不是靠一个简单的 `onChange` 就能捕获的，浏览器原生 DOM 也不知道"图片能拖到哪"。这一步只解决"怎么让 dnd-kit 感知到用户正在拖一个东西、拖到哪了"——这一层能力全部来自 `@dnd-kit/core`，跟"排序"这个业务概念还没有关系（`@dnd-kit/core` 单独拿出来，也能用来实现"拖进垃圾桶删除"这类跟排序无关的场景）。

##### 1. 拖拽感知容器

`dnd-kit` 提供了容器 `DndContext`，使用它包裹需要拖动的区域，就能监听指针事件并维护"现在正在拖谁"等状态。

```tsx
import { DndContext } from "@dnd-kit/core";

export default function ImageUploader({ carId, images }: ImageUploaderProps) {
  const [localImages, setLocalImages] = useState(images);
  if (images !== localImages && images.length !== localImages.length) {
    setLocalImages(images);
  }

  ...

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    ...
  };

    ...

    {/* 已上传的图片列表：可拖拽排序 */}
    {localImages.length > 0 && (
      <DndContext sensors={sensors} collisionDetection={closestCenter}>
          <div className="flex flex-wrap gap-3">
            {images.map((image) => (
              <div key={image.id} className="relative">
                <img
                  src={image.imageUrl}
                  alt="Car"
                  className="h-24 w-24 rounded-lg object-cover"
                />
                {/* 删除按钮 */}
                <button
                  onClick={() => deleteMutation.mutate(image.id)}
                  disabled={deleteMutation.isPending}
                  className="absolute -right-2 -top-2 flex h-5 w-5
                             items-center justify-center rounded-full
                             bg-red-500 text-xs text-white
                             hover:bg-red-600"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
      </DndContext>
)}
}
```

##### 2. 传感器

使用感知容器包裹之后，多大的移动幅度才算真的开始拖？

如果什么都不设置，`DndContext` 会对任何一点点指针位移都很敏感——用户想点卡片上的删除按钮，手指按下去哪怕只抖了 1px，也可能被误判成"在拖拽"，删除按钮的点击事件就触发不了了。

因此，需要一个"传感器"去解读原始的指针事件，并且设一个位移阈值，超过这个阈值才算真的开始拖。

`dnd-kit`提供了很多传感器， 比如`PointerSensor`。 这个传感器`PointerSensor` 同时兼容鼠标和触摸屏，不需要分别处理 mouse 和 touch 事件；

同时，`dnd-kit`提供了设置传感器参数的hook - useSensor, 可以对单个传感器设置阈值。并且，考虑到不止有一个传感器的情况，`dnd-kit`提供了另外一个hook - useSensors， 可以把配置好的传感器组合成一个列表：

```tsx
import { PointerSensor, useSensor, useSensors } from "@dnd-kit/core";

const sensors = useSensors(
  useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
);
```

将组合后的传感器组交给 `DndContext`：

```tsx
<DndContext sensors={sensors}>
  {/* 可拖拽的内容 ... */}
</DndContext>
```

##### 3. 拖拽过程中，要判断"当前离哪个元素最近"

拖拽进行中，指针的位置很难精确对齐到某个元素的边界，`DndContext` 需要一个算法去判断"你现在算是悬停在哪个元素上方"，这样才能实时知道该跟谁比较、要不要让位。

`closestCenter` 是最常用的一种碰撞检测算法：比较各元素中心点到指针的距离，找最近的那个。

```tsx
import { PointerSensor, useSensor, useSensors, closestCenter } from "@dnd-kit/core";
```

注入容器使用

```tsx
<DndContext sensors={sensors} collisionDetection={closestCenter}>
  {/* 可拖拽的内容 ... */}
</DndContext>
```

##### 4. 拖拽完成后事件触发

用户松开手，这个拖拽动作就结束了，此时应触发拖拽完成事件，进行排序等后续操作。

`DndContext` 容器组件定义了 `onDragEnd` prop，用来挂载拖拽完成后执行的动作。

```tsx
<DndContext
  sensors={sensors}
  collisionDetection={closestCenter}
  onDragEnd={() => {
     console.log("拖拽完成执行的内容");
  }}
>
  {/* 可拖拽的内容 ... */}
</DndContext>
```

#### 7.3 实现排序

第二步做完，dnd-kit 已经能感知"东西被拖动了"，但完全不知道这组元素之间有先后顺序、拖动时其他元素该不该让位。这一步要把"排序"这个业务概念接进来——这一层能力全部来自 `@dnd-kit/sortable`，建立在第二步搭好的感知能力之上。

##### 1. 排序感知容器

`DndContext` 只关心"拖拽本身"，不关心"这组元素的顺序该怎么变"。要让 dnd-kit 知道这一层业务含义，需要在 `DndContext` 内部再包一层专门处理排序的容器。

`dnd-kit`库的另外一个包提供了这个容器 `SortableContext`

```tsx
import { SortableContext } from "@dnd-kit/sortable";
```

这个容器组件定义了一个prop属性 - `items`, 用来记录参与排序元素的id。

```tsx
<DndContext sensors={sensors} collisionDetection={closestCenter}>
  <SortableContext items={localImages.map((img) => img.id)}>
    {/* 这组要互相排序的元素 */}
  </SortableContext>
</DndContext>
```

`items` 期望的类型，dnd-kit 内部定义大概是这样（简化理解）：

```ts
items: (string | number)[]
```

`items` 这个 prop 本身不会自动提取 id，它只是"等着接收一个数组"，具体这个数组的内容是什么、怎么算出来的，完全是调用方的责任。 如比上面实例中我们自己通过 map 方法映射进去。

##### 2. 排序时的让位方式

排序时要让排序容器`SortableContext`知道"其他元素该按什么方式挪动"， 网格布局和纵向单列列表的让位方式是不一样的。

`sortable`包提供了不同的让位方式:

- rectSortingStrategy - 适合横向换行排列的网格布局
- verticalListSortingStrategy - 适合纵向单列列表

排序容器`SortableContext`的另外一个prop属性 - `strategy`用来设置攘外方式

```tsx
import { rectSortingStrategy } from "@dnd-kit/sortable";

<DndContext sensors={sensors} collisionDetection={closestCenter}>
  <SortableContext
      items={localImages.map((img) => img.id)}
      strategy={rectSortingStrategy}
  >
    {/* 这组要互相排序的元素 */}
  </SortableContext>
</DndContext>
```

##### 3. 登记成"可排序项"

`SortableContext` 只是知道"这组元素的 id 列表"，具体到每一个方块，还需要各自向它登记"我是这组里的第几个"，并且拿到"我现在该往哪挪、挪了多少"这些信息。

`dnd-kit/sortable`包提供了专门的hook - `useSortable`来实现这个登记动作。

```tsx
import { useSortable } from "@dnd-kit/sortable";

const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
  useSortable({ id: image.id });
```

调用时传入这个元素自己的 id，会返回一组东西：`attributes`/`listeners`（要绑定到某个具体 DOM 元素上，这个元素才会响应拖拽手势）、`setNodeRef`（绑定到根 DOM 节点，dnd-kit 靠它计算真实位置）、`transform`/`transition`（这个元素当前该产生的位移和过渡动画）、`isDragging`（这个元素是不是正被拖拽的那一个）。

`useSortable` 是个 Hook，Hook 只能在组件顶层调用，不能写在 `.map()` 回调里。原来图片方块是内联写在 `.map()` 里的普通 `<div>`，没法直接在里面调用 `useSortable`

```tsx
{/* 已上传的图片列表：可拖拽排序 */}
  {localImages.length > 0 && (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={() => {
        console.log("拖拽完成执行的内容");
      }}
    >
      <SortableContext
        items={localImages.map((image) => image.id)}
        strategy={rectSortingStrategy}
      >
        <div className="flex flex-wrap gap-3">
          {localImages.map((image) => (
            <div key={image.id} className="relative">
              <img
                src={image.imageUrl}
                alt="Car"
                className="h-24 w-24 rounded-lg object-cover"
              />
              {/* 删除按钮 */}
              <button
                onClick={() => deleteMutation.mutate(image.id)}
                disabled={deleteMutation.isPending}
                className="absolute -right-2 -top-2 flex h-5 w-5
                       items-center justify-center rounded-full
                       bg-red-500 text-xs text-white
                       hover:bg-red-600"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      </SortableContext>
    </DndContext>
  )}
```

所以图片方块必须拆成一个独立组件，`.map()` 里改成调用这个组件（每次调用组件本身就是一次独立的 Hook 调用上下文，这样是合规的）

```tsx
{/* 已上传的图片列表：可拖拽排序 */}
{localImages.length > 0 && (
  <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={() => {
        console.log("拖拽完成执行的内容");
      }}
    >
    <SortableContext
      items={localImages.map((img) => img.id)}
      strategy={rectSortingStrategy}
    >
      <div className="flex flex-wrap gap-3">
        {localImages.map((image) => (
          <SortableImageItem
            key={image.id}
            image={image}
            onDelete={() => deleteMutation.mutate(image.id)}
            isDeleting={
              deleteMutation.isPending &&
              deleteMutation.variables === image.id
            }
          />
        ))}
      </div>
    </SortableContext>
  </DndContext>
)}
```

改造成独立的组件`SortableImageItem`

```tsx
import type { CarImage } from "@/types";

interface SortableImageItemProps {
  image: CarImage;
  onDelete: () => void;
  isDeleting: boolean;
}
/* -- 已上传图片：可拖拽排序的单个图片项 - */
function SortableImageItem({
  image,
  onDelete,
  isDeleting,
}: SortableImageItemProps) {
  return (
    <div key={image.id} className="relative">
      <img
        src={image.imageUrl}
        alt="Car"
        className="h-24 w-24 rounded-lg object-cover"
      />
      {/* 删除按钮 */}
      <button
        onClick={onDelete}
        disabled={isDeleting}
        className="absolute -right-2 -top-2 flex h-5 w-5
                           items-center justify-center rounded-full
                           bg-red-500 text-xs text-white
                           hover:bg-red-600"
      >
        ×
      </button>
    </div>
  );
}

export default SortableImageItem;

```

使用`useSortable` hook

```tsx
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

/* -- 已上传图片：可拖拽排序的单个图片项 - */
function SortableImageItem({
  image,
  onDelete,
  isDeleting,
}: SortableImageItemProps) {

  // useSortable 把这个元素注册为可排序项
  // attributes/listeners 只绑定到拖拽手柄，不绑定整个卡片
  // 原因：整个卡片都能拖拽时，"点删除"和"开始拖拽"会冲突，浏览器无法区分意图
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: image.id });

  return (
    <div
      ref={setNodeRef}
      className="relative"
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
     ...

    </div>
  );
}

```

新增一个拖拽按钮， 独立于卡片，避免和删除按钮抢事件。`attributes`/`listeners` 只绑在拖拽手柄这个小按钮上，不绑在整张卡片——如果整张卡片都能触发拖拽，浏览器没法区分用户"点删除"和"开始拖动"这两个意图，两边的事件监听会冲突。

```tsx
...
/* -- 已上传图片：可拖拽排序的单个图片项 - */
function SortableImageItem({
  image,
  onDelete,
  isDeleting,
}: SortableImageItemProps) {
  ...
  return (
    <div
      ref={setNodeRef}
      className="relative"
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
      <img
        src={image.imageUrl}
        alt="Car"
        className="h-24 w-24 rounded-lg object-cover"
      />

      {/* 删除按钮 */}
          ...

      {/* 拖拽手柄：独立于卡片，避免和删除按钮抢事件 */}
      <button
        {...attributes}
        {...listeners}
        type="button"
        aria-label="Drag to reorder"
        className="absolute bottom-1 right-1 flex h-5 w-5 cursor-grab
                   items-center justify-center rounded bg-black/50 text-white
                   active:cursor-grabbing"
      >
        <GripVertical className="h-3 w-3" />
      </button>
    </div>
  );
}

```

实际效果是：**图片已经能被拖起来，拖动过程中其他图片会让位，视觉上完全正常**。但松手之后，图片会弹回原来的位置

#### 7.4 更新界面，同步后端

##### 1. 在本地把新顺序算出来、立刻更新界面

上一步遗留的问题是：能拖，但松手不生效。要解决它，需要两件事一起做：

- 告诉 `DndContext`，松手时该调用哪个函数

    这靠 `DndContext` 自己定义的 `onDragEnd` 这个 prop；这里的 `onDragEnd` 跟 `<button onClick={...}>` 里的 `onClick` 是同一类东西，是组件自己定义的。

- 这个函数具体要做什么

    dnd-kit 会在松手时自动带着"谁被拖了、松在哪个位置上方"（`active`/`over`）调用它，函数要根据这两个信息算出新的排列顺序，并立刻反映到界面上（乐观更新），还不涉及后端，只是在做"本地视觉响应"这件事。

先把上一步已经搭好的 `DndContext` 上的`onDragEnd`传入事件处理函数

```tsx
<DndContext
  sensors={sensors}
  collisionDetection={closestCenter}
  onDragEnd={handleDragEnd}
>
```

`@dnd-kit/core` 提供了这个`handleDragEnd`需要的参数(event)的参数类型（`DragEndEvent`），直接导入使用，不然 `event.active`、`event.over` 这些字段写代码时没有提示，容易拼错字段名：

```tsx
import { type DragEndEvent } from "@dnd-kit/core";
```

完善拖拽事件处理函数的逻辑

```tsx
/* ----- 拖拽结束：算出新顺序，本地立刻更新，异步提交后端 ---- */
const handleDragEnd = (event: DragEndEvent) => {
  const { active, over } = event;
  if (!over || active.id === over.id) return;

  const oldIndex = localImages.findIndex((img) => img.id === active.id);
  const newIndex = localImages.findIndex((img) => img.id === over.id);

  // 立即更新本地顺序（视觉立即响应，不等接口返回）
  const reordered = arrayMove(localImages, oldIndex, newIndex);
  setLocalImages(reordered);

  // 下一步会在这里补上：把 reordered 转成后端要的格式，提交给 reorderMutation
};
```

`arrayMove` 是 dnd-kit 提供的一个纯数组工具函数，接收数组和两个下标，返回一个把元素从旧位置挪到新位置后的新数组，这一步完全在浏览器内存里完成，跟服务器没有关系。

`!over` 表示松手时没有停在任何一个可排序项上方（比如拖到了容器外面），`active.id === over.id` 表示压根没有移动位置，这两种情况都不需要做任何事，直接 `return`。

新增排序 mutation

```tsx
/* ----- 排序 mutation ---- */
const reorderMutation = useMutation({
  mutationFn: (items: { imageId: number; sortOrder: number }[]) =>
    carsApi.reorderImages(carId, items),
  onError: (error) => {
    // 排序失败：提示用户，并让 invalidateQueries 重新拉取后端真实顺序
    // （后端没写入成功，拉回来的就是拖拽之前的顺序，界面自动"弹回"）
    toast.error(error.message);
    queryClient.invalidateQueries({ queryKey: ["car", carId] });
  },
});
```

拖拽事件处理函数中补全后端同步逻辑

```tsx
/* ----- 拖拽结束：算出新顺序，本地立刻更新，异步提交后端 ---- */
const handleDragEnd = (event: DragEndEvent) => {
  const { active, over } = event;
  if (!over || active.id === over.id) return;

  const oldIndex = localImages.findIndex((img) => img.id === active.id);
  const newIndex = localImages.findIndex((img) => img.id === over.id);

  // 立即更新本地顺序（视觉立即响应，不等接口返回）
  const reordered = arrayMove(localImages, oldIndex, newIndex);
  setLocalImages(reordered);

  // 按新顺序生成 SortOrder，异步提交后端
  const items = reordered.map((img, index) => ({
    imageId: img.id,
    sortOrder: index,
  }));
  reorderMutation.mutate(items);
};
```

完整代码如下：

```tsx
import { carsApi } from "@/api";
import type { CarImage } from "@/types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "./ui/button";
import { RotateCcw, AlertCircle } from "lucide-react";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable";
import SortableImageItem from "./SortableImageItem";

interface ImageUploaderProps {
  carId: number;
  images: CarImage[];
}

const MAX_IMAGES = 10;

// 每个待上传文件自己的状态
// 一个文件对应数组里的一项，互相独立，不会互相影响
interface PendingFile {
  id: string; // 临时 id，用来在数组里定位到这一项，React key 也用它
  file: File;
  previewUrl: string;
  status: "uploading" | "error";
  error?: string;
}

export default function ImageUploader({ carId, images }: ImageUploaderProps) {
  // 已上传的图片顺序（本地副本，拖拽时先在本地更新，再异步调接口）
  const [localImages, setLocalImages] = useState(images);

  // images prop 变化时（比如上传成功后 invalidateQueries 触发重新拉取），
  // 同步更新本地已上传图片列表
  if (images !== localImages && images.length !== localImages.length) {
    setLocalImages(images);
  }

  // pendingFiles：本次选中、还没成功上传完的文件列表
  // 每一项都有自己的 status，互不影响
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);

  const queryClient = useQueryClient();
  // useRef 拿到 input 元素的引用，点击按钮时触发文件选择
  const inputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    // FileList 转成真正的数组，才能用 map 之类的数组方法
    const fileArray = Array.from(files);

    // 数量上限：已有图片数 + 正在处理的数 + 这次新选的数，超过上限就拒绝，不发任何请求
    const totalAfter =
      localImages.length + pendingFiles.length + fileArray.length;
    if (totalAfter > MAX_IMAGES) {
      toast.error(
        `A car can have at most ${MAX_IMAGES} images. ` +
          `Currently has ${localImages.length + pendingFiles.length}, ` +
          `you selected ${fileArray.length}.`,
      );
      if (inputRef.current) inputRef.current.value = "";
      return;
    }

    // 每个文件包装成一个 PendingFile：各自生成本地预览、状态先标记为 uploading
    const newPendingFiles: PendingFile[] = fileArray.map((file) => ({
      id: `pending-${Date.now()}-${Math.random()}`,
      file,
      previewUrl: URL.createObjectURL(file),
      status: "uploading",
    }));

    setPendingFiles((prev) => [...prev, ...newPendingFiles]);

    // 选完立即各自开始上传，不需要再手动点确认
    newPendingFiles.forEach((p) => uploadSingleFile(p.id, p.file));

    if (inputRef.current) inputRef.current.value = "";
  };

  /* ----- 上传单个文件（普通函数，不用 useMutation/useCallback） ---- */
  // 每次调用只负责这一个文件，成功了把它从 pendingFiles 里移除，
  // 失败了只把这一项标记成 error，不影响列表里其他文件
  const uploadSingleFile = async (pendingId: string, file: File) => {
    try {
      await carsApi.uploadImagesBatch(carId, [file]);

      // 上传成功：从 pendingFiles 里移除这一项，并释放它的预览 URL（避免内存泄漏）
      setPendingFiles((prev) => {
        const target = prev.find((p) => p.id === pendingId);
        if (target) URL.revokeObjectURL(target.previewUrl);
        return prev.filter((p) => p.id !== pendingId);
      });

      // 让车辆详情缓存失效，图片列表会刷新
      queryClient.invalidateQueries({ queryKey: ["car", carId] });
    } catch (error) {
      // 上传失败：只把这一项标记为 error，其他文件的状态不受影响
      const message = error instanceof Error ? error.message : "Upload failed";
      setPendingFiles((prev) =>
        prev.map((p) =>
          p.id === pendingId ? { ...p, status: "error", error: message } : p,
        ),
      );
    }
  };

  /* ----- 删除 mutation ---- */
  const deleteMutation = useMutation({
    mutationFn: (imageId: number) => carsApi.deleteImage(carId, imageId),
    onSuccess: () => {
      toast.success("Image deleted.");
      queryClient.invalidateQueries({ queryKey: ["car", carId] });
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  /* ----- 排序 mutation ---- */
  const reorderMutation = useMutation({
    mutationFn: (items: { imageId: number; sortOrder: number }[]) =>
      carsApi.reorderImages(carId, items),
    onError: (error) => {
      // 排序失败：提示用户，并让 invalidateQueries 重新拉取后端真实顺序
      // （后端没写入成功，拉回来的就是拖拽之前的顺序，界面自动"弹回"）
      toast.error(error.message);
      queryClient.invalidateQueries({ queryKey: ["car", carId] });
    },
  });

  /* ----- 拖拽传感器 ---- */
  // PointerSensor 同时支持鼠标和触摸操作
  // activationConstraint：8px 拖动阈值，避免普通点击（比如点删除按钮）被误判成拖拽
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
  );

  /* ----- 拖拽结束：算出新顺序，本地立刻更新，异步提交后端 ---- */
  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = localImages.findIndex((img) => img.id === active.id);
    const newIndex = localImages.findIndex((img) => img.id === over.id);

    // 立即更新本地顺序（视觉立即响应，不等接口返回）
    const reordered = arrayMove(localImages, oldIndex, newIndex);
    setLocalImages(reordered);

    // 按新顺序生成 SortOrder，异步提交后端
    const items = reordered.map((img, index) => ({
      imageId: img.id,
      sortOrder: index,
    }));
    reorderMutation.mutate(items);
  };

  return (
    <div className="space-y-4">
      <h2 className="font-semibold">Images</h2>

      {/* 已上传的图片列表：可拖拽排序 */}
      {localImages.length > 0 && (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={handleDragEnd}
        >
          <SortableContext
            items={localImages.map((img) => img.id)}
            strategy={rectSortingStrategy}
          >
            <div className="flex flex-wrap gap-3">
              {localImages.map((image) => (
                <SortableImageItem
                  key={image.id}
                  image={image}
                  onDelete={() => deleteMutation.mutate(image.id)}
                  isDeleting={
                    deleteMutation.isPending &&
                    deleteMutation.variables === image.id
                  }
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      )}

      {/* 待上传文件：每一项独立显示上传中或失败重试，互不影响 */}
      {pendingFiles.length > 0 && (
        <div className="flex flex-wrap gap-3">
          {pendingFiles.map((pending) => (
            <div key={pending.id} className="relative">
              <img
                src={pending.previewUrl}
                alt="Preview"
                className="h-24 w-24 rounded-lg object-cover"
              />

              {/* 上传中：遮罩提示 */}
              {pending.status === "uploading" && (
                <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/40">
                  <span className="text-xs font-medium text-white">
                    Uploading...
                  </span>
                </div>
              )}

              {/* 上传失败：这一项单独显示重试按钮，不影响其他项 */}
              {pending.status === "error" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-lg bg-black/60">
                  <AlertCircle className="h-4 w-4 text-red-400" />
                  <button
                    type="button"
                    onClick={() => uploadSingleFile(pending.id, pending.file)}
                    className="flex items-center gap-0.5 text-[10px] font-medium text-white hover:text-red-300"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    Retry
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 选择新图片 */}
      <div className="space-y-3">
        {/* 隐藏的原生文件选择 input，multiple 允许一次选多个文件 */}
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          className="hidden"
          onChange={handleFileChange}
        />

        {/* 点击这个按钮触发文件选择 */}
        <Button
          type="button"
          variant="outline"
          onClick={() => inputRef.current?.click()}
        >
          Add Images
        </Button>

        <p className="text-xs text-gray-500">
          JPEG, PNG or WebP · Max 5 MB per image · Up to {MAX_IMAGES} images
          total
        </p>
      </div>
    </div>
  );
}

```



### 8. 测试：补全 FakeCarImageRepository

`ICarImageRepository` 新增了 `UpdateSortOrdersAsync`，`FakeCarImageRepository` 要同步实现：

```csharp
    // ✅ 新增
    // _store 存的是对象引用，Service 层修改了 image.SortOrder 后这里已自动同步
    // 显式赋值一次是为了和真实 EfCarImageRepository 的调用约定保持一致
    public Task UpdateSortOrdersAsync(
        List<CarImage> images, CancellationToken cancellationToken = default)
    {
        foreach (var image in images)
            _store[image.Id] = image;
        return Task.CompletedTask;
    }
```



### 9. 测试：后端单元测试

排序阶段核心逻辑是"正确应用新顺序"和"IDOR 防护"，对应两个测试。

打开 `UUcars.Tests/Services/CarServiceTests.cs`，追加：

```csharp
// ===== 图片排序（Step 64② 新增）=====

[Fact]
public async Task ReorderImagesAsync_WithValidImages_ShouldUpdateSortOrder()
{
    var repo = new FakeCarRepository();
    var imageRepo = new FakeCarImageRepository();
    repo.Seed(new Car { Id = 1, SellerId = 10, Status = CarStatus.Draft });

    var image1 = new CarImage { CarId = 1, SortOrder = 0 };
    var image2 = new CarImage { CarId = 1, SortOrder = 1 };
    imageRepo.Seed(image1);
    imageRepo.Seed(image2);

    var service = CreateService(repo, imageRepo);

    // 交换两张图的顺序
    var request = new CarImageReorderRequest
    {
        Items =
        [
            new CarImageOrderItem { ImageId = image1.Id, SortOrder = 1 },
            new CarImageOrderItem { ImageId = image2.Id, SortOrder = 0 }
        ]
    };

    var result = await service.ReorderImagesAsync(1, 10, request);

    // image2 现在应该排第一
    Assert.Equal(image2.Id, result[0].Id);
    Assert.Equal(image1.Id, result[1].Id);
}

[Fact]
public async Task ReorderImagesAsync_WithImageIdNotBelongingToCar_ShouldThrowCarImageNotFoundException()
{
    var repo = new FakeCarRepository();
    var imageRepo = new FakeCarImageRepository();
    repo.Seed(new Car { Id = 1, SellerId = 10, Status = CarStatus.Draft });
    imageRepo.Seed(new CarImage { CarId = 1, SortOrder = 0 });
    var service = CreateService(repo, imageRepo);

    // 999 不属于这辆车
    var request = new CarImageReorderRequest
    {
        Items = [new CarImageOrderItem { ImageId = 999, SortOrder = 0 }]
    };

    await Assert.ThrowsAsync<CarImageNotFoundException>(
        () => service.ReorderImagesAsync(1, 10, request));
}
```



### 10. 本地验证

#### 10.1 验证拖拽排序

1. 把第三张图拖到第一位
2. 视图立即响应
3. 刷新页面，确认顺序已经持久化

#### 10.2 验证 IDOR 防护

用 Scalar 构造排序请求，`items` 里放不属于这辆车的 `imageId`， 应该收到 404，不会意外修改其他图片。



### 11. 编译和测试

```bash
dotnet build
dotnet test
```

新增 2 个测试用例（加上阶段①的 2 个，共 4 个），预期全部通过。



### Step 64② 完成状态

```
后端：
✅ ICarImageRepository 新增 UpdateSortOrdersAsync
✅ EfCarImageRepository 实现新方法
✅ CarImageReorderRequest / CarImageOrderItem DTO
✅ CarService.ReorderImagesAsync
   - IDOR 防护（验证 ImageId 归属当前车辆）
   - 批量更新 SortOrder
✅ PUT /cars/{id}/images/reorder

前端：
✅ @dnd-kit/core + @dnd-kit/sortable + @dnd-kit/utilities 安装
✅ cars.ts 新增 reorderImages
✅ ImageUploader 扩展：
   - 拖拽排序（视图立即响应，接口异步同步）
   - 独立拖拽手柄（避免和删除按钮冲突）
   - 排序失败时自动回退到服务端真实顺序

测试：
✅ FakeCarImageRepository 补齐 UpdateSortOrdersAsync
✅ CarServiceTests 新增 2 个用例（排序正确、IDOR 防护）

✅ 本地验证通过
✅ dotnet build + dotnet test 通过
```



### Git 提交

```bash
git add .
git commit -m "feat: batch image upload with preview, progress, retry and drag-drop reorder"
git push origin feature/v3-image-upload

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-image-upload \
  -m "merge: feature/v3-image-upload into develop"
git push origin develop

# 删除功能分支
git branch -d feature/v3-image-upload
git push origin --delete feature/v3-image-upload
```



## Step 65 · 草稿自动保存 + ErrorBoundary

### 这一步做什么

Step 64 解决了图片上传体验。这一步继续完善车辆发布流程里的另外2个问题：

1. 填写表单途中意外关闭页面，内容全部丢失，没有本地草稿备份
2. 任何页面组件崩溃都会导致整页白屏，用户完全不知道发生了什么



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-draft-autosave-errorboundary
git push -u origin feature/v3-draft-autosave-errorboundary
```



### 2. 草稿如何本地备份？

卖家花了几分钟写好车辆信息，不小心关掉标签页，导致内容全部丢失，没有任何恢复方式。

解决方案：用 `localStorage` 做本地草稿自动保存，下次进入页面时提示恢复。总体的思路是：

1. 内容变化时，自动写入 localStorage
2. 进入页面时，检测有没有未保存的草稿
3. 提交成功后，清除草稿

RHF（react-hook-form） 的 `useForm`hook 提供了`watch(callback)` 方法可以订阅表单值的变化， 并可以把值通过callback回传出来，自行处理：

```tsx
// 用来订阅表单所有字段的变化
const {watch } = useForm<T>({});

useEffect(() => {
    const subscription = watch(
      // 自定义的回调函数，用来处理变化后的表单数据
     // 每次任何字段变化都会触发，values 是所有字段的当前值
      (values) => {
        console.log(values);
        localStorage.setItem("draftKey", JSON.stringify(values));
      },
    );
    return () => subscription.unsubscribe();
  }, [watch]);
```

这样每次按键都写一次表单数据到 `localStorage`里，但是过于频繁。使用**Debounce（防抖）** 解决这个问题：用户停止输入 2 秒后才真正写入：

```bash
用户按键 → 重置计时器（2秒）
  → 2秒内又按键 → 重置计时器
  → 2秒内无操作 → 计时器到期 → 执行写入 localStorage
```

```tsx
// 内容变化时：2 秒 debounce 自动保存
const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

useEffect(() => {2
  const subscription = watch((values) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      console.log(values);
      localStorage.setItem("draftKey", JSON.stringify(values));
    }, 2000);
  });
  return () => {
    subscription.unsubscribe();
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  };
}, [watch, draftKey]);
```



### 3. 本地草稿的检查和数据回填

用户重新打开发布页面（或者刷新页面），如果 `localStorage` 里存着上一次没提交完的内容，应该提示"要不要恢复"，而不是默默丢弃或者默默覆盖。

RHF 的`useForm` 提供一个方法`reset(values)`， 能把数据**重新填回表单**，即调用后表单会用传入的值重新渲染所有字段

```tsx
// 用来给表单所有字段的reset数据
const {reset } = useForm<T>({});

 useEffect(() => {
    const savedValues = localStorage.getItem("draftKey")!;
    const parsedValues = JSON.parse(savedValues) as CarFormValues;
    reset(parsedValues);
  }, [reset]);
```



### 4. 更新 CarForm：加入草稿自动保存

`CarForm` 同时被 `CreateCarPage`（发布新车）和 `EditCarPage`（编辑已有车）使用， 需要用不同的 key 存草稿（避免两个场景互相覆盖），所以新增一个 `draftKey` prop。

```tsx
// 改之后
interface CarFormProps {
  defaultValues?: CarFormValues;
  onSubmit: (values: CarFormValues) => Promise<void>;
  isSubmitting: boolean;
  submitLabel: string;
  // ✅ 新增：由调用方传入，格式如 "car-draft-new" 或 "car-draft-5"
  draftKey: string;
}
```

#### 4.1 保存草稿

解构出 `watch`方法，把表单数据写入`localStorage`, 并使用定时器实现防抖

```tsx
...
export default function CarForm({
  defaultValues,
  onSubmit,
  isSubmitting,
  submitLabel,
  draftKey,
}: CarFormProps) {

  const {
    register,
    handleSubmit,
    // 用来订阅表单所有字段的变化
    watch,
    formState: { errors },
  } = useForm<CarFormValues>({
    resolver: zodResolver(carSchema),
    defaultValues,
  });

  /* -- 保存草稿 -- */
  // 内容变化时：2 秒 debounce 自动保存
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const subscription = watch((values) => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        localStorage.setItem(draftKey, JSON.stringify(values));
      }, 2000);
    });
    return () => {
      subscription.unsubscribe();
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [watch, draftKey]);

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      ...
    </form>
  );
}

```

#### 4.2 检查本地草稿，回填表单

解构出 `reset`方法， 检查本地草稿并回填表单数据：这个检测逻辑只应该在组件**第一次挂载**时跑一次，不能每次重新渲染都弹一次提示。用一个 `useRef` 做"是否已经检查过"的标记，比用 `useState` 更合适，因为这个标记本身不需要触发重新渲染，只是一个纯粹的"跑没跑过"的flag

```tsx
...
export default function CarForm({
  defaultValues,
  onSubmit,
  isSubmitting,
  submitLabel,
  draftKey,
}: CarFormProps) {

  const {
    register,
    handleSubmit,
    // 用来订阅表单所有字段的变化
    watch,
    // 用于把恢复的草稿数据重新填回表单
    reset,
    formState: { errors },
  } = useForm<CarFormValues>({
    resolver: zodResolver(carSchema),
    defaultValues,
  });

  /* -- 保存草稿 -- */
  ...

  /* - 草稿数据回填 - */
  // 进入页面时：检查是否有未保存的草稿
  const draftRestoredRef = useRef(false);

  useEffect(() => {
    if (draftRestoredRef.current) return; // 只在初次渲染时执行一次
    draftRestoredRef.current = true;

    const saved = localStorage.getItem(draftKey);
    if (!saved) return;

    try {
      const parsed = JSON.parse(saved) as CarFormValues;
      // setTimeout(300ms)：等 Toaster 完成挂载再调用 toast()，
      // 否则组件刚挂载时 Toaster 可能还没准备好，Toast 不会显示
      setTimeout(() => {
        toast("Unsaved draft found.", {
          description: "Do you want to restore your previous draft?",
          action: {
            label: "Restore",
            onClick: () => {
              reset(parsed);
              toast.success("Draft restored.");
            },
          },
          cancel: {
            label: "Discard",
            onClick: () => localStorage.removeItem(draftKey),
          },
          duration: 10000, // 给用户足够时间决定
        });
      }, 300);
    } catch {
      // JSON 解析失败（数据损坏），静默清除
      localStorage.removeItem(draftKey);
    }
  }, [draftKey, reset]);


  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      ...
    </form>
  );
}

```

#### 4.3 提交成功后，清除草稿

如果用户已经成功提交了表单，`localStorage` 里那份草稿就变成了"过时数据"。下次用户再打开这个页面（比如又想新建一辆车），不应该被提示"要不要恢复"一份其实早就已经提交过的内容。

提交完成后，需要立即手动清除草稿。新建提交成功后的处理函数 `handleFormSubmit`，包装之前的事件函数 `onSubmit`。

```tsx
const handleFormSubmit = async (values: CarFormValues) => {
   //提交表单数据
  await onSubmit(values);
  // 手动清除草稿
  localStorage.removeItem(draftKey);
};
```

`form` 标签上的提交处理函数换成这个包装过的版本：

```tsx
// 改之前
<form onSubmit={handleSubmit(onSubmit)} className="space-y-4">

// 改之后
<form onSubmit={handleSubmit(handleFormSubmit)} className="space-y-4">
```



### 5. 更新 CreateCarPage 和 EditCarPage：传入 draftKey

`CarForm` 新增了必传 prop `draftKey`，两个调用方需要同步更新。

打开 `src/pages/CreateCarPage.tsx`，找到 `<CarForm>`，加入 `draftKey`：

```tsx
<CarForm
  onSubmit={handleSubmit}
  isSubmitting={createMutation.isPending}
  submitLabel="Create Draft"
  draftKey="car-draft-new"  // ✅ 新增
/>
```

打开 `src/pages/EditCarPage.tsx`，找到 `<CarForm>`，加入 `draftKey`：

```tsx
<CarForm
  defaultValues={{ ... }}
  onSubmit={handleSubmit}
  isSubmitting={updateMutation.isPending}
  submitLabel="Save Changes"
  draftKey={`car-draft-${carId}`}  // ✅ 新增：每辆车独立的 key
/>
```



### 6. 组件崩溃导致整页白屏

如果任何页面组件的渲染函数抛出异常，React 会卸载整个组件树，页面变成空白。用户不知道发生了什么，也没有任何恢复的方式。

针对这种状况，React 提供了 **ErrorBoundary** 机制：当子组件在渲染阶段抛出错误时，ErrorBoundary 捕获这个错误并渲染一个备用 UI，而不是让整个页面崩溃。

但它的捕获范围是有限的：

```
✅ 能捕获：子组件渲染阶段（render）抛出的错误

❌ 不能捕获：事件处理器里的错误（onClick 等）→ 用 try/catch
❌ 不能捕获：异步代码里的错误（Promise.reject 等）→ 用 try/catch
❌ 不能捕获：ErrorBoundary 自身的错误
```

ErrorBoundary 和 `try/catch` 不是替代关系，而是互补关系：

- ErrorBoundary 处理"组件渲染崩溃"
- `try/catch` 处理"业务逻辑执行失败"



### 7. 实现ErrorBoundary

原生的 ErrorBoundary 必须用 React 类组件实现，用 `react-error-boundary` 这个库把它封装成函数组件的形式

#### 7.1 安装库

```bash
npm install react-error-boundary
```

#### 7.2 新建组件

新建 `src/components/ErrorBoundary.tsx`：

```tsx
import {
  ErrorBoundary as ReactErrorBoundary,
  type FallbackProps,
} from "react-error-boundary";
import { Button } from "./ui/button";

function ErrorFallback({ error, resetErrorBoundary }: FallbackProps) {
  return (
    <div
      className="flex min-h-50 flex-col items-center justify-center gap-4 rounded-xl border p-8 text-center"
      style={{
        borderColor: "var(--color-border)",
        backgroundColor: "var(--color-surface)",
      }}
    >
      <p
        className="text-lg font-semibold"
        style={{ color: "var(--color-text-primary)" }}
      >
        Something went wrong
      </p>
      {/* 只在开发环境显示具体错误信息，方便调试。
          生产环境不暴露内部实现细节，避免给攻击者提供信息。 */}
      {import.meta.env.DEV && (
        <p
          className="max-w-md text-xs"
          style={{ color: "var(--color-danger)" }}
        >
          {error instanceof Error ? error.message : "Unknown error"}
        </p>
      )}
      <Button variant="outline" onClick={resetErrorBoundary}>
        Try again
      </Button>
    </div>
  );
}

export default function ErrorBoundary({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <ReactErrorBoundary FallbackComponent={ErrorFallback}>
      {children}
    </ReactErrorBoundary>
  );
}

```

#### 7.3 使用 ErrorBoundary

在哪里用 ErrorBoundary 是一个设计决策：

```
一个全局 ErrorBoundary 包裹整个应用：
  某页面崩溃 → 整个页面（含导航栏）变成错误 UI → 用户无法导航到其他页面

每个页面单独用 ErrorBoundary 包裹：
  某页面崩溃 → 只有该页面内容区域显示错误 UI → 导航栏正常 → 用户可以去其他页面
```

显然每个页面单独包裹的体验更好。

写一个小的辅助函数，避免每个路由都重复写 `<ErrorBoundary><SomePage /></ErrorBoundary>` 这种样板代码：

```tsx
import ErrorBoundary from "@/components/ErrorBoundary";

// 辅助函数：减少重复的 <ErrorBoundary><Page /></ErrorBoundary> 写法
// 等价于 <ErrorBoundary><SomePage /></ErrorBoundary>
const withEB = (element: React.ReactNode) => (
  <ErrorBoundary>{element}</ErrorBoundary>
);
```

用 `withEB()` 包裹所有页面的 `element`（`Layout`、`ProtectedRoute`、`AdminRoute` 这类路由守卫/布局组件本身不包——它们崩溃属于另一个更严重的问题，不该被当作"页面级"错误处理）：

```tsx
// src/router.tsx
import { createBrowserRouter } from "react-router-dom";
import ProtectedRoute from "@/components/ProtectedRoute";
import AdminRoute from "@/components/AdminRoute";

// 认证页面
import LoginPage from "@/pages/LoginPage";
import RegisterPage from "@/pages/RegisterPage";
import VerifyEmailPage from "@/pages/VerifyEmailPage";
import ForgotPasswordPage from "@/pages/ForgotPasswordPage";
import ResetPasswordPage from "@/pages/ResetPasswordPage";

// 公开页面
import HomePage from "@/pages/HomePage";
import CarDetailPage from "@/pages/CarDetailPage";
import NotFoundPage from "@/pages/NotFoundPage";

// 需要登录的页面
import CreateCarPage from "@/pages/CreateCarPage";
import EditCarPage from "@/pages/EditCarPage";
import ProfilePage from "@/pages/ProfilePage";
import MyListingsPage from "@/pages/MyListingsPage";
import MyFavoritesPage from "@/pages/MyFavoritesPage";
import MyPurchasesPage from "@/pages/MyPurchasesPage";
import MySalesPage from "@/pages/MySalesPage";

// Admin 页面
import AdminPage from "@/pages/AdminPage";
import AdminPendingPage from "@/pages/AdminPendingPage";
import Layout from "./components/Layout";

import ErrorBoundary from "@/components/ErrorBoundary";

// 辅助函数：减少重复的 <ErrorBoundary><Page /></ErrorBoundary> 写法
// 等价于 <ErrorBoundary><SomePage /></ErrorBoundary>
const withEB = (element: React.ReactNode) => (
  <ErrorBoundary>{element}</ErrorBoundary>
);

export const router = createBrowserRouter([
  // =============================================
  // 认证页面：不需要导航栏（全屏居中布局）
  // =============================================
  { path: "/login", element: withEB(<LoginPage />) },
  { path: "/register", element: withEB(<RegisterPage />) },
  { path: "/verify-email", element: withEB(<VerifyEmailPage />) },
  { path: "/forgot-password", element: withEB(<ForgotPasswordPage />) },
  { path: "/reset-password", element: withEB(<ResetPasswordPage />) },

  // =============================================
  // 有导航栏的页面：都放在 Layout 里
  // =============================================
  {
    element: <Layout />,
    children: [
      // =============================================
      // 公开路由（无需登录）
      // =============================================
      { path: "/", element: withEB(<HomePage />) },
      { path: "/cars/:id", element: withEB(<CarDetailPage />) },

      // =============================================
      // 受保护路由（需要登录）
      // 用 ProtectedRoute 作为父路由
      // children 里的页面只有登录后才能访问
      // =============================================
      {
        element: <ProtectedRoute />,
        children: [
          { path: "/cars/new", element: withEB(<CreateCarPage />) },
          { path: "/cars/:id/edit", element: withEB(<EditCarPage />) },

          // 个人中心：嵌套路由
          // ProfilePage 里用 Outlet 渲染子路由内容
          // 访问 /profile 时渲染 ProfilePage + MyListingsPage（默认子路由）
          {
            path: "/profile",
            element: withEB(<ProfilePage />),
            children: [
              { index: true, element: withEB(<MyListingsPage />) },
              { path: "listings", element: withEB(<MyListingsPage />) },
              { path: "favorites", element: withEB(<MyFavoritesPage />) },
              { path: "purchases", element: withEB(<MyPurchasesPage />) },
              { path: "sales", element: withEB(<MySalesPage />) },
            ],
          },
        ],
      },

      // =============================================
      // Admin 路由（需要 Admin 角色）
      // =============================================
      {
        element: <AdminRoute />,
        children: [
          {
            path: "/admin",
            element: withEB(<AdminPage />),
            children: [
              { index: true, element: withEB(<AdminPendingPage />) },
              { path: "pending", element: withEB(<AdminPendingPage />) },
            ],
          },
        ],
      },
    ],
  },

  // 404
  { path: "/404", element: withEB(<NotFoundPage />) },
  { path: "*", element: withEB(<NotFoundPage />) },
]);
```



### 8. 本地验证

#### 8.1 保存草稿

1. 进入创建车辆页，填写部分内容
2. 等待 2 秒（DevTools → Application → Local Storage 确认出现 `car-draft-new`）
3. 刷新页面，出现 Toast 提示"Unsaved draft found"
4. 点击 "Restore"：表单恢复填写的内容 ✅
5. 正常填写并提交，检查 Local Storage 确认草稿已被清除 ✅
6. 重新进入页面，不再出现 Toast 提示 ✅

#### 8.2 ErrorBoundary

1. 临时在

    ```
    CarDetailPage.tsx
    ```

     的 return 语句第一行加入：

    ```tsx
    throw new Error("Test ErrorBoundary");
    ```

2. 进入任意车辆详情页

3. 显示 "Something went wrong" + 错误信息（开发环境）+ "Try again" 按钮，**不是白屏** ✅

4. 导航栏正常，可以点击导航到其他页面 ✅

5. **验证完成后移除这行测试代码**



### 编译

```bash
dotnet build
cd uucars-web && npm run build
```



### Git 提交

```bash
git add .
git commit -m "feat: draft autosave and ErrorBoundary"
git push origin feature/v3-draft-autosave-errorboundary

git checkout develop
git merge --no-ff feature/v3-draft-autosave-errorboundary \
  -m "merge: feature/v3-draft-autosave-errorboundary into develop"
git push origin develop

git branch -d feature/v3-draft-autosave-errorboundary
git push origin --delete feature/v3-draft-autosave-errorboundary
```



### Step 65 完成状态

```


草稿本地备份
✅ 理解：watch 订阅表单变化 + debounce 防止频繁写入
✅ 理解：为什么用 useRef 而不是 useState 存"是否已检查过""计时器引用"
✅ 实现：进入页面检查草稿，Toast 提示恢复/丢弃（setTimeout 等 Toaster 挂载）
✅ 实现：内容变化 2 秒 debounce 自动保存到 localStorage
✅ 实现：提交成功后清除草稿（handleFormSubmit）
✅ 实现：CarForm 新增 draftKey prop，两个调用页面各自传入独立 key
✅ 本地验证通过

组件崩溃导致整页白屏
✅ 理解：ErrorBoundary 能捕获什么/不能捕获什么，与 try/catch 的职责划分
✅ 理解：全局包裹 vs 页面级包裹的体验差异，选择页面级
✅ 安装：react-error-boundary
✅ 实现：ErrorBoundary 组件（开发环境显示错误详情，生产环境只显示通用提示）
✅ 实现：router.tsx 用 withEB() 包裹所有页面
✅ 本地验证通过

✅ dotnet build + npm run build 通过
✅ Git commit + 合并回 develop 完成
```



## Step 66 · TanStack Query 进阶（乐观更新）

### 这一步做什么

打开车辆详情页，点击 "♡ Save Car" 按钮，会发生这样的事：

```
用户点击 → 按钮变成 "Saving..."（等待中）→ API 响应回来 → UI 更新
```

这个等待过程用户是能感知到的。对于收藏这种"轻操作"，等待感会让交互显得迟钝。

现在看看 `CarDetailPage.tsx` 里当前的收藏 mutation：

```tsx
const favoriteMutation = useMutation({
  mutationFn: () => favoritesApi.add(carId),
  onSuccess: () => {
    toast.success("Added to favorites!");
    queryClient.invalidateQueries({ queryKey: ["favorites"] });
  },
  onError: (error) => toast.error(error.message),
});
```

流程是：发起请求 → 等响应 → 成功了才更新 UI。

**乐观更新（Optimistic Update）** 把这个流程反过来：先假设操作会成功，立即更新 UI，API 在后台执行，如果失败了再把 UI 回滚回去。

TanStack Query 的 `useMutation` 提供了三个关键回调来实现乐观更新：

```
onMutate：在 API 请求发出之前触发
  → 立即更新本地缓存（UI 立即响应）
  → 保存当前状态的快照（失败时用来回滚）

onError：API 请求失败时触发
  → 用快照恢复之前的状态（回滚）

onSettled：无论成功还是失败，最终都触发
  → 调 invalidateQueries 从服务端重新拉取真实数据
  → 确保本地缓存和服务端最终一致
```

为什么 `onSettled` 里用 `invalidateQueries` 而不是 `setQueryData`？

```
setQueryData：直接把指定数据写进缓存（不发请求）
  适合：已经知道操作后的完整新数据（比如创建后服务端返回了新对象）

invalidateQueries：把缓存标记为"过期"，触发重新请求
  适合：不知道操作后服务端的完整状态（收藏操作服务端可能有额外逻辑）
```

乐观更新的场景里，`onMutate` 用 `setQueryData` 做即时 UI 响应， `onSettled` 用 `invalidateQueries` 做最终一致性保证，两者结合使用。



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-optimistic-favorite
git push -u origin feature/v3-optimistic-favorite
```



### 2. 当前的收藏数据结构

`CarDetailPage.tsx` 里请求车辆详情的 query key 是：

```tsx
queryKey: ["car", carId]
```

`MyFavoritesPage.tsx` 里请求收藏列表的 query key 是：

```tsx
queryKey: ["favorites", { page, pageSize: PAGE_SIZE }]
```

**收藏操作影响两个缓存：**

1. `["favorites", ...]`：收藏列表，收藏/取消收藏后列表内容变化
2. `["car", carId]`：车辆详情，当前页面显示的数据

但 `CarDetailPage.tsx`里，收藏这块只有一个 `favoriteMutation`，调用的是 `favoritesApi.add(carId)`，按钮状态只依赖 `favoriteMutation.isPending`——**没有任何地方在追踪"当前用户到底收藏没收藏这辆车"这件事**。这带来两个问题：

1. **只能加，不能取消**——现在压根没有"已收藏"这个状态可以让按钮切换成"取消收藏"，收藏这个动作只支持一个方向
2. **就算加了这个状态，刷新页面也会丢**——`CarDetail`/`Car` 类型里没有 `isFavorited` 这样的字段，`favoritesApi` 也没有一个"查单个"的接口，只有 `getMyFavorites` 这种分页列表

两个问题的根子是同一个：**前端完全没有一个可信的地方，能告诉它"这个用户到底收藏没收藏这辆车"**。要做乐观更新，先得把这个信息来源补上，不然"乐观更新"这个动作连一个起点都没有。

因此，我们要新增一个查询接口 `GET /favorites/{carId}`，跟现有的 `POST /favorites/{carId}`、`DELETE /favorites/{carId}` 是同一个资源路径，风格一致。这个接口只在 `FavoritesController`/`FavoriteService` 里加，不需要碰 `CarService`——车辆和收藏是两个独立的领域，让 `CarService` 知道收藏的存在会造成不必要的耦合。



### 3. 后端新增查询收藏状态的接口

修改`FavoriteService.cs`，新增一个方法

```tsx
// 判断用户是否收藏了某辆车
public async Task<bool> IsFavoritedAsync(int userId, int carId, CancellationToken cancellationToken = default)
{
    var favorite = await _favoriteRepository.GetAsync(userId, carId, cancellationToken);
    return favorite != null;
}
```

修改`FavoritesController.cs`, 新增一个接口

```tsx
// GET /favorites/{carId}
// 查询当前用户是否已收藏这辆车，用于详情页正确初始化收藏按钮的状态
[HttpGet("{carId:int}")]
public async Task<IActionResult> CheckFavorite(int carId, CancellationToken cancellationToken)
{
    var userId = _currentUserService.GetCurrentUserId();
    if (userId == null)
        return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

    var isFavorite = await _favoriteService.IsFavoritedAsync(userId.Value, carId, cancellationToken);

    return Ok(ApiResponse<bool>.Ok(isFavorite, "Favorite status retrieved."));
}
```

在 `AddFavorite` 和 `RemoveFavorite` 之后、`GetMyFavorites` 之前，加入。

`GET /favorites/{carId}`（带 `:int` 约束）和现有的 `GET /favorites`（不带参数，查列表）路由不冲突，ASP.NET Core 能正确区分这两种不同形状的路由。



### 4. 前端 `favoritesApi `新增 `check` 方法

打开 `favoritesApi` 所在文件，在 `add`/`remove`/`getMyFavorites` 之后加入：

```tsx
// ✅ 新增：查询当前用户是否已收藏某辆车
check: async (carId: number): Promise<boolean> => {
  const response = await apiClient.get<ApiResponse<boolean>>(`/favorites/${carId}`);
  return response.data.data!;
},
```



### 5. 更新 CarDetailPage：实现乐观更新

#### 5.1 新增 查询收藏状态 和 本地收藏状态

要让按钮一开始就显示正确的收藏状态，需要先查一次服务器；要让点击按钮时能立刻响应（不等 API 返回），又需要一个能被立刻改写的本地状态。

这是两件不同的事，分别用两个东西来管：

本地收藏状态：

```tsx
// 本地收藏状态：控制按钮显示什么、点击时立即切换成什么
const [isFavorited, setIsFavorited] = useState(false);
```

初始值先给 false，等上面这个查询有结果了，再用下面的 useEffect 同步成真实值.

查询收藏状态:

```tsx
// 查询当前用户是否已收藏这辆车（未登录用户不需要查）
const { data: fetchedIsFavorited, isLoading: isCheckingFavorite } = useQuery({
  queryKey: ["favorite", carId],
  queryFn: () => favoritesApi.check(carId),
  enabled: !isNaN(carId) && isAuthenticated(),
});

```

#### 5.2 把查询结果同步到本地状态

`useState` 的初始值只在组件第一次渲染时生效，而查询是异步的——组件第一次渲染时，查询结果还没回来。要等结果到达之后，再手动同步：

```tsx
// 服务器的值到达之后，才知道真实的收藏状态，这时候才同步进本地 state
useEffect(() => {
  if (isFavoritedFromServer !== undefined) {
    setIsFavorited(isFavoritedFromServer);
  }
}, [isFavoritedFromServer]);
```

同步完成之后，`isFavorited` 就是"界面当前显示什么"的唯一依据，不再跟随查询结果联动——之后的变化全部交给用户的点击操作驱动。

#### 5.3 把 favoriteMutation 改为双向切换的乐观更新版本

现在按钮需要支持"收藏"和"取消收藏"两个方向，`mutationFn` 需要知道"这次点击到底要切换成哪个状态"。

因此，把添加收藏和取消收藏的 `mutation` 分开，这样能让每个 `mutationFn` 保持"一个函数只做一件事"。例如：

```tsx
  /* ── 添加收藏 mutation ── */
  const addFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.add(carId),
    onSuccess: () => {
      toast.success("Added to favorites!");
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
    },
    onError: (error) => toast.error(error.message),
  });


  /* ── 取消收藏 mutation ── */
  const removeFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.remove(carId),
    onSuccess: () => {
      toast.success("Removed from favorites.");
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
    },
    onError: (error) => toast.error(error.message),
  });

```

加入乐观更新逻辑：

```tsx
  /* ── 添加收藏 mutation ── */
  const addFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.add(carId),

    // onMutate：请求发出之前立即执行
    onMutate: async () => {
      // 取消正在进行的 favorites 查询
      // 原因：如果有正在飞行的 invalidateQuery 请求，
      // 它的响应可能会覆盖我们即将做的乐观更新，造成状态混乱
      await queryClient.cancelQueries({ queryKey: ["favorites"] });
      // 保存操作之前的收藏列表的快照（第一页，万一 API 失败用来回滚）
      const FavoritesBeforeThisAction = queryClient.getQueryData([
        "favorites",
        { page: 1, pageSize: 10 },
      ]);
      // 记录操作之前的按钮状态，失败时回滚成这个，而不是简单地都回滚成 false
      const isFavoritedBeforeThisAction = isFavorited;
      // 立即切换到目标状态（不等 API 响应）
      setIsFavorited(true);
      return { FavoritesBeforeThisAction, isFavoritedBeforeThisAction };
    },
    onSuccess: () => toast.success("Added to favorites!"),
    // onError：API 失败时，用快照把状态回滚
    onError: (error, _vars, context) => {
      toast.error(error.message);
      if (context) setIsFavorited(context.isFavoritedBeforeThisAction);
      if (context?.FavoritesBeforeThisAction) {
        queryClient.setQueryData(
          ["favorites", { page: 1, pageSize: 10 }],
          context.FavoritesBeforeThisAction,
        );
      }
    },
    // onSettled：无论成功还是失败，最终触发
    // 重新拉取服务端真实数据，确保最终一致性
    // 两个缓存都要失效：列表页（favorites）和这个页面自己刚查过的单个状态（favorite）
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
      queryClient.invalidateQueries({ queryKey: ["favorite", carId] });
    },
  });

  /* ── 取消收藏 mutation ── */
  const removeFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.remove(carId),
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: ["favorites"] });
      const FavoritesBeforeThisAction = queryClient.getQueryData([
        "favorites",
        { page: 1, pageSize: 10 },
      ]);
      const isFavoritedBeforeThisAction = isFavorited;
      setIsFavorited(false);
      return { FavoritesBeforeThisAction, isFavoritedBeforeThisAction };
    },
    onSuccess: () => toast.success("Removed from favorites."),
    onError: (error, _vars, context) => {
      toast.error(error.message);
      if (context) setIsFavorited(context.isFavoritedBeforeThisAction);
      if (context?.FavoritesBeforeThisAction) {
        queryClient.setQueryData(
          ["favorites", { page: 1, pageSize: 10 }],
          context.FavoritesBeforeThisAction,
        );
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
      queryClient.invalidateQueries({ queryKey: ["favorite", carId] });
    },
  });
```

#### 5.4 更新收藏按钮的 UI

```tsx
{canBuy && (
  <div className="flex flex-col gap-6">
    <Button
      variant="outline"
      className="w-full gap-2"
      onClick={() =>
      isFavorited
        ? removeFavoriteMutation.mutate()
        : addFavoriteMutation.mutate()
    	}
      disabled={
      addFavoriteMutation.isPending ||
      removeFavoriteMutation.isPending ||
      isCheckingFavorite
    	}
    >
      {isFavorited ? "♥ Saved" : "♡ Save Car"}
    </Button>
    <Button className="w-full" onClick={() => setDialogOpen(true)}>
      Buy Now
    </Button>
  </div>
)}
```

#### 5.5 优化mutation

我们上面的两个mutation（addFavoriteMutation和removeFavoriteMutation）内部的乐观更新逻辑有大量相同的部分，因此我们可以抽取并封装成几个辅助方法，这样便于统一维护。

```tsx
// 收藏列表缓存的 query key，快照/回滚/失效三处都要用到，
// 抽成一个常量，避免手写三遍容易打错、以后改动漏改
const FAVORITES_LIST_KEY = ["favorites", { page: 1, pageSize: 10 }];

// onMutate 的公共逻辑：接收"这次要切换成什么状态"，返回一个可以直接赋给 onMutate 的函数
const handleOnMutate = (targetState: boolean) => async () => {
await queryClient.cancelQueries({ queryKey: ["favorites"] });

const FavoritesBeforeThisAction =
  queryClient.getQueryData(FAVORITES_LIST_KEY);
const isFavoritedBeforeThisAction = isFavorited;

setIsFavorited(targetState);

return { FavoritesBeforeThisAction, isFavoritedBeforeThisAction };
};

// onError 的公共逻辑：两个方向完全一样，直接复用
const handleFavoriteError = (
error: Error,
context:
  | {
      FavoritesBeforeThisAction: unknown;
      isFavoritedBeforeThisAction: boolean;
    }
  | undefined,
) => {
toast.error(error.message);
if (context) setIsFavorited(context.isFavoritedBeforeThisAction);
if (context?.FavoritesBeforeThisAction) {
  queryClient.setQueryData(
    FAVORITES_LIST_KEY,
    context.FavoritesBeforeThisAction,
  );
}
};

// onSettled 的公共逻辑：两个方向完全一样
const invalidateFavoriteQueries = () => {
queryClient.invalidateQueries({ queryKey: ["favorites"] });
queryClient.invalidateQueries({ queryKey: ["favorite", carId] });
};

```

这样添加收藏和取消收藏的mutation可以简化为：

```tsx
/* ── 添加收藏 mutation ── */
const addFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.add(carId),
    onMutate: handleOnMutate(true),
    onSuccess: () => toast.success("Added to favorites!"),
    onError: (error, _vars, context) => handleFavoriteError(error, context),
    onSettled: () => invalidateFavoriteQueries(),
});

/* ── 取消收藏 mutation ── */
const removeFavoriteMutation = useMutation({
    mutationFn: () => favoritesApi.remove(carId),
    onMutate: handleOnMutate(false),
    onSuccess: () => toast.success("Removed from favorites."),
    onError: (error, _vars, context) => handleFavoriteError(error, context),
    onSettled: () => invalidateFavoriteQueries(),
});
```



### 6. 本地验证

#### 6.1 验证收藏状态正确初始化

1. 用非车主账号登录，进入一辆之前已经收藏过的车辆详情页
2. 按钮应该直接显示 "♥ Saved"（不是从 "♡ Save Car" 开始）
3. 进入一辆没收藏过的车辆详情页，按钮显示 "♡ Save Car"

#### 6.2 验证乐观更新的即时响应

1. 进入一辆没收藏过的车辆详情页
2. 点击 "♡ Save Car"
3. 按钮**立即**变成 "♥ Saved"，不需要等待 API 响应
4. API 成功后弹出 "Added to favorites!" 的 Toast
5. 进入 My Favorites 页，确认收藏已保存

#### 6.3 验证双向切换

1. 在同一个详情页，再点一次 "♥ Saved"
2. 按钮**立即**变回 "♡ Save Car"
3. API 成功后弹出 "Removed from favorites." 的 Toast
4. 进入 My Favorites 页，确认这辆车已经不在列表里

#### 6.4 验证失败回滚

模拟 API 失败（临时在 `favoritesApi.add`/`favoritesApi.remove` 里 throw 一个错误，或者断网）：

1. 点击按钮
2. 按钮**立即**切换到目标状态（乐观更新）
3. API 失败，按钮**自动回滚**回操作之前的状态
4. 弹出错误 Toast

验证完成后还原临时加的 throw。



### 7. 理解 useInfiniteQuery（知识点说明）

可以用 `useInfiniteQuery` 实现无限滚动，但在 UUcars 里不适合实现：

这里作为知识点简要说明：

```
分页（Pagination）vs 无限滚动（Infinite Scroll）的选择：

分页适合：
  - 用户需要知道自己在第几页（"第3页 / 共10页"）
  - 用户需要跳到特定页
  - 内容是结构化的"商品/车辆/搜索结果"
  - 用户会分享或回退到特定页
  → UUcars 车辆列表 ✅

无限滚动适合：
  - 内容是连续消费的 Feed 流
  - 用户不关心"在第几条"
  - 社交媒体、新闻流、图片瀑布流
  → 不适合 UUcars

useInfiniteQuery 的核心概念（了解即可）：
  - getNextPageParam：从上一页的响应里提取下一页的参数
  - fetchNextPage：手动触发加载下一页
  - hasNextPage：是否还有更多数据
  - data.pages：所有已加载页的数组（每次加载都追加，不替换）
```



### 8. Git 提交

```bash
git add .
git commit -m "feat: optimistic bidirectional favorite toggle with correct initial state"
git push origin feature/v3-optimistic-favorite

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-optimistic-favorite \
  -m "merge: feature/v3-optimistic-favorite into develop"
git push origin develop

# 删除功能分支
git branch -d feature/v3-optimistic-favorite
git push origin --delete feature/v3-optimistic-favorite
```



### Step 66 完成状态

```
知识点：
✅ 理解乐观更新的三个回调（onMutate / onError / onSettled）及其执行时机
✅ 理解 onMutate 里 cancelQueries 的必要性（防止飞行中的请求覆盖乐观状态）
✅ 理解 setQueryData vs invalidateQueries 的选择依据
✅ 理解为什么"目标状态"要作为参数传入 mutate，而不是在回调里现读组件 state（避免读到过时值）
✅ 理解为什么需要"服务器状态"和"本地显示状态"两个变量，用 useEffect 把前者同步给后者
✅ 理解无限滚动 vs 分页的适用场景，以及为什么 UUcars 保持分页

后端：
✅ FavoriteService 新增 GetFavoriteAsync（透传 GetAsync，不额外包一层转换）
✅ FavoritesController 新增 GET /favorites/{carId}

前端：
✅ favoritesApi 新增 check 方法
✅ CarDetailPage 新增查询：useQuery(["favorite", carId]) 获取真实收藏状态
✅ CarDetailPage 新增 isFavorited 本地状态，通过 useEffect 与查询结果同步
✅ favoriteMutation 改为双向切换（分割成2个独立的mutation）：
   - mutationFn 根据传入的目标状态决定调用 add 还是 remove
   - onMutate：cancelQueries + 保存快照（含操作前的按钮状态）+ 立即切换状态
   - onError：回滚到操作前的状态 + 回滚缓存快照
   - onSettled：同时让 favorites 列表和 favorite 单个状态缓存失效
✅ 收藏按钮 UI：♡ Save Car ⇄ ♥ Saved，可来回切换，不再永久禁用

✅ 本地验证：正确初始化 + 即时响应 + 双向切换 + 失败回滚
✅ Git commit + 合并回 develop 完成
```



## Step 67 · 搜索体验优化

### 这一步做什么

V2 的搜索过滤有两个遗留问题：

**Year（年份）筛选 UI 缺失**：

后端 `CarQueryRequest` 已经有 `MinYear`/`MaxYear` 参数，但前端 `CarFilters` 组件里没有对应的输入框，这个能力完全没有暴露给用户。

当前的 `CarFilters.tsx` 只有三个过滤器：Brand、Min Price、Max Price。它们都通过 `updateFilter` 函数同步到 URL 参数：

```tsx
const updateFilter = (key: string, value: string) => {
  const current = Object.fromEntries(searchParams.entries());
  if (value) {
    current[key] = value;
  } else {
    delete current[key]; // 空字符串不写入 URL
  }
  delete current["page"]; // 过滤条件变化时重置页码到第1页
  setSearchParams(current);
};
```

这个函数的设计是通用的——任何字符串 key/value 都能处理。Year 筛选完全可以复用这个模式，只需要加两个输入框。

`HomePage.tsx` 目前读取 URL 参数并传给 `carsApi.getPaged`：

```tsx
const brand = searchParams.get("brand") ?? "";
const minPrice = searchParams.get("minPrice") ?? "";
const maxPrice = searchParams.get("maxPrice") ?? "";
```

这样只需要补上 `minYear`/`maxYear` 的读取和传参。

**搜索词没有高亮**

用户在 Brand 输入框里搜"BMW"，过滤后列表里每辆车都和"BMW"相关， 但用户看着 `CarCard` 上的标题和品牌，无法直观感知"这里匹配了"。

搜索词高亮的实现思路：

```
原始字符串："2020 BMW 3 Series"
搜索词："BMW"

按搜索词分割：["2020 ", "BMW", " 3 Series"]
把匹配部分用 <mark> 包裹：
  → "2020 " + <mark>BMW</mark> + " 3 Series"
```

用 JavaScript 的 `RegExp` + `String.split` 实现，不需要引入任何额外的库。

这两个问题都在 `CarFilters.tsx` 和 `CarCard.tsx` 这两个文件里解决，改动集中、范围清晰。



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-search-ux
git push -u origin feature/v3-search-ux
```



### 2. 更新 CarFilters：加入 Year 筛选输入框

打开 `src/components/CarFilters.tsx`。

**从 URL 参数里读取 minYear/maxYear**

```tsx
// 在现有的三个变量之后加入
const minYear = searchParams.get("minYear") ?? "";
const maxYear = searchParams.get("maxYear") ?? "";
```

**更新 hasFilters 判断**

```tsx
// 改之前
const hasFilters = brand || minPrice || maxPrice;

// 改之后
const hasFilters = brand || minPrice || maxPrice || minYear || maxYear;
```

**在 Max Price 输入框之后、Clear 按钮之前，加入两个 Year 输入框**

```tsx
{/* 最小年份 */}
<div className="flex flex-col gap-1 min-w-[100px] flex-1">
  <Label
    htmlFor="minYear"
    className="text-xs"
    style={{ color: "var(--color-text-secondary)" }}
  >
    Min Year
  </Label>
  <Input
    id="minYear"
    placeholder="e.g. 2015"
    type="number"
    value={minYear}
    onChange={(e) => updateFilter("minYear", e.target.value)}
  />
</div>

{/* 最大年份 */}
<div className="flex flex-col gap-1 min-w-[100px] flex-1">
  <Label
    htmlFor="maxYear"
    className="text-xs"
    style={{ color: "var(--color-text-secondary)" }}
  >
    Max Year
  </Label>
  <Input
    id="maxYear"
    placeholder="e.g. 2023"
    type="number"
    value={maxYear}
    onChange={(e) => updateFilter("maxYear", e.target.value)}
  />
</div>
```



### 3. 更新 HomePage：读取 Year 参数并传给 API

打开 `src/pages/HomePage.tsx`。

**读取 URL 参数**

```tsx
// 在现有的 brand/minPrice/maxPrice 之后加入
const minYear = searchParams.get("minYear") ?? "";
const maxYear = searchParams.get("maxYear") ?? "";
```

**加入 debounce**

```tsx
// 在现有的 debouncedMinPrice/debouncedMaxPrice 之后加入
const debouncedMinYear = useDebounce(minYear, 800);
const debouncedMaxYear = useDebounce(maxYear, 800);
```

**加入 queryKey**

```tsx
queryKey: [
  "cars",
  {
    page,
    pageSize: PAGE_SIZE,
    brand: debouncedBrand,
    minPrice: debouncedMinPrice,
    maxPrice: debouncedMaxPrice,
    minYear: debouncedMinYear,   // ✅ 新增
    maxYear: debouncedMaxYear,   // ✅ 新增
  },
],
```

**加入 queryFn 的传参**

```tsx
queryFn: () =>
  carsApi.getPaged({
    page,
    pageSize: PAGE_SIZE,
    brand: debouncedBrand || undefined,
    minPrice: debouncedMinPrice ? Number(debouncedMinPrice) : undefined,
    maxPrice: debouncedMaxPrice ? Number(debouncedMaxPrice) : undefined,
    minYear: debouncedMinYear ? Number(debouncedMinYear) : undefined,   // ✅ 新增
    maxYear: debouncedMaxYear ? Number(debouncedMaxYear) : undefined,   // ✅ 新增
  }),
```

**更新 isHomepage 判断**

```tsx
// 改之前
const isHomepage = !brand && !minPrice && !maxPrice && page === 1;

// 改之后
const isHomepage = !brand && !minPrice && !maxPrice && !minYear && !maxYear && page === 1;
```



### 4. 验证 Year 筛选

```bash
npm run dev
```

1. 首页过滤区域出现 Min Year 和 Max Year 两个输入框
2. 输入 `2018` 和 `2022`，URL 变成 `?minYear=2018&maxYear=2022`
3. 车辆列表只显示 2018-2022 年之间的车辆
4. 点击 Clear 按钮，Year 参数从 URL 里消失，列表恢复全部
5. 刷新页面，Year 过滤条件从 URL 恢复，列表仍然正确过滤



### 5. 新建 highlight 工具函数

现在完善了搜索选项，但是搜索词没有高亮。 高亮逻辑会在多个地方用到，抽成独立的工具函数。

新建 `src/lib/highlight.tsx`：

```tsx
// 把字符串里匹配 keyword 的部分用 <mark> 包裹
// 返回 React 节点数组（因为包含了 JSX 元素）
export function highlight(
  text: string,
  keyword: string
): React.ReactNode {
  if (!keyword.trim()) return text;

  // 'gi' 标志：g = 全局匹配（不只匹配第一个），i = 不区分大小写
  const regex = new RegExp(`(${escapeRegex(keyword)})`, "gi");
  const parts = text.split(regex);

  return parts.map((part, i) =>
    // test 返回 true 说明这个 part 是匹配到的词
    regex.test(part) ? (
      <mark
        key={i}
        style={{
          backgroundColor: "var(--color-warning-light)",
          color: "var(--color-text-primary)",
        }}
      >
        {part}
      </mark>
    ) : (
      part
    )
  );
}

// 对用户输入做转义，避免正则特殊字符（. * + ? 等）引发意外匹配
// 例如用户搜 "3.5"，不转义的话 "." 会匹配任意字符
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
```

> **为什么文件扩展名是 `.tsx` 而不是 `.ts`？**
>
> `highlight` 函数返回值里包含 JSX（`<mark>` 元素）， TypeScript 文件（`.ts`）不支持 JSX 语法，必须用 `.tsx`。



### 6. 更新 CarCard：接收并应用搜索词高亮

`CarCard` 目前只接收 `car` 这一个 prop。要实现高亮，需要让它知道当前的搜索词。

打开 `src/components/CarCard.tsx`。

**更新 props 接口，加入可选的 `highlightKeyword`**

```tsx
// 改之前
interface CarCardProps {
  car: Car;
}

// 改之后
interface CarCardProps {
  car: Car;
  highlightKeyword?: string; // 可选：当前搜索词，有值时高亮匹配部分
}
```

**函数签名解构新增 prop**

```tsx
// 改之前
export default function CarCard({ car }: CarCardProps) {

// 改之后
export default function CarCard({ car, highlightKeyword }: CarCardProps) {
```

**Brand 和 Title 应用高亮**

找到 Brand 标签的地方：

```tsx
import { highlight } from "@/lib/highlight";

// 改之前
<Badge variant="accent" className="text-xs">
  {car.brand}
</Badge>

// 改之后
<Badge variant="accent" className="text-xs">
  {highlightKeyword ? highlight(car.brand, highlightKeyword) : car.brand}
</Badge>
```

找到 Title 的地方：

```tsx
// 改之前
<h3 ...>
  {car.title}
</h3>

// 改之后
<h3 ...>
  {highlightKeyword ? highlight(car.title, highlightKeyword) : car.title}
</h3>
```



### 7. 更新 HomePage：把搜索词传给 CarCard

打开 `src/pages/HomePage.tsx`，找到渲染 `CarCard` 的地方：

```tsx
// 改之前
data?.items.map((car) => <CarCard key={car.id} car={car} />)

// 改之后
data?.items.map((car) => (
  <CarCard
    key={car.id}
    car={car}
    highlightKeyword={debouncedBrand || undefined}
    // 使用 debouncedBrand 而不是 brand 的原因：
    // brand 是用户正在输入的实时值，可能是未完成的半截词（比如"BM"）
    // debouncedBrand 是防抖后的稳定值，和实际发出的 API 请求保持一致
    // 高亮应该和查询结果对应，用 debouncedBrand 更准确
  />
))
```



### 8. 验证高亮效果

1. 在首页 Brand 输入框输入"Toyota"
2. 等待防抖触发（500ms），列表刷新
3. 每张卡片的 Brand 标签和 Title 里，"Toyota"应该被黄色背景高亮显示
4. 大小写不敏感：输入"toyota"，"Toyota"也被高亮 ✅
5. 清除搜索词，高亮消失，恢复正常显示 ✅



### 本地验证清单

### Year 筛选

- [ ] Min Year / Max Year 输入框正常显示
- [ ] 输入年份后列表正确过滤
- [ ] 过滤参数同步到 URL
- [ ] 刷新页面后参数从 URL 恢复，过滤条件生效
- [ ] Clear 按钮清除 Year 参数
- [ ] 分享 URL 给他人打开，过滤条件正确还原

### 搜索词高亮

- [ ] 搜索 Brand 后，CarCard 里匹配的文字被高亮
- [ ] 大小写不敏感
- [ ] 清除搜索词后高亮消失
- [ ] 没有搜索词时 CarCard 显示正常，无异常



### 9. 编译

```bash
npm run build
```



### 10. Git 提交

```bash
git add .
git commit -m "feat: year filter UI, search keyword highlight, and URL sync"
git push origin feature/v3-search-ux

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-search-ux \
  -m "merge: feature/v3-search-ux into develop"
git push origin develop

# 删除功能分支
git branch -d feature/v3-search-ux
git push origin --delete feature/v3-search-ux
```



### Step 67 完成状态

```
问题一：Year 筛选 UI 缺失
✅ CarFilters 新增 Min Year / Max Year 输入框（复用现有 updateFilter 模式）
✅ HomePage 读取 minYear/maxYear URL 参数，加入 debounce
✅ queryKey 和 queryFn 传参同步更新
✅ isHomepage 判断补全 minYear/maxYear 条件
✅ 过滤条件和 URL 双向同步（修改→URL，刷新→从 URL 恢复）

问题二：搜索词没有高亮
✅ 理解：RegExp + String.split 分割 + map 渲染 <mark> 的高亮原理
✅ 理解：为什么需要 escapeRegex（防止用户输入的特殊字符破坏正则）
✅ 理解：为什么用 debouncedBrand 而不是 brand 做高亮（和查询结果保持一致）
✅ highlight 工具函数（src/lib/highlight.tsx）
✅ CarCard 新增可选 highlightKeyword prop，Brand 和 Title 应用高亮
✅ HomePage 把 debouncedBrand 传给 CarCard

✅ 本地验证通过
✅ npm run build 通过
✅ Git commit + 合并回 develop 完成
```



## Step 68 · React Testing Library 前端单元测试

### 这一步做什么

V1/V2 只有后端测试（xUnit + Testcontainers）。前端完全没有测试覆盖，意味着任何一次组件改动、依赖升级或重构，都无法自动验证是否破坏现有功能，只能靠手动点一遍界面。

这一步要解决的问题：给前端建立一套自动化验证机制。

主要内容都围绕如下几点开展：

- **用什么工具跑测试**（Vitest）
- **用什么工具操作组件**（RTL）
- **遇到不该真实执行的代码怎么办**（Mock）



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-frontend-tests
git push -u origin feature/v3-frontend-tests
```



### 2. 测试运行器 - Vitest

写好的测试代码，谁来执行？谁来判断通过还是失败？谁来汇总"3 个通过， 1 个失败"这种报告？

这就是**测试运行器（test runner）**要做的事：发现测试文件、执行里面 的代码、收集断言结果、输出报告。前端项目里常见的测试运行器有 Jest、 Vitest。项目用 Vite 构建，Vitest 是 Vite 官方生态的测试运行器， 配置方式跟 Vite 本身共享一套配置文件，兼容性最好，所以选它。

#### 2.1 安装需要的库

```bash
npm install -D vitest jsdom
```

- `vitest`：测试运行器本身，提供 `describe`/`it`/`expect` 这些写测试 用的函数，以及命令行执行能力。
- `jsdom`：测试代码是在 Node.js 环境里跑的，Node 里没有 `document`、 `window` 这些浏览器对象。`jsdom` 是一个用 JS 实现的"假浏览器"， 让 Node 环境里也能创建 DOM、查询元素、触发事件，测试组件渲染 才有地方可以渲染。

#### 2.2 配置 vite.config.ts

Vitest 直接复用 Vite 的配置文件，只需要在里面加一个 `test` 字段。

当前的 `vite.config.ts`：

```ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
```

加入 `test` 配置：

```ts
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  // ✅ 新增：vitest 配置
  test: {
    // environment: "jsdom" 告诉 vitest 用 jsdom 模拟浏览器环境
    // 不设置的话默认是 "node"，没有 document/window，组件渲染会直接报错
    environment: "jsdom",
    // globals: true 允许测试文件里直接用 describe/it/expect
    // 不用每个文件手动 import { describe, it, expect } from "vitest"
    globals: true,
  },
});

```

>注意：`defineConfig`的导入方法换成`import { defineConfig } from "vitest/config"`：
>
>`vitest/config` 导出的 `defineConfig` 是 Vite 原版的一个包装版本，它把 `test` 字段的类型声明合并进了 `UserConfigExport` 类型里，其余用法（`plugins`、`resolve` 等）完全兼容，不需要改任何其他代码。



#### 2.3 让 TypeScript 认识这些全局函数

`globals: true` 只是运行时生效，TypeScript 编译时还是不认识 `describe`/`it`/`expect`，需要在  `tsconfig.app.json` 的 `compilerOptions` 里声明类型来源：

```json
{
  "compilerOptions": {
    "types": ["vitest/globals"]
  }
}
```

#### 2.4 配置一个可以运行的命令

`package.json` 的 `scripts` 里加：

```json
{
  "scripts": {
    "test": "vitest"
  }
}
```

#### 2.5 验证：先跑一个最简单的测试，确认工具链本身没问题

在真正的组件测试之前，先写一个不涉及 React、不涉及 RTL 的 纯逻辑测试，确认 Vitest 配置本身是通的：

新建 `src/test/sanity.test.ts`：

```ts
describe("环境验证", () => {
  it("1 + 1 应该等于 2", () => {
    expect(1 + 1).toBe(2);
  });
});
```

运行：

```bash
npm test
```

看到这个测试通过，说明 Vitest + jsdom 的基础环境是通的。这个文件 只是验证用的，确认后可以删掉。



### 3. 测试时渲染并操作 React 组件 - RTL

Vitest 只负责"运行测试代码、判断断言真假"，它不知道怎么渲染一个 React 组件，也不知道怎么模拟"点击按钮""在输入框打字"这些操作。

**React Testing Library（RTL）** 就是解决这个问题的库：它提供 `render()` 把 React 组件渲染进 jsdom 创建的虚拟 DOM 里，还提供一整套 "查找元素"的方法（比如 `getByText`、`getByRole`），以及配套的 `user-event` 库来模拟真实用户操作（点击、输入、勾选）。

#### 3.1 RTL 的核心设计哲学

RTL 和早期的 Enzyme 这类工具最大的区别是：**RTL 刻意不让访问 组件内部的 state、props、实例方法**。它只允许像真实用户一样， 通过"看到的文字""能操作的按钮""填写的表单"来定位和验证界面。

为什么要这样限制？因为测试内部实现细节会导致两种问题同时发生：

- 假阳性：重构组件内部实现（比如把 `useState` 换成 `useReducer`）， 测试挂了，但用户实际体验没有任何变化——浪费时间去"修"一个根本 没坏的东西。
- 假阴性（更危险）：如果测试只检查了"内部 state 是 true"，却没检查 这个状态对应的内容是否真的出现在页面上，那么哪怕 CSS 出问题导致 内容视觉上不可见，只要 state 还是 true，测试照样通过——而用户看到 的是一个坏掉的界面。

因此，RTL 强迫只能用用户能感知的方式去验证，从根源上避免这两种问题。

#### 3.2 安装需要的库

```bash
npm install -D @testing-library/react @testing-library/user-event @testing-library/jest-dom
```

- `@testing-library/react`：提供 `render`、`screen`、各种 `getBy*` 查询方法
- `@testing-library/user-event`：提供更接近真实浏览器行为的用户操作 模拟
- `@testing-library/jest-dom`：给 `expect()` 扩展一批断言方法，比如 `toBeInTheDocument()`、`toHaveAttribute()`，不装这个包这些断言方法 不存在。

#### 3.3 让扩展断言生效

`jest-dom` 的扩展断言需要在每个测试文件执行前导入一次。手动在每个 文件顶部写 `import "@testing-library/jest-dom"` 太麻烦，用 Vitest 的 `setupFiles` 统一处理：

新建 `src/test/setup.ts`：

```ts
import "@testing-library/jest-dom";
```

回到 `vite.config.ts`，在 `test` 里加一行：

```ts
test: {
  environment: "jsdom",
  setupFiles: ["./src/test/setup.ts"], // ✅ 新增
  globals: true,
},
```

`tsconfig.app.json` 的 `types` 也补上：

```json
{
  "compilerOptions": {
    "types": ["vitest/globals", "@testing-library/jest-dom"]
  }
}
```

#### 3.4 查询方法怎么选：优先级列表

RTL 提供很多种 `getBy*` 方法，用哪个不是随意的，官方给出了明确的 优先级排序，从高到低：

```
1. getByRole            —— 最优先，模拟屏幕阅读器/用户感知方式
2. getByLabelText        —— 表单场景，通过 label 找输入框
3. getByPlaceholderText
4. getByText             —— 通过可见文字定位
5. getByDisplayValue
6. getByAltText
7. getByTitle
8. getByTestId           —— 最后手段，不是禁用项
```

`getByTestId` 依赖手动加在 DOM 上的 `data-testid` 属性，这个属性 用户根本看不到、感知不到，跟真实使用场景完全脱节，所以排在最后。 但当一个元素确实没有可访问的 role、没有文字内容（比如一个纯装饰性 的 loading spinner），前面几种都用不上时，`getByTestId` 就是合理的 兜底选择。

#### 3.5 第一个组件测试实例

选 `CarCard` 作为第一个测试对象，因为它是最简单的纯展示组件： 接收一个 `car` 对象渲染出来，不涉及任何 API 调用、不涉及 store， 不需要用到 Mock，正好用来练习 RTL 的基本用法。

`CarCard` 内部用了 `<Link>`（跳转到车辆详情页），而 `<Link>` 必须 在路由上下文里才能渲染，所以测试时需要用 `MemoryRouter` 包一层—— 这是 react-router 提供的**真实路由实现**，只是把路由状态放在内存里， 不依赖真实浏览器地址栏，跟"伪造""替换"没有关系，所以这里不算 Mock。

新建 `src/test/components/CarCard.test.tsx`：

```tsx
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import CarCard from "@/components/CarCard";
import type { Car } from "@/types";

// 测试用的假车辆数据
// 只填测试需要验证的字段，其余用合理的默认值
const mockCar: Car = {
  id: 1,
  title: "2020 Toyota Corolla - Low Mileage",
  brand: "Toyota",
  model: "Corolla",
  year: 2020,
  price: 18000,
  mileage: 35000,
  status: "Published",
  sellerId: 10,
  sellerUsername: "seller1",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

const renderCard = (props?: Partial<Parameters<typeof CarCard>[0]>) =>
  render(
    <MemoryRouter>
      <CarCard car={mockCar} {...props} />
    </MemoryRouter>,
  );

describe("CarCard", () => {
  it("应该正确渲染车辆的品牌、价格和里程", () => {
    renderCard();

    // getByText：找到包含这段文字的元素
    // 用用户实际看到的文字来定位，而不是 class 名
    expect(screen.getByText("Toyota")).toBeInTheDocument();
    expect(screen.getByText("$18,000")).toBeInTheDocument();
    expect(screen.getByText("35,000 km")).toBeInTheDocument();
  });

  it("没有图片时应该显示占位图标", () => {
    renderCard();

    // getByRole("img") 找的是可访问树里 role 为 img 的元素
    // 它的 name 来自 alt 属性
    // 没有 coverImageUrl 时组件应该渲染占位 SVG 而不是 <img>
    // 用 queryByRole（找不到时返回 null，不报错）断言它不存在
    expect(
      screen.queryByRole("img", { name: /corolla/i }),
    ).not.toBeInTheDocument();
  });

  it("有图片时应该正确渲染图片", () => {
    const carWithImage = {
      ...mockCar,
      coverImageUrl: "https://example.com/car.jpg",
    };
    render(
      <MemoryRouter>
        <CarCard car={carWithImage} />
      </MemoryRouter>,
    );

    const img = screen.getByRole("img", { name: /corolla/i });
    expect(img).toBeInTheDocument();
    expect(img).toHaveAttribute("src", "https://example.com/car.jpg");
  });

  it("有搜索词时应该高亮匹配的品牌文字", () => {
    renderCard({ highlightKeyword: "Toyota" });

    // highlight 函数会把 "Toyota" 包裹在 <mark> 标签里
    // <mark> 元素在 DOM 里仍然包含文字 "Toyota"，getByText 依然能找到它
    const searchTexts = screen.getAllByText("Toyota");
    expect(searchTexts.some((el) => el.tagName === "MARK")).toBe(true);
  });
});

```

运行确认通过：

```bash
npm test
```



### 4. 模拟用户操作——`userEvent` vs `fireEvent`

`CarCard` 测试只涉及渲染后的静态断言，没有用户交互。但接下来要测的 `LoginPage` 需要模拟"输入邮箱""点击提交"这类操作，这时候需要选择触发方式。

RTL 生态里有两种触发事件的方式：

```
fireEvent.click(button)
  → 直接在 DOM 上触发一个 click 事件
  → 跳过了浏览器真实的事件序列（真实点击其实是
     focus → mousedown → mouseup → click 这一串）

userEvent.click(button)
  → 来自 @testing-library/user-event 包
  → 完整模拟真实用户操作会触发的所有底层事件
  → 更接近真实浏览器行为，能测出只在完整事件序列下才会
     暴露的问题（比如某个 onBlur 校验逻辑）
```

**因此，我们使用 `userEvent`，不用 `fireEvent`。**



### 5. 遇到不该真实执行的代码——认识 Mock

以`LoginPage` 组件的测试为例。要测的场景包括"提交成功"和"提交失败"。但测试运行时， 如果真的去调用登录 API：

- 会真的发一个 HTTP 请求出去，测试环境不一定有后端可连，测试会变慢、 变得不稳定（今天数据库有这条数据，明天可能没有）。
- 登录成功后 `LoginPage` 会调用 `useAuthStore` 的 `setAuth`，这个函数 内部会写 `localStorage`——测试环境里不应该真的产生这种副作用，而且 没法控制"我现在就是要测登录失败的场景"这种特定状态。

**Mock（模拟）** 就是解决这个问题的手段：把某个模块的真实实现， 替换成一个完全可控的假实现。测试时不再依赖真实网络、真实 store， 而是自己决定"这次调用返回什么""这次调用抛出什么错误"。

#### 5.1 Mock 的边界：什么该 Mock，什么不该

```
✅ 应该 Mock：
  - API 调用（不能在测试里真正发 HTTP 请求）
  - Zustand store（隔离测试，控制初始状态，避免真实写 localStorage）
  - 路由 hook（useNavigate/useLocation，测试环境没有真实浏览器历史栈）

❌ 不应该 Mock：
  - React 组件本身的渲染逻辑
  - Zod 验证（这是业务逻辑，Mock 掉就等于没测这部分逻辑）
  - RHF 表单行为（同样是业务逻辑，必须真实测试）
```

判断标准很简单：**如果 Mock 掉的是"会产生外部副作用或依赖外部环境 的东西"，就该 Mock；如果 Mock 掉的是"你正想验证对不对的业务逻辑 本身"，就不该 Mock**——Mock 了业务逻辑，测试就只是在验证"我 mock 的假数据符合预期"，没有验证任何真实代码。

#### 5.2 `vi.mock` 怎么用

Vitest 提供 `vi.mock()` 来替换一个模块的导出内容：

```ts
vi.mock("@/api", () => ({
  authApi: {
    login: vi.fn(),
  },
}));
```

这行代码告诉 Vitest：这个测试文件里任何地方 `import { authApi } from "@/api"`，都不要真正加载那个文件，而是返回我这里提供的假对象。

`vi.fn()` 创建一个"可追踪的假函数"——本身默认什么也不做、返回 `undefined`，但可以事后指定它的返回值（`mockResolvedValueOnce`、 `mockReturnValue`），也可以检查它有没有被调用过、调用时传了什么参数 （`toHaveBeenCalledWith`）。

有一个重要的执行时机问题：`vi.mock()` 会被 Vitest **提升 （hoist）到文件最顶部**，比文件里所有的 `const`/`let` 声明都先执行。 正常情况下如果在 `vi.mock` 的工厂函数里引用一个外部变量，会因为 提升导致"变量还没初始化就被访问"而报错。但 Vitest 对**以 `mock` 开头命名的变量**做了特殊放行，允许提前引用。因此，测试 代码里的变量（比如 `mockNavigate`、`mockSetAuth` ）都必须用 `mock` 前缀命名。这不是随意的命名习惯，换成别的名字（比如 `navigateSpy`）会直接报错。

> 注意：项目里 store 的消费方式，决定了怎么 Mock 它
>
> `LoginPage` 里这样用 `useAuthStore`：
>
> ```tsx
> const { setAuth } = useAuthStore();
> ```
>
> 这是不带 selector、调用时直接解构整个返回对象的写法（项目里所有 组件都是这个写法）。所以 Mock 时可以让 `useAuthStore` 无论被怎么 调用，都固定返回同一个对象，不需要处理传参：
>
> ```ts
> vi.mock("@/stores/authStore", () => ({
>   useAuthStore: vi.fn(() => ({
>     setAuth: vi.fn(),
>   })),
> }));
> ```

#### 5.3 写 LoginPage 测试

`LoginPage`组件里有个bug需要修复一下：

需要在 `<form>` 标签上加 `noValidate`，把浏览器原生校验彻底关掉，让 Zod + RHF 完全接管校验逻辑：

```tsx
<form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5">
```

这不只是为了让测试通过，**这是使用 React Hook Form 时的标准做法**：只要输入框用了 `type="email"`、`type="number"` 之类带原生校验规则的类型，且打算完全用 RHF/Zod 自己的校验和错误提示 UI，就应该给 `<form>` 加 `noValidate`。不加的话，真实用户在某些浏览器里点提交时，可能会先看到浏览器自带的原生校验气泡提示，而不是精心设计的错误提示样式，跟自定义 UI 冲突。

新建 `src/test/pages/LoginPage.test.tsx`：

```tsx
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import LoginPage from "@/pages/LoginPage";

// Mock 路由 hook（LoginPage 里用了 useNavigate 和 useLocation）
// vi.importActual 保留 react-router-dom 里其他真实导出（比如 MemoryRouter 本身）
// 只替换 useNavigate/useLocation 这两个 hook
const mockNavigate = vi.fn();
vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual("react-router-dom");
  return {
    ...actual,
    useNavigate: () => mockNavigate,
    useLocation: () => ({ state: null, pathname: "/login" }),
  };
});

// Mock authApi：避免真实发 HTTP 请求
vi.mock("@/api", () => ({
  authApi: {
    login: vi.fn(),
  },
}));

// Mock authStore：避免真实写 localStorage
const mockSetAuth = vi.fn();
vi.mock("@/stores/authStore", () => ({
  useAuthStore: vi.fn(() => ({
    setAuth: mockSetAuth,
  })),
}));

const renderLoginPage = () =>
  render(
    <MemoryRouter>
      <LoginPage />
    </MemoryRouter>
  );

describe("LoginPage", () => {
  beforeEach(() => {
    // 每个测试前清除所有 mock 的调用记录
    // 避免上一个测试用例的调用历史影响下一个（比如上一个测试
    // 断言过 login 被调用一次，这个记录不清除会累加到下一个测试里）
    vi.clearAllMocks();
  });

  it("空表单提交时应该显示验证错误", async () => {
    renderLoginPage();
    const user = userEvent.setup();

    // 直接点提交，不填任何内容
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    // RHF + Zod 验证失败，应该显示错误提示
    // 这里必须用 waitFor：Zod resolver 内部走的是 Promise 链，
    // 即使校验规则本身是同步判断（比如 min(1)），从触发校验到
    // 错误信息真正写回 DOM 之间仍然隔着至少一个微任务队列的延迟，
    // 直接同步断言会因为 DOM 还没更新而失败
    await waitFor(() => {
      expect(screen.getByText(/password is required/i)).toBeInTheDocument();
    });
  });

  it("输入无效邮箱格式时应该显示格式错误", async () => {
    renderLoginPage();
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/email/i), "not-an-email");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    await waitFor(() => {
      expect(screen.getByText(/invalid email/i)).toBeInTheDocument();
    });
  });

  it("填写正确后点击提交应该调用 authApi.login", async () => {
    // 让 Mock 的 login 函数这一次返回一个成功结果
    const { authApi } = await import("@/api");
    vi.mocked(authApi.login).mockResolvedValueOnce({
      token: "fake-token",
      user: { id: 1, username: "testuser", email: "test@example.com", role: "User" },
    } as never);

    renderLoginPage();
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/email/i), "test@example.com");
    await user.type(screen.getByLabelText(/password/i), "password123");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    await waitFor(() => {
      // 验证 login 确实被调用，且传了正确的参数
      expect(authApi.login).toHaveBeenCalledWith({
        email: "test@example.com",
        password: "password123",
      });
    });
  });

  it("API 返回错误时应该显示服务端错误信息", async () => {
    const { authApi } = await import("@/api");
    // 让 Mock 的 login 函数这一次抛出一个错误，模拟服务端返回失败
    vi.mocked(authApi.login).mockRejectedValueOnce(
      new Error("Invalid email or password")
    );

    renderLoginPage();
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/email/i), "test@example.com");
    await user.type(screen.getByLabelText(/password/i), "wrongpassword");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/invalid email or password/i)
      ).toBeInTheDocument();
    });
  });
});
```

运行：

```bash
npm test
```



### 6. 同一个 Mock 在不同测试里需要不同状态

以`ProtectedRoute` 为例， 它的行为是：已登录就渲染子页面，没登录就跳转到 `/login`。

如何控制"是否已登录"的状态？这依赖 `useAuthStore` 里的 `isAuthenticated()`。

问题是 `vi.mock` 写在文件顶部，对整个文件的所有测试用例生效一次。 但"未登录"和"已登录"是两个测试用例，需要 `isAuthenticated()` 在 不同测试里返回不同的值。

解决方式：Mock 时不直接写死返回值，而是让它返回一个独立声明的 `vi.fn()`，测试运行时再用 `mockReturnValue()` 动态指定这次要返回 什么：

```ts
const mockIsAuthenticated = vi.fn();
vi.mock("@/stores/authStore", () => ({
  useAuthStore: vi.fn(() => ({
    isAuthenticated: mockIsAuthenticated,
  })),
}));

// 测试里再决定这次返回什么
mockIsAuthenticated.mockReturnValue(false); // 模拟未登录
mockIsAuthenticated.mockReturnValue(true);  // 模拟已登录
```

写 ProtectedRoute 测试

新建 `src/test/components/ProtectedRoute.test.tsx`：

```tsx
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import ProtectedRoute from "@/components/ProtectedRoute";

const mockIsAuthenticated = vi.fn();
vi.mock("@/stores/authStore", () => ({
  useAuthStore: vi.fn(() => ({
    isAuthenticated: mockIsAuthenticated,
  })),
}));

// 辅助：渲染一个包含 ProtectedRoute 的路由结构
// initialEntries 模拟初始 URL，ProtectedRoute 包裹一个假的受保护页面
const renderWithRoute = (initialPath: string) =>
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/login" element={<div>Login Page</div>} />
        <Route element={<ProtectedRoute />}>
          <Route path="/protected" element={<div>Protected Content</div>} />
        </Route>
      </Routes>
    </MemoryRouter>
  );

describe("ProtectedRoute", () => {
  it("未登录时应该重定向到登录页", () => {
    mockIsAuthenticated.mockReturnValue(false);

    renderWithRoute("/protected");

    expect(screen.getByText("Login Page")).toBeInTheDocument();
    expect(screen.queryByText("Protected Content")).not.toBeInTheDocument();
  });

  it("已登录时应该渲染受保护的页面内容", () => {
    mockIsAuthenticated.mockReturnValue(true);

    renderWithRoute("/protected");

    expect(screen.getByText("Protected Content")).toBeInTheDocument();
    expect(screen.queryByText("Login Page")).not.toBeInTheDocument();
  });
});
```

运行：

```bash
npm test
```



### 7. 覆盖率报告

现在有了三个组件的测试，但项目里远不止这三个组件。与其凭感觉猜 "是不是测得差不多了"，不如让工具直接告诉哪些文件、哪些代码分支完全没被任何测试执行过。这就是覆盖率（coverage）报告要做的事。

Vitest 本身不内置覆盖率统计能力，需要单独装一个 provider：

```bash
npm install -D @vitest/coverage-v8
```

不装这个包直接跑覆盖率命令，会在运行时直接报错提示缺少依赖。

加运行脚本

`package.json` 的 `scripts` 补上：

```json
{
  "scripts": {
    "test": "vitest",
    "test:coverage": "vitest --coverage"
  }
}
```

运行覆盖率报告：

```bash
npm run test:coverage
```

终端会显示每个文件的覆盖率百分比，同时生成 `coverage/` 目录。 这一步不是为了追求某个百分比数字达标，而是让你看到**哪些代码路径 还没被覆盖**，为后续要不要继续补测试提供依据。



### 8. 本地验证

```bash
npm test
```

三个测试文件应该全部通过（绿色）：

```
✓ src/test/components/CarCard.test.tsx (4)
✓ src/test/pages/LoginPage.test.tsx (4)
✓ src/test/components/ProtectedRoute.test.tsx (2)
```



### 9. Git 提交

```bash
git add .
git commit -m "test: setup vitest + RTL, add tests for CarCard, LoginPage, ProtectedRoute"
git push -u origin feature/v3-frontend-tests

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-frontend-tests \
  -m "merge: feature/v3-frontend-tests into develop"
git push origin develop

# 删除功能分支
git branch -d feature/v3-frontend-tests
git push origin --delete feature/v3-frontend-tests
```



### Step 68 完成状态

```
概念理解：
✅ Vitest 是什么——测试运行器，负责发现/执行测试、汇总结果
✅ jsdom 是什么——用 JS 模拟浏览器 DOM，让 Node 环境能渲染组件
✅ RTL 是什么——渲染组件 + 提供用户视角的查询方法，禁止访问组件内部实现
✅ 查询优先级：getByRole > getByLabelText > ... > getByTestId（最后手段）
✅ userEvent vs fireEvent：userEvent 模拟完整真实事件序列，优先使用
✅ Mock 是什么——把有外部副作用/依赖外部环境的模块替换成可控假实现
✅ Mock 边界：API/Store/路由 hook 该 Mock，业务逻辑（Zod/RHF）不该 Mock
✅ vi.mock 会被提升到文件顶部，mock 前缀命名是 Vitest 对此的特殊放行规则
✅ vi.mocked().mockReturnValue：同一 Mock 在不同测试用例间切换返回值

环境搭建（按需逐步安装，非一次性装全）：
✅ vitest + jsdom（跑通最基础的 sanity test）
✅ @testing-library/react + user-event + jest-dom（测 CarCard）
✅ @vitest/coverage-v8（跑覆盖率报告）
✅ vite.config.ts / tsconfig.json / package.json 逐步补齐对应配置

测试覆盖：
✅ CarCard：渲染车辆信息、无图片占位、有图片渲染、highlight 高亮
✅ LoginPage：空表单验证、无效邮箱格式、正确提交调用 API、API 错误显示
✅ ProtectedRoute：未登录重定向、已登录正常渲染

✅ npm test 全部通过
✅ Git commit + 合并回 develop 完成
```





## Step 69 · Playwright 端到端测试

### 这一步要做什么

Step 68 建立的 RTL 测试，测的是"单个组件在被隔离的环境里，行为对不对"—— `LoginPage` 组件测试里，API 和 store 全部是 Mock 出来的假的，测试只关心 "点击按钮后，这个组件自己的状态变化对不对"。

但有一类问题，RTL 从设计上就回答不了：**用户从登录到发布一辆车、 等待审核、被别人下单，这一整条链路，串起来到底走不走得通？** 这中间要经过好几个页面、真实的后端 API、真实的数据库读写，任何一环 出问题都会导致用户卡住。RTL 测的是"零件合格",这一步要测的是 "整台机器装起来能不能开"。



### 1. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-e2e-tests
git push -u origin feature/v3-e2e-tests
```



### 2. Playwright概述

RTL 测试运行在 jsdom 这个"假浏览器"里，Mock 掉了 API 和路由， 所以能跑得飞快（毫秒级），但它看不到真实后端、真实数据库、真实网络请求。

可以使用Playwright库来处理测试需要的浏览器服务。

**Playwright 是微软开发的浏览器自动化工具**, 核心能力是：它会真的启动一个浏览器 （Chromium/Firefox/WebKit），像真实用户一样打开你的应用，点击、 输入、跳转页面，全程不 Mock 任何东西——前端要连真实运行的 `localhost:5173`，后端要连真实运行的 `localhost:5065`，数据要真的写进数据库。这类测试叫**端到端测试（End-to-End，简称 E2E）**。

```
RTL（单元/组件级）：
  → 测试单个组件的行为
  → 快（毫秒级）
  → Mock 了 API 和路由

Playwright E2E（端到端）：
  → 启动真实浏览器，访问真实运行的应用
  → 模拟真实用户操作（点击、输入、导航）
  → 验证完整的用户旅程
  → 慢（秒级）但覆盖了所有层（前端 + 后端 + 数据库）
```

两者不是谁取代谁，是分工：RTL 覆盖数量多、跑得快的组件级校验， Playwright 覆盖少而关键的几条完整用户旅程，是整个测试体系的最后一道防线——它不关心内部实现，只关心"用户能不能完成他想完成的事"。

我们设计的完整链路包括5个核心E2E测试：

   - 测试1：注册 → 看到验证邮件提示

   - 测试2：登录 → 填写车辆 → 提交审核

   - 测试3：Admin 审核通过（article + filter 定位，基于真实 DOM 结构）

   - 测试4：买家下单

   - 测试5：卖家查看销售订单



### 3. 测试数据污染

E2E 测试要操作真实数据库， 如果测试 1 注册了 `test@example.com`，测试 2 又想注册同一个邮箱， 后端会因为"邮箱已存在"直接拒绝，测试 2 就会莫名其妙地失败—— 而且这个失败跟测试 2 本身的逻辑毫无关系，纯粹是数据冲突。

如果多个测试共用同一辆车（比如都对同一个 `carId` 操作），执行顺序 一旦变化（比如某次测试 3 先跑，把车审核通过了；测试 4 本来期望这辆车 还是"待审核"状态），测试结果就会随执行顺序摇摆不定。

**解决方案：每个测试自己生成一份独一无二的测试数据，不共用、 不依赖预先塞好的固定数据（Seed 数据）。**

比如：

```typescript
// 用时间戳后6位生成唯一标识（完整时间戳太长，会超过用户名长度限制）
const uid = Date.now().toString().slice(-6);
const email = `test-${uid}@example.com`;
const username = `user${uid}`;
```

只取时间戳的后 6 位而不是完整时间戳，是因为后端对 username 字段 通常有长度限制（下面会看到限制在 20 字符左右），完整的 13 位时间戳 拼上前缀很容易超限。这样处理后，每次运行测试，每个测试用例内部 生成的数据都跟其他测试、跟上一次运行的数据完全不重叠，测试之间 彻底隔离。



### 4. 重复的定位器和操作

E2E 测试里，几乎每个测试用例都要先登录一次。如果每个测试文件里 都直接手写登录逻辑，比如：

```typescript
await page.fill('[name="email"]', email);
await page.fill('[name="password"]', "Test@123456");
await page.click('button[type="submit"]');
```

这样写有一个隐患：如果登录按钮的文字以后从 "Sign In" 改成了 "Log In"，或者 email 输入框换了个 `name` 属性，所有用到登录操作的 测试文件都要跟着改一遍，改一处漏一处的风险很高。因此，可以使用POM来解决。

**Page Object Model（POM）是什么？**

**POM 就是把某个页面的定位器和操作封装进一个类里，测试代码只调用 类的方法，不直接接触底层的选择器细节：**

```typescript
class LoginPage {
  async login(email: string, password: string) {
    await this.page.getByLabel("Email").fill(email);
    await this.page.getByLabel("Password").fill(password);
    await this.page.getByRole("button", { name: /sign in/i }).click();
  }
}
```

以后按钮文字变了，只需要改 `LoginPage` 类里这一处，所有调用 `loginPage.login(...)` 的测试自动跟着修复，不需要挨个测试文件去改。

**哪些页面值得抽 POM ？**

**只有当一个页面的操作会被多个测试复用时，才值得花力气抽象成类。** 比如这一步里 `LoginPage` 几乎每个测试都要用到，值得抽。但像发布车辆、 下单这些页面的操作，本步骤里只有单个测试用到一次，直接把定位器 写在测试文件里就够了。



### 5. 安装 Playwright，配置运行方式

```bash
cd uucars-web
npm install -D @playwright/test
npx playwright install chromium
```

这里只装 Chromium 一个浏览器内核，不装 Firefox、WebKit 全套。 Chromium 已经覆盖了绝大多数用户实际使用的浏览器内核。

在 `uucars-web/` 根目录新建 `playwright.config.ts`：

```typescript
import { defineConfig } from "@playwright/test";

export default defineConfig({
  // 测试文件根目录
  testDir: "./e2e",

  // 生成 HTML 测试报告，跑完后可以用 npx playwright show-report 查看
  reporter: "html",

  // 串行执行，不并行
  // 原因：多个测试共用 Admin 账号，并行时会产生状态冲突
  // （比如测试3审核了测试4准备的车辆，导致测试4流程出错）
  fullyParallel: false,
  workers: 1,

  // CI 环境下禁止 only（防止忘记移除 test.only 导致其他测试没跑）
  forbidOnly: !!process.env.CI,

  // 失败时不重试（重试会掩盖不稳定的测试）
  retries: 0,

  // 单个测试的超时时间：30秒
  timeout: 30000,

  use: {
    baseURL: "http://localhost:5173",

    // 失败时自动截图，保存在 test-results/ 目录
    // 截图是 E2E 调试的关键工具——失败时能看到浏览器当时的状态
    screenshot: "only-on-failure",

    trace: "on-first-retry",
  },

  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
});
```

`fullyParallel: false` + `workers: 1` 这两项是专门针对本步骤测试 场景做的取舍：后面测试 3、4、5 都会用同一个 Admin 账号登录去审核 车辆，如果多个测试并行跑，Admin 账号在同一时刻被多个测试同时操作， 测试 3 可能会审核到本该属于测试 4 的车辆——这不是 Playwright 本身 的问题，是"共用一个账号"这个设计决策带来的约束，串行执行是用 牺牲一点速度换取结果的确定性。

`tsconfig.node.json`配置文件里包含这个文件

```json
{
 ...
 ,
  "include": ["vite.config.ts", "playwright.config.ts"]
}
```



### 第六步：写第一个 POM——LoginPage

新建 `uucars-web/e2e/pages/LoginPage.ts`：

```typescript
import { type Page } from "@playwright/test";

export class LoginPage {
  constructor(private readonly page: Page) {}

  async goto() {
    await this.page.goto("/login");
  }

  async login(email: string, password: string) {
    await this.page.getByLabel("Email").fill(email);
    await this.page.getByLabel("Password").fill(password);
    await this.page.getByRole("button", { name: /sign in/i }).click();
  }

  // 登录并等待跳转到首页（登录成功的标志）
  async loginAndWait(email: string, password: string) {
    await this.goto();
    await this.login(email, password);
    await this.page.waitForURL("/");
  }
}
```

这里 `getByLabel("Email")`、`getByLabel("Password")` 依赖的是页面上 label 标签的实际文字，跟 Step 68 RTL 里查询优先级的道理是一致的—— 优先用用户能感知的方式定位元素。写这个文件之前，建议对照真实的 `LoginPage.tsx` 源码，把 label 文案抄一遍，而不是凭空假设文字 一定是 "Email"、"Password" 这两个词，避免因为文案对不上导致 后面所有测试从第一步登录就失败。



### 7. 测试数据——写 API 辅助函数

**为什么不干脆都走 UI 操作？**

测试 3（Admin 审核）、测试 4（买家下单）、测试 5（卖家查看订单） 这几个场景，都需要先有一辆"已经提交审核"甚至"已经审核通过"的车 作为前置条件。如果每个测试都从"注册账号 → 登录 → 填写表单 → 上传图片 → 提交审核"这一整套 UI 操作走一遍才能进入测试真正关心的 那一步，E2E 测试本身已经很慢，会被这些重复的前置准备工作拖得 更慢，而且这些步骤不是当前测试真正要验证的点——注册流程已经在 测试 1 里专门测过了，不需要在测试 3、4、5 里重复验证一遍。

**所以：跟当前测试真正想验证的行为无关的前置数据，走 API 直接创建；只有测试本身关心的那部分操作，才走 UI。**

新建 `uucars-web/e2e/helpers/api.ts`：

```typescript
import { type APIRequestContext } from "@playwright/test";

const BASE_URL = "http://localhost:5065";

// 注册用户并验证邮箱
// 为什么通过 API 而不是走 UI？
// 节省时间：E2E 测试本身已经够慢了，准备数据尽量走 API
// UI 注册流程在测试1里专门测，其他测试不需要重复这个步骤
export async function createAndVerifyUser(
  request: APIRequestContext,
  email: string,
  password = "Test@123456"
) {
  // 从邮箱前缀截取 username，截短到合理长度避免超过字段长度限制
  const username = email.split("@")[0].slice(0, 20);

  // 1. 注册
  await request.post(`${BASE_URL}/auth/register`, {
    data: { email, username, password },
  });

  // 2. 取出验证 Token（走测试辅助接口，不走邮件）
  const tokenRes = await request.get(
    `${BASE_URL}/auth/test-verification-token?email=${encodeURIComponent(email)}`
  );
  const { token } = await tokenRes.json();

  // 3. 验证邮箱
  await request.get(`${BASE_URL}/auth/verify-email?token=${token}`);

  return { email, password, username };
}

// 登录并拿到 JWT Token（供需要认证的 API 调用使用）
export async function loginAndGetToken(
  request: APIRequestContext,
  email: string,
  password = "Test@123456"
): Promise<string> {
  const res = await request.post(`${BASE_URL}/auth/login`, {
    data: { email, password },
  });
  const body = await res.json();
  return body.data.token;
}
```

`email.split("@")[0].slice(0, 20)` 这行需要留意一下：邮箱前缀本身 如果已经比较长（比如 `test-seller2-123456`），截到 20 字符是留出的 安全余量，实际动手前最好核对一下后端对 username 字段设的具体长度 限制，跟这个截断值对上号。

> **`/auth/test-verification-token` 这个接口现在还不存在**， 下一步在后端新建它。



### 8. 后端新增一个只在开发环境暴露的接口

正常的邮箱验证流程，是后端生成一个 Token，通过邮件发给用户， 用户点邮件里的链接完成验证。但 E2E 测试运行的环境（本地、CI） 通常没有真实可用的邮件服务，测试代码没办法去"收邮件"拿到这个 Token。所以需要一个后门：直接用邮箱去查这个 Token 是什么，跳过 "发邮件、收邮件"这一步。

**这个接口必须只在开发环境存在，生产环境绝对不能暴露**—— 一旦生产环境也能通过邮箱查到任意用户的验证 Token，相当于给了 一个绕过邮箱验证的攻击入口。

**第一步：在 `UserService.cs` 加入查询方法**

```csharp
// 仅供 E2E 测试使用：根据邮箱直接查询邮箱验证 Token
// 生产环境里这个 Token 只会通过邮件发送，不会通过 API 暴露
public async Task<string?> GetEmailConfirmationTokenAsync(
    string email,
    CancellationToken cancellationToken = default)
{
    var user = await _userRepository.GetByEmailAsync(
        email.ToLower(), cancellationToken);

    // 用户不存在，或已经验证过（Token 已消费）
    if (user == null || user.EmailConfirmed)
        return null;

    return user.EmailConfirmationToken;
}
```

**第二步：在 `AuthController.cs` 注入 `IWebHostEnvironment`**

`IWebHostEnvironment` 是 ASP.NET Core 内置的服务，用来判断当前 运行环境是 Development、Staging 还是 Production，正是用来做 "仅开发环境暴露"这层判断的关键依赖：

```csharp
private readonly IWebHostEnvironment _environment; // ✅ 新增

public AuthController(
    UserService userService,
    RefreshTokenService refreshTokenService,
    IWebHostEnvironment environment, // ✅ 新增
    ILogger<AuthController> logger)
{
    _userService = userService;
    _refreshTokenService = refreshTokenService;
    _environment = environment; // ✅ 新增
    _logger = logger;
}
```

**第三步：在 `AuthController.cs` 加入接口**

```csharp
// GET /auth/test-verification-token?email=xxx
// ⚠️ 仅开发环境：供 E2E 测试绕过邮件验证
// 非开发环境返回 404，和接口不存在完全一样
[HttpGet("test-verification-token")]
public async Task<IActionResult> GetTestVerificationToken(
    [FromQuery] string email,
    CancellationToken cancellationToken)
{
    if (!_environment.IsDevelopment())
        return NotFound();

    var token = await _userService.GetEmailConfirmationTokenAsync(
        email, cancellationToken);

    if (token == null)
        return NotFound();

    return Ok(new { token });
}
```

刻意让非开发环境返回 404，而不是返回 403（禁止访问）之类更明确的 状态码，是为了让这个接口在生产环境看起来"就像不存在"，不暴露 "这里其实有一个被拦截的接口"这个信息，减少攻击者的探测线索。

**验证接口正常（用 Scalar）：**

先注册一个用户但不验证邮箱，然后：

```
GET http://localhost:5065/auth/test-verification-token?email=该邮箱
```

应该返回 `{ "token": "xxxxx" }`。



### 9. 编写核心 E2E 测试

与 RTL 不同，E2E 测试面向已经运行的真实页面。页面跳转目标、状态文字和容器标签都应依据真实 DOM 和实际页面行为确定，不应只根据组件源码推测。

#### 9.1 先解决一个通用问题：POM 里"登录后跳去哪"不是写死的

在写具体测试之前，先看一眼 `LoginPage.ts` 这个 POM 里 `loginAndWait` 方法：

```typescript
async loginAndWait(email: string, password: string) {
  await this.goto();
  await this.login(email, password);
  await this.page.waitForURL("/");
}
```

这里把"登录后跳转到哪"写死成了根路径 `"/"`。这个假设对普通用户 （卖家、买家）成立，但用 Admin 账号登录——而 `LoginPage.tsx` 的真实逻辑是 Admin 登录后跳转到 `/admin`，不是 `/`。如果不处理这个 差异，凡是 Admin 登录的测试都会在这一行死等一个永远不会发生的跳转， 直到 30 秒超时。

修改 `e2e/pages/LoginPage.ts`，把这个参数开放出来。

```ts
// e2e/pages/LoginPage.ts
import { type Page } from "@playwright/test";

export class LoginPage {
  constructor(private readonly page: Page) {}

  async goto() {
    await this.page.goto("/login");
  }

  async login(email: string, password: string) {
    await this.page.getByLabel("Email").fill(email);
    await this.page.getByLabel("Password").fill(password);
    await this.page.getByRole("button", { name: /sign in/i }).click();
  }

  // expectedUrl 默认还是 "/"，普通用户登录不用改调用方式
  // Admin 登录时传 "/admin"，跳过去哪由调用方决定，不由 POM 自己假设
  async loginAndWait(
    email: string,
    password: string,
    expectedUrl: string | RegExp = "/"
  ) {
    await this.goto();
    await this.login(email, password);
    await this.page.waitForURL(expectedUrl);
  }
}
```

#### 9.2 测试1：注册流程

这是唯一一个完整走 UI 注册流程的测试，其他测试的账号准备都会走 API（下面会讲原因），所以先写这一个，确认 Playwright、后端、前端 三者真的能联动起来：

新建 `uucars-web/e2e/flows.spec.ts`, 并编写第一个测试流程：

```ts
import { test, expect } from "@playwright/test";

test.describe("核心用户流程", () => {

  // ── 测试1：注册流程 ────────────
  test("测试1：用户注册并收到验证提示", async ({ page }) => {
    const uid = Date.now().toString().slice(-6);
    const email = `test-reg-${uid}@example.com`;

    await page.goto("/register");

    await page.getByLabel("Username").fill(`user${uid}`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("Test@123456");
    await page.getByRole("button", { name: /create account/i }).click();

    // 注册成功后应该显示"请检查邮箱"的提示
    await expect(page.getByText(/check your email/i)).toBeVisible({
      timeout: 10000,
    });
  });

})
```

注意一点：后面几个测试都会连续调用 注册、登录接口，如果后端配置了基于 IP 的限流策略（Rate Limiting）， 连续跑 5 个测试累积的请求次数有可能撞到限流阈值，导致后面某个测试 莫名其妙地登录失败——这不是测试代码或应用逻辑的问题，而是限流策略 本身在本地高频测试场景下过于敏感。本地跑 E2E 之前，可以考虑把 限流阈值临时调大，或者给测试环境单独放宽限流规则。

运行测试

```bash
# 有头模式（能看到浏览器操作过程，调试时用）
npm run e2e:headed
```

#### 9.3 测试2：卖家发布车辆并提交审核

卖家发布车辆并提交审核:

- 创建车辆时，车辆标题不宜写成固定字符串，比如"2020 Toyota Corolla Test Car"。每个测试要用 `uid` 生成独立数据、避免污染。每跑一次测试，数据库里就会多一条标题完全相同的记录。等跑过几次之后，如果测试改用标题文字去定位这辆车，会因为匹配到多个同名元素而报错。
- 草稿创建成功后跳到编辑页时，URL 里已经带了车辆的 id，顺手从 URL 里取出真实的 carId

- 点击"Submit for review"之后，页面**跳转**去了 `/profile/listings?page=1`, 创建的车辆都是通过独立的组件`ListingCard`渲染的：

    ```tsx
    export default function ListingCard({...}: ListingCardProps) {
      return (
        <div
          className="block group w-full max-w-sm mx-auto p-4 border overflow-hidden card-hover"
          ...
        >
    ```

    但是容器是普通 `<div>`，没有可用 的语义化 role，需要靠 `data-testid` 兜底定位。

    ```tsx
    <div
      data-testid={`listing-card-${car.id}`}  {/* ✅ 新增，供 E2E 测试定位 */}
      className="block group w-full max-w-sm mx-auto p-4 border overflow-hidden card-hover"
      ...
    >
    ```

编写测试2的测试逻辑：

```ts
import { test, expect } from "@playwright/test";
import { LoginPage } from "./pages/LoginPage";
import { createAndVerifyUser } from "./helpers/api";

test.describe("核心用户流程", () => {
  // ── 测试1：注册流程 ────────────
  ...


  test("测试2：卖家发布车辆并提交审核", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);
    const email = `test-seller-${uid}@example.com`;
    await createAndVerifyUser(request, email);

    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(email, "Test@123456");

    await page.goto("/cars/new");

    // 标题拼上 uid，避免多次运行产生标题完全相同的重复数据
    await page.getByLabel("Title").fill(`2020 Toyota Corolla Test Car ${uid}`);
    await page.getByLabel("Brand").fill("Toyota");
    await page.getByLabel("Model").fill("Corolla");
    await page.getByLabel("Year").fill("2020");
    await page.getByLabel("Price ($)").fill("18000");
    await page.getByLabel("Mileage (km)").fill("35000");

    await page.getByRole("button", { name: /create draft/i }).click();

    // 草稿创建成功后跳转到编辑页，顺手从 URL 里取出真实的 carId
    await page.waitForURL(/\/cars\/(\d+)\/edit/);
    const carId = page.url().match(/\/cars\/(\d+)\/edit/)?.[1];

    await page.getByRole("button", { name: /submit for review/i }).click();

    // 提交后会真正跳转到列表页
    await page.waitForURL(/\/profile\/listings/);

    // 用 carId 精确定位到这张卡片，确认状态徽标显示的真实文字 "Pending"
    const listingCard = page.getByTestId(`listing-card-${carId}`);
    await expect(listingCard).toBeVisible({ timeout: 10000 });
    await expect(listingCard.getByText("Pending")).toBeVisible();
  });
})
```

#### 9.4 测试3：Admin 审核车辆通过

 `AdminPendingPage.tsx` 的真实结构：

- 每辆待审核的车渲染在一个普通的 `<div>` 里 （`<div className="flex flex-col gap-3 rounded-...">`）
- 没有用 `<article>` 这类带隐式语义化 role 的标签，`<div>` 里同时包含标题 文字和右边的操作按钮（Approve / Reject / Remove）。

这个结构决定了两件事：第一，定位 Approve 按钮不能直接全局搜索 "名字叫 Approve 的按钮"，如果待审核列表里同时存在好几辆车，页面 上会有好几个 "Approve" 按钮，必须先精确定位到"这辆车"对应的那个 容器，再到这个容器内部去找按钮。第二，因为容器是普通 `<div>`， 没有可用的语义化 role，跟测试 2 一样，需要靠 `data-testid` 兜底。

打开 `AdminPendingPage.tsx`，给渲染每辆车的这个 `<div>` 加一行：

```tsx
<div
  key={car.id}
  data-testid={`pending-car-${car.id}`}  {/* ✅ 新增，供 E2E 测试定位 */}
  className="flex flex-col gap-3 rounded-[var(--radius-lg)] border p-4 sm:flex-row sm:items-center sm:justify-between"
  style={{
    backgroundColor: "var(--color-surface)",
    borderColor: "var(--color-border)",
    boxShadow: "var(--shadow-card)",
  }}
>
```

编写测试逻辑代码，得用上前面为 Admin 场景专门开放的 `expectedUrl` 参数——Admin 登录后跳转的是 `/admin`，不是默认的 `"/"`：

```ts
import { test, expect } from "@playwright/test";
import { LoginPage } from "./pages/LoginPage";
import { createAndVerifyUser, loginAndGetToken } from "./helpers/api";

const ADMIN_EMAIL = "admin@uucars.com";
const ADMIN_PASSWORD = "Admin@123456";
const API = "http://localhost:5065";

test.describe("核心用户流程", () => {
  // ── 测试1：注册流程 ────────────
  ...

  // ── 测试2：卖家发布车辆并提交审核 ────────────
  ...

  test("测试3：Admin 审核车辆通过", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);
    const sellerEmail = `test-seller2-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);

    // 通过 API 创建并提交车辆（这不是这个测试的测试点，走 UI 浪费时间）
    const carRes = await request.post(`${API}/cars`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: {
        title: `Admin Test Car ${uid}`,
        brand: "Honda",
        model: "Civic",
        year: 2019,
        price: 15000,
        mileage: 60000,
      },
    });
    const carId = (await carRes.json()).data.id;

    await request.post(`${API}/cars/${carId}/submit`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });

    // Admin 登录后跳转到 /admin，不是根路径，显式传第三个参数
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(ADMIN_EMAIL, ADMIN_PASSWORD, "/admin");

    // 用 carId 拼出的 data-testid 精确定位到这张卡片，再在里面找 Approve 按钮
    const carCard = page.getByTestId(`pending-car-${carId}`);

    await expect(carCard).toBeVisible({ timeout: 10000 });

    await carCard.getByRole("button", { name: /approve/i }).click();

    // 审核通过后车辆从待审核列表消失
    await expect(carCard).not.toBeVisible({ timeout: 10000 });
  });
})
```

测试 3、4、5 都用固定账号 `admin@uucars.com` / `Admin@123456` 登录， 这依赖本地数据库里本来就有这个 Admin 种子账号。

#### 9.5 测试4：买家下单

写断言之前先确认一下确认下单弹窗的真实文案：标题是 **"Confirm Purchase"**，正文是 **"You are about to purchase [车辆标题] for $[价格]. This action cannot be undone."**，确认按钮上的文字同样是 "Confirm Purchase"。

这里有个需要留意的地方：**标题和确认按钮用的是同一句话**，如果 断言直接写 `getByText(/confirm purchase/i)`，页面上同时存在标题和 按钮两处都含这段文字，会匹配到多个元素报错。所以断言应该挑正文 段落里那句更独特、不会跟按钮文字重复的话（"you are about to purchase"），而不是标题；点击确认按钮时，用 `getByRole("button", ...)` 把范围限定在按钮上，就不会跟纯文本的标题混淆：

```tsx
import { test, expect } from "@playwright/test";
import { LoginPage } from "./pages/LoginPage";
import { createAndVerifyUser, loginAndGetToken } from "./helpers/api";

const ADMIN_EMAIL = "admin@uucars.com";
const ADMIN_PASSWORD = "Admin@123456";
const API = "http://localhost:5065";

test.describe("核心用户流程", () => {
  // ── 测试1：注册流程 ────────────
  ...
  // ── 测试2：卖家发布车辆并提交审核 ────────────
  ...
  // ── 测试3：Admin 审核车辆通过 ────────────
  ...

  // ── 测试4：买家下单 ────────────────────────────────────────
  // 车辆的准备（创建、提交、审核）全部走 API
  // 买家下单是这个测试真正要验证的行为，走 UI
  test("测试4：买家浏览车辆并下单", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);

    // 准备一辆 Published 状态的车辆
    const sellerEmail = `test-seller3-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);

    const carRes = await request.post(`${API}/cars`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: {
        title: `Published Car ${uid}`,
        brand: "Mazda",
        model: "CX-5",
        year: 2021,
        price: 30000,
        mileage: 20000,
      },
    });
    const carId = (await carRes.json()).data.id;

    await request.post(`${API}/cars/${carId}/submit`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });

    // Admin 审核通过（走 API，不走 UI）
    const adminToken = await loginAndGetToken(
      request,
      ADMIN_EMAIL,
      ADMIN_PASSWORD,
    );
    await request.post(`${API}/admin/cars/${carId}/approve`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });

    // 买家登录
    const buyerEmail = `test-buyer-${uid}@example.com`;
    await createAndVerifyUser(request, buyerEmail);
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(buyerEmail, "Test@123456");

    // 进入车辆详情页
    await page.goto(`/cars/${carId}`);

    await page.getByRole("button", { name: /buy now/i }).click();

    // 确认下单对话框出现——用正文段落文字断言，避免跟 "Confirm Purchase" 按钮/标题重名冲突
    await expect(page.getByText(/you are about to purchase/i)).toBeVisible({
      timeout: 10000,
    });

    await page.getByRole("button", { name: /confirm purchase/i }).click();

    // 下单成功提示
    await expect(page.getByText(/order.*success/i)).toBeVisible({
      timeout: 10000,
    });
  });
})
```

#### 9.6 测试5：卖家查看收到的订单

这个测试是 5 个里最后一个跑的，前面几个测试已经连续发了不少注册和 登录请求——这也是为什么测试 1 那里提前提醒过要留意本地限流配置， 这个测试正是最容易撞到限流阈值的一个，动手跑之前记得确认限流阈值 已经放宽。

```tsx
import { test, expect } from "@playwright/test";
import { LoginPage } from "./pages/LoginPage";
import { createAndVerifyUser, loginAndGetToken } from "./helpers/api";

const ADMIN_EMAIL = "admin@uucars.com";
const ADMIN_PASSWORD = "Admin@123456";
const API = "http://localhost:5065";

test.describe("核心用户流程", () => {
  // ── 测试1：注册流程 ────────────
  ...
  // ── 测试2：卖家发布车辆并提交审核 ────────────
  ...
  // ── 测试3：Admin 审核车辆通过 ────────────
  ...
  // ── 测试4：买家下单 ───────────
  ...

  // ── 测试5：卖家查看收到的订单 ────────────
  // 车辆和订单的准备全部走 API
  // 卖家查看订单页面是这个测试真正要验证的行为，走 UI
  test("测试5：卖家查看收到的订单", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);

    // 准备车辆
    const sellerEmail = `test-seller4-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);

    const carRes = await request.post(`${API}/cars`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: {
        title: `Seller Sales Car ${uid}`,
        brand: "Nissan",
        model: "Leaf",
        year: 2022,
        price: 25000,
        mileage: 10000,
      },
    });
    const carId = (await carRes.json()).data.id;

    await request.post(`${API}/cars/${carId}/submit`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });

    const adminToken = await loginAndGetToken(
      request,
      ADMIN_EMAIL,
      ADMIN_PASSWORD,
    );
    await request.post(`${API}/admin/cars/${carId}/approve`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });

    // 买家下单
    const buyerEmail = `test-buyer2-${uid}@example.com`;
    await createAndVerifyUser(request, buyerEmail);
    const buyerToken = await loginAndGetToken(request, buyerEmail);
    await request.post(`${API}/orders`, {
      headers: { Authorization: `Bearer ${buyerToken}` },
      data: { carId },
    });

    // 卖家登录查看销售订单
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(sellerEmail, "Test@123456");

    await page.goto("/profile/sales");

    await expect(page.getByText(`Seller Sales Car ${uid}`)).toBeVisible({
      timeout: 10000,
    });
  });
})
```



### 10. 加运行脚本

```json
{
  "scripts": {
    "e2e": "playwright test",
    "e2e:ui": "playwright test --ui",
    "e2e:headed": "playwright test --headed"
  }
}
```

三个脚本对应三种运行方式：`e2e` 是无头模式（不显示浏览器界面， 跑得快，适合日常验证）；`e2e:headed` 会真的弹出浏览器窗口，能 看到测试操作过程，适合调试某个测试为什么失败；`e2e:ui` 打开 Playwright 自带的可视化界面，能单独重跑某一个测试、查看每一步 的截图和 DOM 快照，排查问题时最直观。



### 11. 本地运行验证

确保前后端都已启动，然后：

```bash
# 有头模式（能看到浏览器操作过程，调试时用）
npm run e2e:headed

# 无头模式（更快）
npm run e2e
```

5 个测试全部通过后，查看测试报告：

```bash
npx playwright show-report
```



### 12. CI 集成

E2E 测试要在 CI 里跑起来，意味着 CI 环境要真的启动一个后端服务、 一个前端服务、一个数据库、跑完所有 Migration，配置所有环境变量—— 这一整套基础设施在 CI 流水线里临时搭建，复杂度和维护成本都不低。

真实生产项目里更常见的做法是：E2E 测试连一个已经部署好的 **Staging（预发布）环境**跑，而不是在 CI 任务运行的当下临时搭建 一整套服务。这一步只先把 CI 里的 job 结构搭出来，占住位置， 实际的运行逻辑留到以后有 Staging 环境时再补上。

在 `.github/workflows/ci.yml` 里加入 E2E job 骨架：

```yaml
e2e:
  name: E2E Tests (Playwright)
  runs-on: ubuntu-latest
  needs: [test, build-and-push]
  if: github.ref == 'refs/heads/main'

  steps:
    - uses: actions/checkout@v4

    - name: Setup Node.js
      uses: actions/setup-node@v4
      with:
        node-version: "20"

    - name: Install dependencies
      run: cd uucars-web && npm ci

    - name: Install Playwright browsers
      run: cd uucars-web && npx playwright install --with-deps chromium

    # TODO: 生产项目里这里应该连 Staging 环境（前后端已部署）运行
    # 而不是在 CI 里临时启动服务——启动服务需要数据库、环境变量、Migration 等
    # 当前跳过实际运行，只保留 job 结构
    - name: Run E2E tests (skipped - needs Staging environment)
      run: echo "E2E tests would run against Staging environment here"

    - name: Upload test artifacts on failure
      uses: actions/upload-artifact@v4
      if: failure()
      with:
        name: playwright-screenshots
        path: uucars-web/test-results/
        retention-days: 7
```



### 13. Git 提交

Step 64-69（前端功能 + 测试体系）全部完成。

```bash
git add .
git commit -m "test: Playwright E2E tests for 5 core user journeys"
git push origin feature/v3-e2e-tests

# 合并回 develop
git checkout develop
git merge --no-ff feature/v3-e2e-tests \
  -m "merge: feature/v3-e2e-tests into develop"
git push origin develop

# 合并到 main，打 v3.2 Tag
git checkout main
git pull origin main
git merge --no-ff develop \
  -m "release: v3.2 - Frontend features + Testing"
git tag -a v3.2 \
  -m "v3.2: Image upload, Rich text, Optimistic update, Search UX, RTL + E2E tests"
git push origin main
git push origin main --tags

git checkout develop
```



### Step 69 完成状态

```
概念理解：
✅ E2E 测试 vs RTL 单元测试的职责划分——RTL 测零件，E2E 测整台机器
✅ 测试数据污染问题及解决方案——时间戳 uid 隔离，不依赖固定 Seed 数据
✅ POM 的价值和适用边界——复用率高才抽，不过度抽象
✅ 为什么 E2E 准备数据走 API 而不是 UI——只有测试本身关心的行为才走 UI
✅ 为什么串行执行——Admin 账号共享，并行会产生状态冲突
✅ 为什么 CI E2E 连 Staging 而不是临时启动服务

实现（按需逐步搭建）：
✅ @playwright/test 安装 + playwright.config.ts（串行，workers: 1）
✅ LoginPage POM
✅ 测试辅助函数（createAndVerifyUser / loginAndGetToken）
   - username 截短到 20 字符，避免超过后端长度限制
   - uid 只取时间戳后6位，避免用户名过长
✅ 后端 GET /auth/test-verification-token（仅开发环境，IsDevelopment 守卫）
✅ UserService.GetEmailConfirmationTokenAsync
✅ 5 个核心 E2E 测试（每个测试用独立的 uid 隔离数据）：
   - 测试1：注册 → 看到验证邮件提示
   - 测试2：登录 → 填写车辆 → 提交审核
   - 测试3：Admin 审核通过（article + filter 定位，基于真实 DOM 结构）
   - 测试4：买家下单
   - 测试5：卖家查看销售订单
✅ CI yml E2E job 骨架


动手前需要核对的地方：
⚠️ getByLabel 依赖的文案要跟真实页面逐字核对
⚠️ Admin 种子账号需要提前确认在本地数据库里存在且密码正确
⚠️ retries: 0 是设计取舍，若本地环境偶发抖动导致结果不稳定，
   可临时改成 retries: 1 排查是环境问题还是代码问题

✅ 本地 5 个 E2E 测试全部通过
✅ v3.2 里程碑：合并到 main + 打 Tag
```



## Step 70 · SignalR 实时通知

### 这一步做什么

目前的 UUcars 有一个体验缺口：

```
Admin 审核通过了卖家的车 → 卖家不知道，只能自己刷新页面查看
买家下单了 → 卖家不知道，只能定时去看订单列表
```

我们的数据通信使用的是HTTP协议，它是**请求-响应模型**：客户端问，服务端答。服务端没有办法主动推送消息给客户端。

有没有办法让服务器主动通知客户端？

这类"有事发生时主动告知"的需求，是实时通信（Real-time Communication）需要解决的问题。简单来说，就是**需要在服务端和客户端之间建立一个持久连接， 服务端可以随时主动向客户端推送消息。**

**实时通信有哪些方案**

历史上有很多方案，主要包括如下3个：

- Polling（轮询）

    ```bash
    Browser → GET /messages → 没有 → 5秒后再来 → GET /messages → ...
    ```

    这种方式最简单，但也最浪费资源

- Long Polling（长轮询）

    ```bash
    Browser → GET /messages → 没有 → 一直等 → 直到返回消息
    ```

    比普通轮询好

- Server-Sent Events（SSE）

    ```bash
    Server → Browser
    ```

    服务器可以一直往浏览器推送消息， 浏览器不能通过同一条连接发消息，只能单向。

最终的解决方案是WebSocket。



### 1. WebSocket

WebSocket：是一种网络协议（Protocol）， 它的作用是：让浏览器和服务器建立一条持续存在的双向通信连接：

第一次， WebSocket 会先通过 HTTP 建立连接：

```bash
Browser → HTTP 请求（Upgrade: websocket） → Server → 101 Switching Protocols → 升级成功
```

从这一刻开始， HTTP 就结束了。双方进入：

```bash
Browser <========> Server
```

这条连接会一直保持。

于是， 服务器可以主动发消息：

```bash
Server → "新订单" → Browser
```

浏览器也可以主动发：

```bash
Browser → "发送聊天消息" → Server
```

这样双方随时都能发送数据， 因此WebSocket 是**真正的双向通信（Full Duplex）**。

WebSocket是底层的网络协议，原生的配置很麻烦，比如：

- 用户管理

- 广播

- 群组

- 连接管理

- 断线重连

    ...

- 身份认证

需要自己处理很多基础配置。 但是我们可以使用一些工具，比如SignalR。



### 2. SignalR

**SignalR 是 ASP.NET Core 生态里，专门把上面这些重复的基础设施工作封装掉的一个库**。它不是取代 WebSocket，而是站在 WebSocket（以及 SSE、Long Polling）之上的一层抽象：自动协商用哪种传输方式、自动处理降级、把"发消息"包装成像直接调用函数一样的编程体验、内置自动重连、提供"给一群连接批量发消息"的能力。

SignalR 会根据客户端和服务端的能力，自动选择最合适的传输方式：

```
WebSocket（首选）：
  → 真正的双向持久连接
  → 延迟最低，性能最好
  → 现代浏览器和服务器都支持

Server-Sent Events（降级）：
  → 服务端单向推送
  → 不支持 WebSocket 时的备选

Long Polling（最后手段）：
  → 客户端不断发请求"有新消息吗？"
  → 兼容性最好，但性能最差
```

SignalR 自动处理这个降级逻辑，使用者不需要关心底层用的是哪种。

#### 2.1  Hub

**Hub** 是 SignalR 的核心概念，一个 Hub 就是一个通信端点，类似于 Controller，但不是处理 HTTP 请求，而是处理 WebSocket 连接。 客户端连接到这个Hub 后，服务器就可以调用这个连接上注册的方法， 而客户端就可以接收服务端推送的消息。

#### 2.2 Connection

每一次客户端连上Hub，SignalR 都会给这次连接分配一个唯一的 `ConnectionId`。同一个用户如果开了两个浏览器标签页，会产生**两个不同的** ConnectionId。

#### 2.3 Group

但只有 Hub 还不够。假设服务器要通知用户 A（UserId=5）车辆审核通过了，直接摆在面前的几种做法都有问题：

```
方案一：给所有连接广播 → 所有用户都收到通知，错误
方案二：用 ConnectionId 定向发送 → 一个用户同时开了两个标签页，只有一个收到，错误
方案三：用 UserId 命名 Group → 同一个用户的所有连接都在这个 Group 里
         → 给 Group "user-5" 发消息 → 这个用户的所有标签页都收到 ✅
```

**Group** 就是 SignalR 提供的"给一群连接打标签、按标签批量发消息" 的机制，实现的思路是：

- 用户连接时， 把这个连接加进一个用 UserId 命名的 Group： `AddToGroupAsync("user-{userId}")`
- 服务端给特定用户发消息时 `Clients.Group("user-{userId}").SendAsync(...)`， 不用关心这个用户当前具体开了几个标签页、每个标签页对应哪个 ConnectionId。

#### 2.4 Client

服务器想给谁发消息，靠 `Clients` 这个对象决定目标范围，常见的几种：

```
Clients.All              → 所有连接的人都收到 （服务器广播通知给所有人）
Clients.Caller           → 客户端调用 Hub 方法，调用的那个连接收到通知
Clients.Group("xxx")     → 只有加入了 "xxx" 这个 Group 的连接收到
Clients.User("userId")   → SignalR 内置的按用户身份定向
```

**场景还原：**

假设在一个在线文档协作系统（类似 Google Docs）：

1. **客户端 A** 在页面上点击了“保存”按钮，主动调用了服务端的 `SaveDocument()` 方法。
2. 此时 **客户端 A 就是 `Caller`**。
3. 服务端收到请求，保存数据库成功后，可以：
    - 回复**客户端 A**（`Clients.Caller`）：“保存成功！”（只有 A 需要看到这个提示）
    - 推送给**其他人**（`Clients.Others`）：“客户端 A 刚刚更新了文档，请刷新界面。”

在这个场景里，客户端主动触发了一个动作，服务端针对这个动作给它返回了专属响应， 此时就是双向通信的体现。

#### 2.5 User

值得知道的是，SignalR 其实**内置**了一套按用户身份定向的能力—— `Clients.User("userId")`。它的原理是：SignalR 有一个叫 `IUserIdProvider` 的接口，默认实现会从连接的身份信息（`Context.User`） 里读取 `ClaimTypes.NameIdentifier` 这个 Claim，把它当成这个连接的 "用户标识"，自动维护好"同一个用户的多个连接"这份映射——这跟 自己手动维护一个 `user-{id}` 命名的 Group，解决的其实是同一个问题。

这两个方案不应该在同一条通知链路里叠加使用。本项目为了完整练习 Group 的连接管理，明确选择手动维护 `user-{id}` Group；`Clients.User(...)` 只作为 SignalR 内置替代方案了解。

当前实现面向单个 API 实例。将来若在 Azure Container Apps 中运行多个 API 副本，需要在部署与扩展阶段接入 Azure SignalR Service 或其他 SignalR backplane，让不同实例之间共享连接路由；这不属于本步骤的基础 Group 实现。

#### 2.6 IHubContext

触发通知的地方（审核通过、下单成功）通常发生在 Controller 或 Service 里的普通业务代码里，它们不是 Hub 内部的方法，没法直接用 `Clients`。 `IHubContext<T>` 就是解决这个问题的——它是一个可以被注入到**任意服务**里的接口，让 Hub 外部的代码也能"以 Hub 的身份"推送消息。



### 3. 切出功能分支

```bash
git checkout develop
git pull origin develop
git checkout -b feature/v3-signalr-notifications
git push -u origin feature/v3-signalr-notifications
```



### 4. 配置 SignalR 这套工具链

先实现浏览器通过 SignalR 与 ASP.NET Core 建立连接，并完成一次最简单的双向通信。

#### 4.1 注册SignalR服务

SignalR 是 ASP.NET Core 内置的一部分，不需要额外装 NuGet 包。打开 `UUcars.API/Program.cs`，在服务注册部分加入：

```c#
// 实时通信 - SignalR
builder.Services.AddSignalR();
```

这里只是**注册能力**。此时：

- 没有 Hub
- 没有连接
- 没有 WebSocket

什么都还没有发生。

#### 4.2 创建通知Hub

新建 `UUcars.API/Hubs/NotificationHub.cs`：

```c#
using Microsoft.AspNetCore.SignalR;

namespace UUcars.API.Hubs;

public class NotificationHub : Hub
{
}
```

为什么需要 Hub？

HTTP 请求都有一个 Controller：

```
GET /cars → CarsController
```

SignalR 也需要一个入口，这个入口就是：

```
Browser → NotificationHub
```

以后， 所有来自客户端的实时消息，都会先进入 Hub。所以：Hub 可以理解为 SignalR 的 Controller。

目前我们先创建一个空 Hub。

#### 4.3 映射 Hub 路由

和映射Controller路由一样,  我们需要映射Hub 路由

```c#
app.MapControllers();
 // 映射Hub路由
app.MapHub<NotificationHub>("/hubs/notification");
```

这句话表示：`/hubs/notification`以后就是一个 SignalR 端点。但它不是普通 HTTP API。以后浏览器连接的是：`ws://localhost:5065/hubs/notification` 。

现在整个项目已经拥有了 SignalR 服务。流程如下：

```bash
Program.cs → AddSignalR() → MapHub<NotificationHub>() → 等待客户端连接
```

目前服务器仍然不会主动做任何事情, 因为还没有客户端连接。

#### 4.4 客户端连接

前端要使用连接的话，需要使用工具库`SignalR Client`,  先安装库

```
npm install @microsoft/signalr
```

我们把通知相关的处理，封装进一个单独的组件 `NotificationBell` 通知铃铛

```tsx
export default function NotificationBell() {
  return (
    <div>
       NotificationBell
    </div>
  );
}
```

挂载组件到项目最上层组件`Layout`的标题栏中，这样任何页面打开都能挂载通知铃铛组件

```tsx
{/* 右侧 */}
<div className="flex items-center gap-3">

  {/* 1. 通知铃铛组件 */}
  <NotificationBell />

  {isAuthenticated() ? (
    ...
  )}

  {/* 移动端汉堡菜单按钮 */}
  <button onClick={() => setMobileOpen(!mobileOpen)} ...>
    {/* ... */}
  </button>
```

组件`NotificationBell`中使用 `signalr`库来建立signalR的连接 :

把建立连接的逻辑写进副作用钩子 `useEffect`中， 这样组件初次挂载就执行一次。

- SignalR 内置的 `HubConnectionBuilder()` 方法可以创建一个连接对象 `connection`
- connection 对象 的 `start()`方法， 开始建立连接
- connection 对象 的 `stop()`方法， 停止连接

```tsx
import * as signalR from "@microsoft/signalr";
import { useEffect } from "react";

export default function NotificationBell() {
  useEffect(() => {
    // 创建了连接对象。
    const connection = new signalR.HubConnectionBuilder()
      .withUrl("http://localhost:5065/hubs/notification")
      .withAutomaticReconnect()
      .build();

    // 开始连接
    connection
      .start()
      .then(() => {
        console.log("✅ SignalR Connected");
      })
      .catch((err) => {
        console.error(err);
      });

    return () => {
      connection.stop();
    };
  }, []);

  return <div>NotificationBell</div>;
}

```

这样，打开页面，挂载组件`NotificationBell`, 执行连接逻辑。

如果连接成功, 控制台会输出：

```bash
✅ SignalR Connected
```

上面的代码中，开始起作用的是

```tsx
await connection.start();
```

SignalR 内部把`start()`封装了很多事情:

1. negotiate

    ```bash
    connection.start() → ① POST /hubs/notification/negotiate → 拿到：{connectionId, connectionToken, availableTransports}
    ```

2. 判断服务器支持什么

    ```bash
    if (支持 WebSocket)
        使用 WebSocket
    else if (支持 ServerSentEvents)
        使用 SSE
    else
        使用 Long Polling
    ```

3. 发起 WebSocket Upgrade

    ```bash
    GET /hubs/notification?id=xxxxx → 等待服务器返回 101 → 建立 WebSocket → 开始监听服务器消息 → Promise resolve() → .then(() => {console.log("Connected")})
    ```

也就是说：**`start()` 其实包含了 negotiate + Upgrade + 建立连接 整个流程。**

除了上面的 `start()`和 `stop()`方法外，connection对象还有以下常用方法：

- `connection.on(事件名, 回调函数)`  - 用来监听 SignalR hub里定义的方法， 客户端无需主动发起请求，服务端只要触发hub里定义的方法， 客户端就能监听到
- `connection.invoke(方法名, 参数)` - 用来主动发起请求触发服务端SignalR hub里定义的方法

#### 4.5 创建Hub 方法

到目前为止， 浏览器已经连接到了 Hub。但是服务器什么都没有做，SignalR 框架是怎么知道连接建立的时候该执行我们写的逻辑的？

`Hub` 这个基类封装了一些虚方法， 是空的方法，作为建立连接时的钩子， 比如：

```c#
public abstract class Hub : IDisposable
{
  ...

  public virtual Task OnConnectedAsync();
  public virtual Task OnDisconnectedAsync(Exception? exception);

  ...
}

```

我们自己的`NotificationHub`可以继承这个基类`Hub`, 并对基类的虚方法进行重写：

```c#
using Microsoft.AspNetCore.SignalR;

namespace UUcars.API.Hubs;

public class NotificationHub : Hub
{
    public override async Task OnConnectedAsync()
    {
        // 发送通知的逻辑
    }
}
```

`OnConnectedAsync()`这个方法，属于"生命周期钩子", 触发它的不是前端代码里某一行调用,而是 SignalR 框架本身。只要握手成功、这条 WebSocket 连接真正建立起来了,框架会**自动**在服务器端实例化一个 `Hub` 对象来处理这条连接,并且自动调用它的 `OnConnectedAsync()`。前端唯一需要做的事就是:

1. 建立连接

2. 监听或者主动调用

**那么如何编写方法让前端监听或者调用呢？**

先指定Clients的范围，再使用扩展方法`SendAsync(“方法名”, 参数， 可选参数)`的链式调用法：

```c#
using Microsoft.AspNetCore.SignalR;

namespace UUcars.API.Hubs;

public class NotificationHub : Hub
{
    public override async Task OnConnectedAsync()
    {
        // Clients.All：发给所有连接的人
        await Clients.All.SendAsync("ReceiveNotification", "Hello All from server!");

        // 不要把基类的行为完全覆盖丢掉
        await base.OnConnectedAsync();
    }
}
```

客户端监听这个事件`ReceiveNotification`， 并渲染通知数据

```tsx
import * as signalR from "@microsoft/signalr";
import { useEffect, useState } from "react";

export default function NotificationBell() {
  const [notification, setNotification] = useState("");

  useEffect(() => {
    // 创建了连接对象。
    const connection = new signalR.HubConnectionBuilder()
      .withUrl("http://localhost:5065/hubs/notification")
      .withAutomaticReconnect()
      .build();

    // 开始连接
    connection
      .start()
      .then(() => {
        console.log("✅ SignalR Connected");
      })
      .catch((err) => {
        console.error(err);
      });

    // 监听事件
    connection.on("ReceiveNotification", (msg: string) => {
      setNotification(msg);
    });

    return () => {
      connection.stop();
    };
  }, []);

  return (
    <div>
      <p>{notification}</p>
    </div>
  );
}

```

这样页面一加载，就能收到通知 `Hello All from server!`

同样，也可以定义客户端用来主动发起请求的方法，注意，这个方法不能定义在框架提供的`OnConnectedAsync()`, 否则会被自动监听

```c#
using Microsoft.AspNetCore.SignalR;

namespace UUcars.API.Hubs;

public class NotificationHub : Hub
{
    public override async Task OnConnectedAsync()
    {
        // Clients.All：发给所以连接的人
        await Clients.All.SendAsync("ReceiveNotification", "Hello All from server!");
        // 不要把基类的行为完全覆盖丢掉
        await base.OnConnectedAsync();
    }

    // 这是一个自定义方法，不是生命周期钩子
    public async Task SendMessage(string text)
    {
        // Clients.Caller：只发给触发这次连接的这一个连接
        await Clients.Caller.SendAsync("Hello", "receive message: " + text);
    }
}
```

前端主动请求调用这个方法`SendMessage`, 并且可以监听事件`Hello`

```tsx
import * as signalR from "@microsoft/signalr";
import { useEffect, useRef, useState } from "react";

export default function NotificationBell() {
  const [notification, setNotification] = useState("");
  const connectionRef = useRef<signalR.HubConnection>(null);

  useEffect(() => {
    // 创建了连接对象。
    const connection = new signalR.HubConnectionBuilder()
      .withUrl("http://localhost:5065/hubs/notification")
      .withAutomaticReconnect()
      .build();

    // 开始连接
    connection
      .start()
      .then(() => {
        console.log("✅ SignalR Connected");
      })
      .catch((err) => {
        console.error(err);
      });

    connectionRef.current = connection;

    connection.on("ReceiveNotification", (msg: string) => {
      setNotification(msg);
    });

    return () => {
      connection.stop();
    };
  }, []);

  return (
    <div>
      <p>{notification}</p>
      <button
        onClick={() => {
          connectionRef.current?.invoke("SendMessage", "invoke tested");
          connectionRef.current?.on("Hello", (msg) => {
            console.log(msg);
          });
        }}
      >
        点击测试 invoke
      </button>
    </div>
  );
}

```

> **那 `invoke()` 到底是用来干嘛的？**
>
> 这里要分清楚 SignalR 客户端提供的三个不同的 API,它们对应完全不同的场景：
>
> ```
>connection.start()              → 建立连接（触发服务器 OnConnectedAsync）
> connection.on(事件名, 回调函数)   → 被动监听：服务器主动推送消息时执行这个回调
> connection.invoke(方法名, 参数)  → 主动调用：前端主动"喊"服务器 Hub 里的某个自定义方法
> ```
>
> `invoke()` 对应的是**前端主动发起、服务器执行后可能还要返回结果**的场景——有点像前端在正常调用一个后端 API,只是走的是 WebSocket 通道而不是普通 HTTP 请求。
>
>

#### 4.6 JWT身份认证

目前，任何客户端都可以尝试连接 `NotificationHub` 并监听通知事件。即使用户没有登录，只要前端创建了 SignalR 连接并监听对应事件，就可能接收服务器推送的内容。

对于用户通知、管理员通知等功能，这是不安全的。

因此需要做到：

1. 未登录用户不能连接 `NotificationHub`；
2. 已登录用户建立 SignalR 连接时，必须携带 JWT Token；
3. 后端必须验证 Token，并根据验证结果决定是否允许连接。

##### 如何过滤未登录用户？

类似于HTTP controller里关于是否登录身份的验证方式，我们也可以给`NotificationHub`加上 `[Authorize]` 特征标签:

```c#
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;

namespace UUcars.API.Hubs;

[Authorize]
public class NotificationHub : Hub
{
    ...
}
```

这样未登录的访问加载`NotificationBell`组件，建立SignalR的连接时：

协商阶段（Negotiate）— 纯 HTTP 请求

- 前端（SignalR SDK）发送一个普通的 HTTP POST 请求到 `http://localhost:5065/hubs/notification/negotiate`， 此时请求头（Request Header）里没有带 `Authorization: Bearer <Token>` ， 即使手动设置了，未登录token也是空。
- 请求到达服务器，**首先拦截它的是 Auth 授权中间件**。 授权中间件发现 `NotificationHub` 上写了 `[Authorize]`。它去检查这个 POST 请求的 Header，发现里面没有 `Authorization` 属性或者为空。
- 授权中间件直接拦截请求，返回 401 Unauthorized，Hub 不会建立连接

升级阶段（WebSocket Handshake）— 根本未到达此阶段就结束，后面的连接和监听等等根本不执行。

同时， 对于前端组件，也可以使用是否已登录进行过滤， 未登录的话直接不渲染通知组件：

移动 `<NotificationBell />`组件的挂载位置，只有 `isAuthenticated()`为 true的时候才渲染

```tsx
{/* 右侧 */}
  <div className="flex items-center gap-3">
    {isAuthenticated() ? (
      <>
        {/* 通知铃铛组件*/}
        <NotificationBell />
        {/* 普通用户：Sell a Car 按钮 */}
        {!isAdmin && (
          ...
        )}

        {/* 用户下拉菜单 */}
        ...
      </>
    ) : (
      <>
        ...
      </>
    )}

    {/* 移动端汉堡 */}
    ...
  </div>
```

##### 登录后如何验证身份？

用户登录成功并建立signalR连接时，会经过3个阶段：

- 正常登录

    用户登录时，前端发送正常的 HTTP 登录请求：

    ```bash
    POST /auth/login
    ```

    后端验证用户名和密码成功后，返回 JWT Token：

    ```json
    { "accessToken": "eyJhbGciOiJIUzI1NiIs..." }
    ```

    前端将 Token 保存到 Zustand：

    ```ts
    useAuthStore.getState().accessToken
    ```

    对于普通的 HTTP API 请求，我们已经通过 Axios 请求拦截器自动添加 Token 到请求头：

    ```bash
    Authorization: Bearer <access_token>
    ```

    这样之后所有的 http 请求，都会在请求头中自动携带token。

- 登录成功后，Negotiate 协商请求

    用户登录后，挂载通知铃铛组件`NotificationBell`，前端调用：

    ```ts
    connection.start();
    ```

    发起建立signalR的Negotiate 协商请求

    ```bash
    POST /hubs/notification/negotiate
    ```

    这是一个标准的 HTTP 请求，但它由 SignalR Client 发起，不经过 Axios。SignalR Client 会调用后面配置的 `accessTokenFactory`，并在协商请求中携带 Token。

    ```bash
    Authorization: Bearer eyJhbGciOiJIUzI1NiIs...
    ```

    这个请求到达服务端：

    - 路由系统匹配请求路径 `/hubs/notification`
    - 认证中间件 `UseAuthentication()` 拦截请求，从请求头中读取token，并进行身份验证；
    - 验证通过则允许请求继续，Negotiate 成功。

- Negotiate成功后，建立 WebSocket 长连接

    ```
    ws://localhost:5065/hubs/notification
    ```

    **这个请求不是http，而是WebSocket **。

    SignalR 不会经过 Axios，因此 Axios 的请求拦截器不会帮 SignalR 自动添加 Token。所以，SignalR 必须单独配置如何自动携带 Token。

    前端建立SignalR连接实例时，通过配置对象里的 `accessTokenFactory`函数来设置：

    ```tsx
    import { useAuthStore } from "@/stores/authStore";
    ...
    
    export default function NotificationBell() {
      ...
    
      useEffect(() => {
        // 创建了连接对象。
        const connection = new signalR.HubConnectionBuilder()
          .withUrl("http://localhost:5065/hubs/notification", {
    
            // 告诉 SignalR 建立连接时带上 Token
            accessTokenFactory: () => useAuthStore.getState().accessToken ?? "",
          })
          .withAutomaticReconnect()
          .build();
    
        // 开始连接
        ...
      }, []);
    
      return (
       ...
      );
    }
    
    ```

    >`accessTokenFactory` 是一个函数，而不是固定的 Token 值。
    >
    >```
    >accessTokenFactory: () => useAuthStore.getState().accessToken ?? ""
    >```
    >
    >每次 SignalR 建立连接或自动重连时，都会调用这个函数，读取 Zustand 中最新的 Token。

    但是浏览器原生 WebSocket API 有一个限制：

    > JavaScript 无法为 WebSocket 请求自定义 `Authorization` Header。

    因此，SignalR 无法继续像普通 HTTP 请求一样发送：

    ```bash
    Authorization: Bearer <access_token>
    ```

    作为替代，SignalR 会自动将 Token 放到 URL 的 Query String：

    ```bash
    ws://localhost:5065/hubs/notification?access_token=<access_token>
    ```

    这个 WebSocket 请求同样会到达服务端，并需要再次经过认证和授权。但此时会出现问题：

    >**JWT Bearer 默认只从 `Authorization` Header 读取 Token，不会自动读取 URL Query String 中的。**

    因此，需要配置Auth 授权中间件，让它读取URL Query String 参数

    ```c#
    public static class AuthExtensions
    {
        public static IServiceCollection AddJwtAuthentication(this IServiceCollection services,
            IConfiguration configuration)
        {
            var jwtSettings = configuration.GetSection("JwtSettings").Get<JwtSettings>()!;
            services.AddAuthentication(options =>
                {
                    options.DefaultAuthenticateScheme = JwtBearerDefaults.AuthenticationScheme;
                    options.DefaultChallengeScheme = JwtBearerDefaults.AuthenticationScheme;
                })
                .AddJwtBearer(options =>
                {
                    // TokenValidationParameters：告诉框架"验证 Token 时要检查哪些东西"
                    options.TokenValidationParameters = new TokenValidationParameters
                    {
                        ...
                    };
    
                    // ===== 核心新增：配置 JwtBearer 事件响应以兼容 SignalR Query Token =====
                    options.Events = new JwtBearerEvents
                    {
                        OnMessageReceived = context =>
                        {
                            // 1. 从 URL Query 参数中尝试读取 access_token
                            var accessToken = context.Request.Query["access_token"];
    
                            // 2. 获取当前请求的路径
                            var path = context.HttpContext.Request.Path;
    
                            // 3. 判断：如果有 access_token 且请求路径指向 SignalR Hub
                            //  匹配具体的 Hub 路径，如 "/chatHub" 或以特定前缀开头的路径）
                            if (!string.IsNullOrEmpty(accessToken) &&
                                path.StartsWithSegments("/hubs")) // 💡 根路由路径或根前缀
                             // 将 Token 赋给上下文，JwtBearer 中间件后续就会拿这个Token去做签名和合法性校验
                                context.Token = accessToken;
    
                            return Task.CompletedTask;
                        }
                    };
                });
    
            return services;
        }
    }
    ```

    于是，WebSocket 请求会到达服务端：

    - 认证中间件 `UseAuthentication()` 拦截请求，从请求URL Query String 参数中读取token，并进行身份验证；
    - 验证通过则允许请求继续，WebSocket 连接建立成功

完成上面`登录，negotiate， WebSocket长连接`3个阶段的完整请求和身份认证之后， 客户端的登录用户就能开始监听和接收通知。

#### 4.7 如何细分已登录用户？

现在虽然过滤掉了未登录访客，但是不同的已登录用户，都能连接SignalR。这意味着只要监听了事件，所有用户都能收到通知。 比如这样的场景：

```bash
管理员通过车辆审核后，发通知给车主`Seller`, 而此时的`Buyer` 不应该收到通知。
```

因此需要解决2个问题：

- 如何确认哪个登录的用户是当前的车主？？
- 如何只给当前的车主发通知而不是广播通知`await Clients.All.SendAsync()`给所有人？

##### 从用户身份到 SignalR 连接

前面已经通过 JWT 完成了 SignalR 连接认证。连接建立后，SignalR 可以通过 `Context.UserIdentifier` 识别当前连接属于哪个用户。

但是，“识别出当前用户”还不能直接解决通知路由问题。SignalR 实际管理的是一条条独立的连接，每条连接都有自己的 `ConnectionId`。同一个用户如果同时打开多个浏览器标签页，就会建立多条 SignalR 连接：

```text
用户 5
├── 标签页 A → ConnectionId: abc123
├── 标签页 B → ConnectionId: xyz789
└── 手机浏览器 → ConnectionId: mobile456
```

如果只记录其中一个 `ConnectionId`，通知就可能只到达一个标签页；而且断线重连后，旧的 `ConnectionId` 还会失效。

因此，本项目不直接维护某一个 `ConnectionId`，而是在每次连接建立时，把当前连接加入该用户专属的 Group：

```text
Group: user-5
├── abc123
├── xyz789
└── mobile456
```

业务服务以后只需要向 `user-5` 发送一次消息，该用户当前所有在线连接就都能收到。整个映射关系是：

```text
经过 JWT 验证的用户身份
        ↓
Context.UserIdentifier
        ↓
用户专属 Group：user-{id}
        ↓
该用户当前所有 ConnectionId
```

Group 只是 SignalR 用于管理连接和路由消息的机制，不是数据库中的用户组，也不是角色或权限系统。

##### 使用 UserId Group

本项目使用 `user-{id}` 作为通知 Group 名称。真实用户 ID 只从通过验证的 JWT 身份中读取，不接受客户端传入的 Group 名称。

统一 Group 命名：

```csharp
/// <summary>
/// 集中管理通知系统使用的 SignalR Group 名称，
/// 避免加入 Group 和发送消息时使用不同的命名格式。
/// </summary>
public static class NotificationGroups
{
    /// <summary>
    /// 根据数据库用户 ID 生成该用户专属的通知 Group 名称。
    /// 例如 userId 为 5 时，返回 "user-5"。
    /// </summary>
    public static string ForUser(int userId)
    {
        return $"user-{userId}";
    }
}
```

连接建立后，将当前 Connection 加入对应用户 Group：

```csharp
/// <summary>
/// 每当客户端成功建立一条新的 SignalR 连接时，
/// SignalR 都会自动调用这个生命周期方法。
/// </summary>
public override async Task OnConnectedAsync()
{
    // SignalR 提供的 UserIdentifier 是字符串，
    // 而 UUcars 使用整数 User.Id，因此需要先完成转换和格式验证。
    if (!int.TryParse(Context.UserIdentifier, out var userId))
    {
        // 无法确定连接所属的有效用户时，立即终止连接。
        Context.Abort();
        return;
    }

    // 同一个用户的所有连接都会加入同一个 user-{id} Group。
    await Groups.AddToGroupAsync(
        Context.ConnectionId,
        NotificationGroups.ForUser(userId));

    // 继续执行 SignalR Hub 原有的连接生命周期逻辑。
    await base.OnConnectedAsync();
}
```

同一个用户打开多个标签页时，每个标签页拥有独立的 ConnectionId，但都会加入同一个 `user-{id}` Group。断线后 SignalR 会自动移除旧连接；自动重连建立新连接时，`OnConnectedAsync()` 会再次执行并重新加入 Group。

业务触发点仍然负责确定精确的目标用户。例如：

```bash
管理员点击“通过车辆审核”
```

在数据库里，车辆（Car）一定会关联一个车主 ID（`SellerId`）。当管理员审核通过时，API 从车辆读取 SellerId，这就确定了目标用户；通知服务随后向 `NotificationGroups.ForUser(sellerId)` 发送消息。

##### 拆分业务逻辑

`发什么通知？给谁发？什么时候发？` 这些事务其实是具体的业务逻辑，比如:

```bash
管理员审核通过通知车主
车主创建草稿通知管理员
...
```

因此，需要把业务相关逻辑从Hub中移出来，在具体的业务service方法中实现。

而hub中仅保留基本的连接配置, 主要负责处理**客户端主动发起的连接、断开，或者客户端主动调用的方法**（比如聊天室里用户发消息）。

生产环境中，`OnConnectedAsync()` 通常**不需要推送任何消息**。如果需要做点什么，只需留给基础设施逻辑（如记录日志、关联连接与用户）：

```c#
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;

namespace UUcars.API.Hubs;

[Authorize]
public class NotificationHub : Hub

{
    private readonly ILogger<NotificationHub> _logger;

    public NotificationHub(ILogger<NotificationHub> logger)
    {
        _logger = logger;
    }

    public override async Task OnConnectedAsync()
    {
        // 只做生命周期相关的辅助工作，比如打个日志
        var userId = Context.UserIdentifier;
        _logger.LogInformation("用户 {UserId} 已连接", userId);

        // 不要把基类的行为完全覆盖丢掉
        await base.OnConnectedAsync();
    }
}
```

##### 那如何发通知呢？

ASP.NET Core 提供了 **`IHubContext`（服务端上下文）接口**：允许在 **Hub 外部**（如 API Controller、Service、后台定时任务）直接向客户端推送消息。注入 `IHubContext` 后，可以获得当前 Hub 的上下文对象 `hubContext`，并使用它执行消息推送等操作。

编写通知业务的接口和Service方法， 这样其他外部service都能直接引入使用， 不会和其他业务本身的逻辑耦合。

新建 `UUcars.API/Services/Notifications/INotificationService.cs`：

```c#
namespace UUcars.API.Services.Notifications;

public interface INotificationService
{
    /// <summary>
    /// 实时推送给目标用户
    /// </summary>
    Task SendNotificationAsync(
        int userId,
        string message,
        CancellationToken cancellationToken = default);
}
```

Service方法实现接口：

```c#
using Microsoft.AspNetCore.SignalR;
using UUcars.API.Hubs;

namespace UUcars.API.Services.Notifications;

public class NotificationService : INotificationService
{
    private readonly IHubContext<NotificationHub> _hubContext; // ✅ 新增
    private readonly ILogger<NotificationService> _logger; // ✅ 新增

    public NotificationService(IHubContext<NotificationHub> hubContext,
        ILogger<NotificationService> logger)
    {
        _hubContext = hubContext;
        _logger = logger;
    }

    public async Task SendNotificationAsync(
        int userId,
        string message)
    {
        // 推送（这一步失败只记录日志，不影响主流程）
        // 通知指定用户
        try
        {
            await _hubContext.Clients
                .Group(NotificationGroups.ForUser(userId))
                .SendAsync(
                "ReceiveNotification", message);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex,
                "Failed to push SignalR notification to user {UserId}", userId);
        }
    }

}
```

##### AdminCarService中触发通知推送

在“管理员审核车辆”这个场景下：

- 触发动作的是**管理员点击 API**（HTTP POST 请求到了 `AdminCarController`）。
- ``AdminCarController`` 调用 `AdminCarService` 通过审核的方法 `ApproveAsync`
- ``ApproveAsync``方法调用 `NotificationService`中的`SendNotificationAsync`方法

```c#
public class AdminCarService
{
    ...
    private readonly INotificationService _notificationService;

    public AdminCarService(...,
        INotificationService notificationService)
    {
       ...
        _notificationService = notificationService;
    }


    public async Task<CarResponse> ApproveAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        ...

        try
        {
            var updated = await _carRepository.UpdateAsync(car, cancellationToken);
            await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

			// 审核通过，推送消息给车主
            await _notificationService.SendNotificationAsync(car.SellerId, $"Your car {car.Title} has been approved.");

            // ✅ 写审计日志
            ...

            return CarService.MapToResponse(updated);
        }
        catch (DbUpdateConcurrencyException)
        {
            ...
        }
    }

    ...
}
```

这样车主（Seller）只要打开着网页，就能收到通知。



### 5. 数据持久化

上面验证的推送，只在用户当时开着页面、连接还活着的情况下才有效。 如果只做实时推送，用户在事情发生的那一刻不在线，这条消息就永远错过了。因此，需要将通知持久化到数据库，之后的场景：

- 用户已登录在线，能实时收到通知
- 用户离线，未能收到实时通知，但通知会写入数据库保存，标记为未读
- 用户再次登录上线，浏览器来取数据库里的未读通知并渲染
- 用户点击通知，跳转链接到不同的内容页面，标记通知已读
- 用户点击，标记所有通知已读

#### 5.1 Notification 实体

新建 `UUcars.API/Entities/Notification.cs`：

```c#
namespace UUcars.API.Entities;

/// <summary>
///     通知记录：实时推送 + 持久化，保证用户离线时也能看到历史通知
/// </summary>
public class Notification
{
    public int Id { get; set; }

    /// <summary>
    /// 接收者（目标用户）
    /// </summary>
    public int UserId { get; set; }

    // 关联到 User 表
    public User User { get; set; } = null!;

    /// <summary>
    /// 通知类型，用于前端决定跳转到哪个页面
    /// </summary>
    public string Type { get; set; } = string.Empty;

    /// <summary>
    /// 通知正文，直接展示给用户
    /// </summary>
    public string Message { get; set; } = string.Empty;

    /// <summary>
    /// 关联的业务实体 Id（CarId 或 OrderId），用于跳转
    /// </summary>
    public int? RelatedId { get; set; }

    /// <summary>
    /// 是否已读，默认未读
    /// </summary>
    public bool IsRead { get; set; } = false;

    public DateTime CreatedAt { get; set; }
}
```

#### 5.2 EF Core 配置

新建 `UUcars.API/Configurations/NotificationConfiguration.cs`：

```c#
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using UUcars.API.Entities;

namespace UUcars.API.Configurations;

public class NotificationConfiguration : IEntityTypeConfiguration<Notification>
{
    public void Configure(EntityTypeBuilder<Notification> builder)
    {
        builder.HasKey(n => n.Id);

        builder.Property(n => n.Type)
            .IsRequired()
            .HasMaxLength(50);

        // Message 是固定文案 + car.Title（上限100个字符）拼接出来的字符串
        // 300 留出比最坏情况更宽松的余量，避免长标题导致 SaveChanges 抛异常
        builder.Property(n => n.Message)
            .IsRequired()
            .HasMaxLength(300);

        builder.Property(n => n.IsRead)
            .IsRequired()
            .HasDefaultValue(false);

        builder.Property(n => n.CreatedAt)
            .IsRequired();

        builder.HasOne(n => n.User)
            .WithMany()
            .HasForeignKey(n => n.UserId)
            .OnDelete(DeleteBehavior.Cascade);
        // Cascade：用户删除时其通知一起删除，合理

        // 最常见查询：某个用户的未读通知，按时间倒序
        builder.HasIndex(n => new { n.UserId, n.IsRead, n.CreatedAt })
            .HasDatabaseName("IX_Notifications_UserId_IsRead_CreatedAt");
    }
}
```

加入表格， 打开 `UUcars.API/Data/AppDbContext.cs`，加入：

```c#
public DbSet<Notification> Notifications => Set<Notification>();
```

数据库迁移

```bash
cd UUcars.API
dotnet ef migrations add AddNotificationsTable
dotnet ef database update
```

#### 5.3 编写Repository

新建 `UUcars.API/Repositories/INotificationRepository.cs`：

```c#
using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public interface INotificationRepository
{
    Task AddAsync(Notification notification, CancellationToken cancellationToken = default);

    Task<List<Notification>> GetAllUnreadAsync(int userId, CancellationToken cancellationToken = default);

    Task<Notification?> GetByIdUnreadAsync(
        int notificationId, int userId, CancellationToken cancellationToken = default);

    Task MarkAllAsReadAsync(int userId, CancellationToken cancellationToken = default);

    Task SaveChangesAsync(CancellationToken cancellationToken = default);
}
```

新建 `UUcars.API/Repositories/NotificationRepository.cs`：

```c#
using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public class EfNotificationRepository : INotificationRepository
{
    private readonly AppDbContext _context;

    public EfNotificationRepository(AppDbContext context)
    {
        _context = context;
    }

    // 添加一个消息到数据库
    public async Task AddAsync(
        Notification notification, CancellationToken cancellationToken = default)
    {
        _context.Notifications.Add(notification);
        await _context.SaveChangesAsync(cancellationToken);
    }

    // 取出所有未读消息
    public async Task<List<Notification>> GetAllUnreadAsync(
        int userId, CancellationToken cancellationToken = default)
    {
        return await _context.Notifications
            .Where(n => n.UserId == userId && !n.IsRead)
            .OrderByDescending(n => n.CreatedAt)
            .ToListAsync(cancellationToken);
    }

    // 取出一个未读消息
    public async Task<Notification?> GetByIdUnreadAsync(
        int notificationId, int userId, CancellationToken cancellationToken = default)
    {
        // 同时按 notificationId 和 userId 过滤，防止 IDOR
        // （不能只按 id 查到就随便让人标记别人的通知已读）
        return await _context.Notifications
            .FirstOrDefaultAsync(
                n => n.Id == notificationId && n.UserId == userId && !n.IsRead,
                cancellationToken);
    }


    public async Task MarkAllAsReadAsync(
        int userId, CancellationToken cancellationToken = default)
    {
        // ExecuteUpdateAsync：EF Core 7+ 提供的批量更新 API
        // 直接在数据库层面执行一条 UPDATE 语句，不需要先把符合条件的
        // 实体全部加载进内存、逐个改字段再 SaveChanges——未读通知可能有
        // 几十上百条，这种场景下批量更新比"加载 + 逐条改 + 保存"效率高得多
        await _context.Notifications
            .Where(n => n.UserId == userId && !n.IsRead)
            .ExecuteUpdateAsync(
                s => s.SetProperty(n => n.IsRead, true),
                cancellationToken);
    }

    public async Task SaveChangesAsync(CancellationToken cancellationToken = default)
    {
        await _context.SaveChangesAsync(cancellationToken);
    }
}
```

#### 5.4 编写数据持久化的逻辑Service

这一步的 `NotificationService` 负责持久化，也有推送给目标用户的能力。

定义`NotificationService` 的数据响应模型， 新建 `UUcars.API/DTOs/Responses/NotificationResponse.cs`：

```c#
namespace UUcars.API.DTOs.Responses;

public class NotificationResponse
{
    public int Id { get; set; }
    public string Type { get; set; } = string.Empty;
    public string Message { get; set; } = string.Empty;
    public int? RelatedId { get; set; }
    public bool IsRead { get; set; }
    public DateTime CreatedAt { get; set; }
}
```

补充 `UUcars.API/Services/Notifications/INotificationService.cs`里的和数据库交互的能力：

- 写入数据库（写入库后可以推送通知）
- 查询当前用户的未读通知
- 标记单条通知已读
- 全部标记为已读

```c#
using UUcars.API.DTOs.Responses;

namespace UUcars.API.Services.Notifications;

public interface INotificationService
{
    /// <summary>
    /// 写入数据库 + 实时推送给目标用户
    /// </summary>
    Task SendNotificationAsync(
        int userId,
        string type,
        string message,
        int? relatedId = null,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 查询当前用户的未读通知
    /// </summary>
    Task<List<NotificationResponse>> GetUnreadNotificationsAsync(
        int userId,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 标记单条已读
    /// </summary>
    Task MarkNotificationAsReadAsync(
        int notificationId,
        int userId,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 全部标记已读
    /// </summary>
    Task MarkAllNotificationsAsReadAsync(
        int userId,
        CancellationToken cancellationToken = default);
}
```

实现 `INotificationService`接口

```c#
using Microsoft.AspNetCore.SignalR;
using UUcars.API.DTOs.Responses;
using UUcars.API.Entities;
using UUcars.API.Hubs;
using UUcars.API.Repositories;

namespace UUcars.API.Services.Notifications;

public class NotificationService : INotificationService
{
    private readonly INotificationRepository _repository;
    private readonly IHubContext<NotificationHub> _hubContext;
    private readonly ILogger<NotificationService> _logger;

    public NotificationService(INotificationRepository repository, IHubContext<NotificationHub> hubContext,
        ILogger<NotificationService> logger)
    {
        _repository = repository;
        _hubContext = hubContext;
        _logger = logger;
    }

    public async Task SendNotificationAsync(
        int userId, string type, string message,
        int? relatedId = null, CancellationToken cancellationToken = default)
    {
        var notification = new Notification
        {
            UserId = userId,
            Type = type,
            Message = message,
            RelatedId = relatedId,
            IsRead = false,
            CreatedAt = DateTime.UtcNow
        };

        await _repository.AddAsync(notification, cancellationToken);

        var response = new NotificationResponse
        {
            Id = notification.Id,
            Type = notification.Type,
            Message = notification.Message,
            RelatedId = notification.RelatedId,
            IsRead = notification.IsRead,
            CreatedAt = notification.CreatedAt
        };

        // 写库成功之后，尝试向目标用户 Group 实时推送完整通知对象
        try
        {
            await _hubContext.Clients
                .Group(NotificationGroups.ForUser(userId))
                .SendAsync("ReceiveNotification", response, cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex,
                "Failed to push SignalR notification to user {UserId}", userId);
        }
    }

    public async Task<List<NotificationResponse>> GetUnreadNotificationsAsync(
        int userId, CancellationToken cancellationToken = default)
    {
        var list = await _repository.GetAllUnreadAsync(userId, cancellationToken);

        return list.Select(n => new NotificationResponse
        {
            Id = n.Id,
            Type = n.Type,
            Message = n.Message,
            RelatedId = n.RelatedId,
            IsRead = n.IsRead,
            CreatedAt = n.CreatedAt
        }).ToList();
    }

    public async Task MarkNotificationAsReadAsync(
        int notificationId, int userId, CancellationToken cancellationToken = default)
    {
        var notification = await _repository.GetByIdUnreadAsync(
            notificationId, userId, cancellationToken);

        if (notification == null) return; // 静默处理，不暴露是否存在

        notification.IsRead = true;
        await _repository.SaveChangesAsync(cancellationToken);
    }

    public async Task MarkAllNotificationsAsReadAsync(
        int userId, CancellationToken cancellationToken = default)
    {
        await _repository.MarkAllAsReadAsync(userId, cancellationToken);
    }
}
```

#### 5.5 NotificationsController 接口

新建 `UUcars.API/Controllers/NotificationsController.cs`：

```c#
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Responses;
using UUcars.API.Services;
using UUcars.API.Services.Notifications;

namespace UUcars.API.Controllers;

[ApiController]
[Route("notifications")]
[Authorize]
public class NotificationsController : ControllerBase
{
    private readonly INotificationService _notificationService;
    private readonly CurrentUserService _currentUserService;

    public NotificationsController(
        INotificationService notificationService,
        CurrentUserService currentUserService)
    {
        _notificationService = notificationService;
        _currentUserService = currentUserService;
    }

    [HttpGet]
    [EnableRateLimiting(RateLimitPolicies.Browse)]
    public async Task<IActionResult> GetUnread(CancellationToken cancellationToken)
    {
        var userId = _currentUserService.GetCurrentUserId();
        if (userId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var notifications = await _notificationService
            .GetUnreadNotificationsAsync(userId.Value, cancellationToken);

        return Ok(ApiResponse<List<NotificationResponse>>.Ok(notifications));
    }

    [HttpPut("{id:int}/read")]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> MarkAsRead(int id, CancellationToken cancellationToken)
    {
        var userId = _currentUserService.GetCurrentUserId();
        if (userId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        await _notificationService.MarkNotificationAsReadAsync(id, userId.Value, cancellationToken);
        return Ok(ApiResponse<object>.Ok(null, "Notification marked as read."));
    }

    [HttpPut("read-all")]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> MarkAllAsRead(CancellationToken cancellationToken)
    {
        var userId = _currentUserService.GetCurrentUserId();
        if (userId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        await _notificationService.MarkAllAsReadAsync(userId.Value, cancellationToken);
        return Ok(ApiResponse<object>.Ok(null, "All notifications marked as read."));
    }
}
```

注意：`NotificationService` 里的 `SendNotificationAsync` 方法不需要通过独立的 API 接口触发，因为通知入库和推送的逻辑会附带在其他业务流程中执行。例如，管理员审核通过时，会同时将通知写入数据库并推送给用户。而其他逻辑需要客户端操作触发，例如：

- 用户登录成功，渲染通知铃铛组件，浏览器触发api，拉取未读通知
- 用户手动点击某条未读通知，标记为已读

等等其他动作。

#### 5.6 注册这两个新服务

在 `Program.cs` 注册这两个新服务：

```c#
builder.Services.AddScoped<INotificationRepository, EfNotificationRepository>();
builder.Services.AddScoped<INotificationService, NotificationService>();
```

用 Scalar 手动调一下（或者临时在别处调用一次 `SendAsync`），确认 `GET /notifications` 能查到、`PUT .../read` 能改状态。 这一步先只验证持久化这条链路是通的，跟 SignalR 完全无关。

#### 5.7 验证通知的入库和推送

还是以真实业务中的场景为例：

```bash
管理员通过车辆审核，通知车主
```

更新`AdminCarService`中触发通知推送的逻辑：使用新的 `NotificationService`

```c#
public class AdminCarService
{
    ...
    private readonly INotificationService _notificationService;

    public AdminCarService(...,
        INotificationService notificationService)
    {
       ...
        _notificationService = notificationService;
    }


    public async Task<CarResponse> ApproveAsync(
        int carId,
        CancellationToken cancellationToken = default)
    {
        var car = await _carRepository.GetByIdAsync(carId, cancellationToken);

        ...

        try
        {
            var updated = await _carRepository.UpdateAsync(car, cancellationToken);
            await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
            await _cache.RemoveByPrefixAsync(CacheKeys.PendingCarsPrefix, cancellationToken);

			// 审核通过，推送消息给车主
            await _notificationService.SendNotificationAsync(car.SellerId, "test",
                $"Your car {car.Title} has been approved.", carId, cancellationToken);

            // ✅ 写审计日志
            ...

            return CarService.MapToResponse(updated);
        }
        catch (DbUpdateConcurrencyException)
        {
            ...
        }
    }

    ...
}
```

admin登录，并通过一台待审核车辆，通知数据写入数据库， 车主能收到通知。

其他接口，用 Scalar 手动调一下，确认 `GET /notifications` 能查到、`PUT .../read` 能改状态。

### 6. 数据的优化渲染

#### 6.1 渲染通知数据

我们上面的通知组件只做了基础的连接和维护，但需要对这个组件的功能进行完善，包括未读通知的处理，阅读通知等等。

整个过程需要调用我们上面创建的几个api接口，因此我们先统一封装一下这部分的前端axios请求接口

新建 `src/types/notification.ts`:

```ts
// 对应后端 NotificationResponse
export interface Notification {
  id: number;
  type: string;
  message: string;
  relatedId: number | null;
  isRead: boolean;
  createdAt: string;
}
```

新建 `src/api/notification.ts`:

```tsx
import type { Notification, ApiResponse } from "@/types";
import apiClient from "./client";

export const notificationApi = {
  // 历史未读通知
  getAll: async (): Promise<Notification[]> => {
    const response =
      await apiClient.get<ApiResponse<Notification[]>>("/notifications");
    return response.data.data!;
  },

  // 单条已读
  read: async (id: number): Promise<void> => {
    await apiClient.put(`/notifications/${id}/read`);
  },

  // 全部已读
  readAll: async (): Promise<void> => {
    await apiClient.put("/notifications/read-all");
  },
};

```

目前**只能收到"页面开着期间"新推送的通知**。如果用户在通知发生时没开着页面，等他打开页面，那条通知早就写进数据库了，但组件从来没有主动去查过历史数据，压根不知道有这条通知存在。因此需要组件第一次挂载时，主动调一次 `GET /notifications`，把历史未读通知塞进现有的 `notifications` 这个 State 里，跟 SignalR 推送过来的新通知共用同一份状态、同一套渲染逻辑，不用另外单独维护一份"历史通知"。

```tsx
import * as signalR from "@microsoft/signalr";
import { useEffect, useState } from "react";
import type { Notification } from "@/types";
import { notificationApi } from "@/api";
import { useAuthStore } from "@/stores/authStore";

export default function NotificationBell() {
  const [notifications, setNotifications] = useState<Notification[]>([]);

  // 拉取历史未读通知
  const fetchUnread = async () => {
    try {
      const data = await notificationApi.getAll();
      setNotifications(data);
    } catch {
      // 静默处理，通知拉取失败不影响主流程
    }
  };

  useEffect(() => {
    // 初次渲染时来取历史数据
    fetchUnread();

    // 建立 SignalR 连接
    const connection = new signalR.HubConnectionBuilder()
      .withUrl(`${import.meta.env.VITE_API_BASE_URL}/hubs/notification`, {
        // 告诉 SignalR 建立连接时带上 Token
        accessTokenFactory: () => useAuthStore.getState().accessToken ?? "",
      })
      // 连接断开后自动重连（SignalR 内置，不需要手动实现）
      .withAutomaticReconnect()
      .build();

    // 监听服务端推送的通知事件
    // "ReceiveNotification" 对应服务端 SendAsync("ReceiveNotification", ...)
    connection.on("ReceiveNotification", (data: Notification) => {
      // 新通知加到列表顶部
      setNotifications((prev) => [data, ...prev]);
    });

    // 启动连接
    connection.start().catch((err) => console.error(err));

    // 组件卸载时断开连接
    return () => {
      connection.stop();
    };
  }, []);

  return (
    <div className="relative">
      {notifications &&
        notifications.map((n) => (
          <p key={n.id}>
            {n.id} - {n.message}
          </p>
        ))}
    </div>
  );
}


```

完善标记通知已读逻辑，需要2个功能：

- 标记单条已读
- 标记全部已读

并使用变量`const unreadCount = notifications.length` 来记录未读通知的数量。

定义标记已读的方法， 并简单渲染按钮操作：

```tsx
import * as signalR from "@microsoft/signalr";
import { useEffect, useState } from "react";
import type { Notification } from "@/types";
import { notificationApi } from "@/api";
import { useAuthStore } from "@/stores/authStore";
import { Button } from "./ui/button";

export default function NotificationBell() {
  const [notifications, setNotifications] = useState<Notification[]>([]);

  const unreadCount = notifications.length;

  // 拉取历史未读通知
  ...

  // 标记单条已读
  const markAsRead = async (id: number) => {
    try {
      await notificationApi.read(id);
      setNotifications((prev) => prev.filter((n) => n.id !== id));
    } catch {
      // 静默处理，通知拉取失败不影响主流程
    }
  };

  // 全部标记已读
  const markAllAsRead = async () => {
    try {
      await notificationApi.readAll();
      setNotifications([]);
    } catch {
      // 静默处理
    }
  };

  useEffect(() => {
    ...
  }, []);

  return (
    <div>
      {notifications.map((n) => (
        <div key={n.id} className="flex flex-row items-center gap-10">
          <span>
            {n.id} - {n.message}
          </span>
          <Button
            variant={"outline"}
            onClick={() => {
              markAsRead(n.id);
            }}
          >
            mark as read
          </Button>
        </div>
      ))}
      <p>未读通知：{unreadCount}</p>

      <Button onClick={markAllAsRead}>read all</Button>
    </div>
  );
}

```

现在的状态是：

1. **页面首次加载完成时**：`fetchUnread()` 拿到数据 -> 调用 `setNotifications(data)` -> **触发 1 次渲染**展示列表。
2. **接收到实时通知时**：SignalR 推送消息 -> 调用 `setNotifications(prev => ...)` -> **触发 1 次渲染**追加新消息。
3. **点击 `markAsRead` 时**：过滤数组 -> 调用 `setNotifications(prev => ...)` -> **触发 1 次渲染**剔除已读项。
4. **点击 `markAllAsRead` 时**：清空数组 -> 调用 `setNotifications([])` -> **触发 1 次渲染**清空列表。

#### 6.2 优化：使用React Query

使用TanStack Query (React Query) 来替代手写的 `fetchUnread` 和 `useState`。手写状态管理时，需要手动处理加载状态、错误捕捉以及数据更新逻辑。改用 `useQuery` + `useQueryClient` 后，不仅代码更优雅，还能轻松实现“收到 SignalR 实时通知后直接更新 React Query 缓存”的高级模式。

```tsx
import * as signalR from "@microsoft/signalr";
import { useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { Notification } from "@/types";
import { notificationApi } from "@/api";
import { Button } from "./ui/button";

// 辅助函数，用于生成一个根据`userId`动态变化的query key
const notificationKeys = {
  unread: (userId: number | undefined) =>
    ["notifications", "unread", userId] as const,
};

export default function NotificationBell() {
  const queryClient = useQueryClient();
  // 当前用户的id
  const userId = useAuthStore((state) => state.user?.id);

  // 1. 获取未读消息列表（自动托管 loading / error / data 状态）
  const { data: notifications = [] } = useQuery({
    queryKey: queryKey: notificationKeys.unread(userId),
    queryFn: () => notificationApi.getAll(),
    retry: false, // 通知拉取失败不影响主流程，无需反复重试
  });

  // 派生状态：不需要额外的 unreadCount State，直接算就行，效率更高！
  const unreadCount = notifications.length;

  // 2. 标记单条已读 Mutation
  const readMutation = useMutation({
    mutationFn: (id: number) => notificationApi.read(id),
    onSuccess: () => {
      // 操作成功后统一作废 key，让 TanStack Query 重新同步后台数据
      queryClient.invalidateQueries({ queryKey: notificationKeys.unread(userId)});
    },
    onError: (error) => toast.error(error.message),
  });

  // 3. 全部标记已读 Mutation
  const readAllMutation = useMutation({
    mutationFn: () => notificationApi.readAll(),
    onSuccess: () => {
      toast.success("All notifications marked as read.");
      queryClient.invalidateQueries({ queryKey: queryKey: notificationKeys.unread(userId)});
    },
    onError: (error) => toast.error(error.message),
  });

  // 4. SignalR 监听逻辑（仅在组件挂载时建立一次连接）
  useEffect(() => {

    if (userId === undefined) return;

      /*
       * queryKey 定义在 Effect 内部，不需要放进依赖数组。
       * userId 改变时，Effect 会重新执行并生成新用户的 Query Key。
       */
    const queryKey = notificationKeys.unread(userId);

    const connection = new signalR.HubConnectionBuilder()
      .withUrl(`${import.meta.env.VITE_API_BASE_URL}/hubs/notification`, {
        // 告诉 SignalR 建立连接时带上 Token
        accessTokenFactory: () => useAuthStore.getState().accessToken ?? "",
      })
      .withAutomaticReconnect()
      .build();

    // 收到实时消息时，让 query 缓存失效，自动拉取最新的通知列表
    connection.on("ReceiveNotification", () => {
      queryClient.invalidateQueries({ queryKey });
      // 弹出 Toast 提示
      toast.info("You have received a new notification!", {
        duration: 5000,
      });
    });

    connection.start().catch((err) => console.error(err));

    return () => {
      connection.stop();
    };
  }, [queryClient, userId]); // ✅ 依赖项只有 queryClient，整个生命周期只连接一次 SignalR

  return (
    <div>
      {notifications.map((n) => (
        <div key={n.id} className="flex flex-row items-center gap-10">
          <span>
            {n.id} - {n.message}
          </span>
          <Button
            variant="outline"
            disabled={readMutation.isPending}
            onClick={() => readMutation.mutate(n.id)}
          >
            mark as read
          </Button>
        </div>
      ))}

      <p>未读通知：{unreadCount}</p>

      <Button
        disabled={readAllMutation.isPending || unreadCount === 0}
        onClick={() => readAllMutation.mutate()}
      >
        read all
      </Button>
    </div>
  );
}
```



#### 6.3 完善组件UI：

新增状态 `isOpen` 控制铃铛的开关

```tsx
import * as signalR from "@microsoft/signalr";
import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { notificationApi } from "@/api";
import { Bell } from "lucide-react";
import { toast } from "sonner";


export default function NotificationBell() {
  ...
  const [isOpen, setIsOpen] = useState(false);

  // 1. 获取未读消息列表（自动托管 loading / error / data 状态）
  ...

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        className="relative flex h-9 w-9 items-center justify-center rounded-full transition-colors"
        style={{ color: "var(--color-text-secondary)" }}
        aria-label={`Notifications (${unreadCount} unread)`}
      >
        <Bell className="h-5 w-5" />
        {unreadCount > 0 && (
          <span
            className="absolute -right-0.5 -top-0.5 flex h-4 w-4 items-center
                       justify-center rounded-full text-[10px] font-bold text-white"
            style={{ backgroundColor: "var(--color-danger)" }}
          >
            {unreadCount}
          </span>
        )}
      </button>

      {isOpen && (
        <>
          <div
            className="fixed inset-0 z-10"
            onClick={() => setIsOpen(false)}
          />

          <div
            className="absolute right-0 top-10 z-20 w-80 rounded-[var(--radius-lg)] border shadow-lg"
            style={{
              backgroundColor: "var(--color-warning-light)",
              borderColor: "var(--color-border)",
            }}
          >
            <div
              className="flex items-center justify-between border-b px-4 py-3"
              style={{ borderColor: "var(--color-border)" }}
            >
              <span
                className="text-sm font-semibold"
                style={{ color: "var(--color-text-primary)" }}
              >
                Notifications
              </span>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => readAllMutation.mutate()}
                  className="text-xs"
                  style={{ color: "var(--color-primary)" }}
                >
                  Mark all as read
                </button>
              )}
            </div>

            <div className="max-h-80 overflow-y-auto">
              {notifications.length === 0 ? (
                <p
                  className="px-4 py-6 text-center text-sm"
                  style={{ color: "var(--color-text-muted)" }}
                >
                  No unread notifications
                </p>
              ) : (
                notifications.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      readMutation.mutate(n.id);
                      setIsOpen(false);
                    }}
                    className="w-full border-b px-4 py-3 text-left transition-colors last:border-b-0"
                    style={{
                      borderColor: "var(--color-border)",
                      backgroundColor: "transparent",
                    }}
                  >
                    <p
                      className="text-sm"
                      style={{ color: "var(--color-text-primary)" }}
                    >
                      {n.message}
                    </p>
                    <p
                      className="mt-0.5 text-xs"
                      style={{ color: "var(--color-text-muted)" }}
                    >
                      {new Date(n.createdAt).toLocaleDateString()}
                    </p>
                  </button>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

```



### 7. 在业务操作里触发通知

上面我们只测试了

```bash
管理员通过车辆审核，通知车主
```

的场景， 那么针对其他不同的场景，我们需要设计不同的通知类型。

#### 7.1 编写通知常量类型

把通知类型统一管理，新建 `UUcars.API/Entities/NotificationTypes.cs`：

```csharp
namespace UUcars.API.Entities;

/// <summary>
///     通知类型常量
///     前端根据 Type 决定点击后跳转到哪个页面
/// </summary>
public static class NotificationTypes
{
    public const string CarApproved = "CarApproved";    // → 车辆详情页
    public const string CarRejected = "CarRejected";    // → 车辆编辑页
    public const string NewOrder = "NewOrder";          // → 销售订单列表
    public const string OrderCancelled = "OrderCancelled"; // → 销售订单列表
}
```

根据不同的业务场景，补充推送通知的服务：

- 通知卖家审核通过
- 通知卖家审核被拒绝
- 通知卖家有新订单
- 通知卖家订单被取消

#### 7.2 更新 AdminCarService

**在 `ApproveAsync` 的 `try` 块里，缓存清理之后加入：**

```csharp
// ✅ 新增：通知卖家审核通过
await _notificationService.SendNotificationAsync(
    car.SellerId,
    NotificationTypes.CarApproved,
    $"Your car listing \"{car.Title}\" has been approved and is now live!",
    relatedId: car.Id,
    cancellationToken: cancellationToken);
```

**在 `RejectAsync` 的 `try` 块里，缓存清理之后加入：**

```csharp
// ✅ 新增：通知卖家审核被拒绝
await _notificationService.SendNotificationAsync(
    car.SellerId,
    NotificationTypes.CarRejected,
    $"Your car listing \"{car.Title}\" was not approved. Please review and resubmit.",
    relatedId: car.Id,
    cancellationToken: cancellationToken);
```

#### 7.3 更新 OrderService

在`CreateAsync` 里，缓存清理之后加入通知

找到这一行：

```csharp
await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
```

在这行之后加入：

```csharp
// ✅ 新增：通知卖家有新订单
// car 对象在前面已经通过 GetByIdAsync 取出，直接用 car.SellerId 和 car.Title
await _notificationService.SendNotificationAsync(
    car.SellerId,
    NotificationTypes.NewOrder,
    $"You have a new order for \"{car.Title}\"!",
    relatedId: order.Id,
    cancellationToken: cancellationToken);
```

**`CancelAsync` 里，状态更新成功后加入通知**

找到 `_logger.LogInformation("Order {OrderId} cancelled", orderId)` 这行之前，加入：

```csharp
// ✅ 新增：通知卖家订单被取消
// order.Car 已经通过 Include 加载，直接使用
await _notificationService.SendNotificationAsync(
    order.Car.SellerId,
    NotificationTypes.OrderCancelled,
    $"The order for \"{order.Car.Title}\" has been cancelled by the buyer.",
    relatedId: order.Id,
    cancellationToken: cancellationToken);
```

### 8. 通知详情跳转

客户端查看通知详情后，需要根据不同的通知类型，跳转到不同的操作页面。

`NotificationBell`组件中定义辅助方法：

```tsx
...
import type { Notification } from "@/types";
import { useNavigate } from "react-router-dom";


export default function NotificationBell() {
  ...
  const navigate = useNavigate();

  // 根据通知类型决定点击后跳转到哪里
  function getNotificationUrl(notification: Notification): string {
    switch (notification.type) {
      case "CarApproved":
        return `/cars/${notification.relatedId}`;
      case "CarRejected":
        return `/cars/${notification.relatedId}/edit`;
      case "NewOrder":
      case "OrderCancelled":
        return "/profile/sales";
      default:
        return "/";
    }
  }

  ...

    return () => {
      connection.stop();
    };
  }, [queryClient]); // ✅ 依赖项只有 queryClient，整个生命周期只连接一次 SignalR

  return (
    <div className="relative">
      ...
    </div>
  );
}

```

点击阅读通知时跳转页面

```tsx
...
import type { Notification } from "@/types";
import { useNavigate } from "react-router-dom";


export default function NotificationBell() {
  ...
  const navigate = useNavigate();

  // 根据通知类型决定点击后跳转到哪里
  function getNotificationUrl(notification: Notification): string {
    switch (notification.type) {
      case "CarApproved":
        return `/cars/${notification.relatedId}`;
      case "CarRejected":
        return `/cars/${notification.relatedId}/edit`;
      case "NewOrder":
      case "OrderCancelled":
        return "/profile/sales";
      default:
        return "/";
    }
  }

  ...

  return (
    <div className="relative">
      <button
        ...
      </button>

      {isOpen && (
        <>
          <div
            className="fixed inset-0 z-10"
            onClick={() => setIsOpen(false)}
          />

          <div
            ...
            <div className="max-h-80 overflow-y-auto">
              {notifications.length === 0 ? (
                <p
                  className="px-4 py-6 text-center text-sm"
                  style={{ color: "var(--color-text-muted)" }}
                >
                  No unread notifications
                </p>
              ) : (
                notifications.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      readMutation.mutate(n.id);
                      setIsOpen(false);
                      // 点击跳转
                      navigate(getNotificationUrl(n));
                    }}
                    className="w-full border-b px-4 py-3 text-left transition-colors last:border-b-0"
                    style={{
                      borderColor: "var(--color-border)",
                      backgroundColor: "transparent",
                    }}
                  >
                    ...
                  </button>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

```



### 9 后端单元测试

#### 9.1 新建 FakeNotificationService

新建 `UUcars.Tests/Fakes/FakeNotificationService.cs`：

```csharp
using UUcars.API.DTOs.Responses;
using UUcars.API.Services.Notifications;

namespace UUcars.Tests.Fakes;

public class FakeNotificationService : INotificationService
{
    public record SentNotification(
        int UserId,
        string Type,
        string Message,
        int? RelatedId);

    public List<SentNotification> SentNotifications { get; } = new();

    public Task SendNotificationAsync
    (
        int userId,
        string type,
        string message,
        int? relatedId = null,
        CancellationToken cancellationToken = default)
    {
        SentNotifications.Add(new SentNotification(userId, type, message, relatedId));
        return Task.CompletedTask;
    }

    public Task<List<NotificationResponse>> GetUnreadNotificationsAsync(
        int userId,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(new List<NotificationResponse>());
    }

    public Task MarkNotificationAsReadAsync(
        int notificationId,
        int userId,
        CancellationToken cancellationToken = default)
    {
        return Task.CompletedTask;
    }

    public Task MarkAllNotificationsAsReadAsync(
        int userId,
        CancellationToken cancellationToken = default)
    {
        return Task.CompletedTask;
    }
}
```

#### 9.2 更新 AdminCarServiceTests

`AdminCarService` 构造函数多了 `INotificationService`，更新 CreateService 辅助方法：

```csharp
...
namespace UUcars.Tests.Services;

public class AdminCarServiceTests
{

    private static AdminCarService CreateService(
        ICarRepository carRepository,
        IAuditLogService? auditLogService = null,
        // ✅ 新增
        INotificationService? notificationService = null)
    {
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;
        var context = new AppDbContext(options);

        var httpContextAccessor = new HttpContextAccessor();
        var currentUserService = new CurrentUserService(httpContextAccessor);

        return new AdminCarService(
            new FakeCacheService(),
            carRepository,
            NullLogger<AdminCarService>.Instance,
            auditLogService ?? new FakeAuditLogService(),
            currentUserService,
            // ✅ 新增
            context, notificationService ?? new FakeNotificationService()
        );
    }

	...
}


```

#### 9.3 新增通知测试

在 `AdminCarServiceTests.cs` 里加入：

```csharp
// 新增推送通知测试

[Fact]
public async Task ApproveAsync_WhenSuccessful_SendsNotificationToSeller()
{
    var fakeRepo = new FakeCarRepository();
    var fakeNotifications = new FakeNotificationService();
    var service = CreateService(fakeRepo, notificationService: fakeNotifications);

    fakeRepo.Seed(new Car
    {
        Id = 1,
        SellerId = 42,
        Title = "My Test Car",
        Brand = "Toyota",
        Model = "Corolla",
        Year = 2020,
        Price = 10000,
        Mileage = 50000,
        Status = CarStatus.PendingReview,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    });

    await service.ApproveAsync(1);

    // 验证通知被发送给卖家（SellerId = 42）
    Assert.Single(fakeNotifications.SentNotifications);
    Assert.Equal(42, fakeNotifications.SentNotifications[0].UserId);
    Assert.Equal(NotificationTypes.CarApproved,
        fakeNotifications.SentNotifications[0].Type);
}

[Fact]
public async Task RejectAsync_WhenSuccessful_SendsNotificationToSeller()
{
    var fakeRepo = new FakeCarRepository();
    var fakeNotifications = new FakeNotificationService();
    var service = CreateService(fakeRepo, notificationService: fakeNotifications);

    fakeRepo.Seed(new Car
    {
        Id = 1,
        SellerId = 42,
        Title = "My Test Car",
        Brand = "Toyota",
        Model = "Corolla",
        Year = 2020,
        Price = 10000,
        Mileage = 50000,
        Status = CarStatus.PendingReview,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    });

    await service.RejectAsync(1);

    Assert.Single(fakeNotifications.SentNotifications);
    Assert.Equal(42, fakeNotifications.SentNotifications[0].UserId);
    Assert.Equal(NotificationTypes.CarRejected,
        fakeNotifications.SentNotifications[0].Type);
}
```

#### 9.4 更新 OrderServiceTests

`OrderService` 构造函数多了 `INotificationService`，更新 CreateService 辅助方法：

```c#
...

namespace UUcars.Tests.Services;

public class OrderServiceTests
{
    private static AppDbContext CreateDbContext()
    {
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;
        return new AppDbContext(options);
    }

    private static OrderService CreateService(
        AppDbContext context,
        FakeCarRepository? carRepo = null,
        // ✅ 新增
        INotificationService? notificationService = null)
    {
        var orderRepo = new EfOrderRepository(context);
        return new OrderService(
            new FakeCacheService(),
            carRepo ?? new FakeCarRepository(),
            context,
            NullLogger<OrderService>.Instance,
            orderRepo,
            // 新增通知
            notificationService ?? new FakeNotificationService()
        );
    }

    ...

}
```

#### 9.5 新增orderService里通知的测试

 新增2个创建订单通知测试：

- CreateAsync_WhenSuccessful_SendsNewOrderNotificationToSeller
- CancelAsync_WhenSuccessful_SendsOrderCancelledNotificationToSeller

```c#
[Fact]
public async Task CreateAsync_WhenSuccessful_SendsNewOrderNotificationToSeller()
{
    // Arrange
    var context = CreateDbContext();
    var carRepo = new FakeCarRepository();
    var fakeNotifications = new FakeNotificationService();

    var buyer = new User
    {
        Id = 2,
        Username = "buyer",
        Email = "buyer@test.com",
        PasswordHash = "hash",
        Role = UserRole.User,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    };

    var seller = new User
    {
        Id = 10,
        Username = "seller",
        Email = "seller@test.com",
        PasswordHash = "hash",
        Role = UserRole.User,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    };

    var car = new Car
    {
        Id = 1,
        SellerId = 10,
        Price = 260000,
        Status = CarStatus.Published,
        Title = "BMW 3 Series",
        Brand = "BMW",
        Model = "3 Series",
        Year = 2020,
        Mileage = 15000,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    };

    context.Users.AddRange(buyer, seller);
    context.Cars.Add(car);
    await context.SaveChangesAsync();

    carRepo.Seed(car);

    var service = CreateService(
        context,
        carRepo,
        fakeNotifications);

    // Act
    var result = await service.CreateAsync(
        buyer.Id,
        new OrderCreateRequest { CarId = car.Id });

    // Assert
    var notification =
        Assert.Single(fakeNotifications.SentNotifications);

    Assert.Equal(seller.Id, notification.UserId);
    Assert.Equal(
        NotificationTypes.NewOrder,
        notification.Type);
    Assert.Equal(result.Id, notification.RelatedId);
}

[Fact]
public async Task CancelAsync_WhenSuccessful_SendsOrderCancelledNotificationToSeller()
{
    // Arrange
    var context = CreateDbContext();
    var carRepo = new FakeCarRepository();
    var fakeNotifications = new FakeNotificationService();

    var buyer = new User
    {
        Id = 2,
        Username = "buyer",
        Email = "buyer@test.com",
        PasswordHash = "hash",
        Role = UserRole.User,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    };

    var seller = new User
    {
        Id = 10,
        Username = "seller",
        Email = "seller@test.com",
        PasswordHash = "hash",
        Role = UserRole.User,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    };

    var car = new Car
    {
        Id = 1,
        SellerId = seller.Id,
        Price = 260000,
        Status = CarStatus.Sold,
        Title = "BMW 3 Series",
        Brand = "BMW",
        Model = "3 Series",
        Year = 2020,
        Mileage = 15000,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    };

    var order = new Order
    {
        Id = 1,
        CarId = car.Id,
        BuyerId = buyer.Id,
        SellerId = seller.Id,
        Price = car.Price,
        Status = OrderStatus.Pending,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    };

    context.Users.AddRange(buyer, seller);
    context.Cars.Add(car);
    context.Orders.Add(order);
    await context.SaveChangesAsync();

    carRepo.Seed(car);

    var service = CreateService(
        context,
        carRepo,
        fakeNotifications);

    // Act
    var result = await service.CancelAsync(
        order.Id,
        buyer.Id);

    // Assert
    var notification =
        Assert.Single(fakeNotifications.SentNotifications);

    Assert.Equal(seller.Id, notification.UserId);
    Assert.Equal(
        NotificationTypes.OrderCancelled,
        notification.Type);
    Assert.Equal(result.Id, notification.RelatedId);
}
```



### 10. 本地验证

#### 10.1 验证 SignalR 连接

1. 卖家账号登录前端
2. 打开 DevTools → Network → WS（WebSocket 过滤）
3. 应该看到一条到 `/hubs/notification` 的 WebSocket 连接，状态是 101 Switching Protocols

如果这里连接一直建立不起来、Network 面板里 negotiate 请求直接报跨域 相关错误，第一时间去确认 `app.UseCors(...)` 中间件是不是真的注册在 `app.MapHub<NotificationHub>(...)` 之前生效。

#### 10.2 验证实时通知

1. 用两个浏览器窗口（或无痕 + 普通）分别以卖家和 Admin 身份登录
2. 有一辆车处于 PendingReview 状态
3. Admin 窗口点击 Approve
4. 卖家窗口**立即**弹出 Toast 通知，不需要刷新
5. 铃铛角标数字增加 1

#### 10.3 验证持久化

1. 卖家关闭浏览器窗口（或退出登录再重新登录）
2. 重新打开后铃铛角标仍然显示未读数
3. 点开铃铛，能看到历史未读通知列表



### 11. 编译和测试

```bash
dotnet build
dotnet test
cd uucars-web && npm run build
```



### 12. Git 提交

```bash
git add .
git commit -m "feat: SignalR real-time notifications with persistence"
git push origin feature/v3-signalr-notifications

git checkout develop
git merge --no-ff feature/v3-signalr-notifications \
  -m "merge: feature/v3-signalr-notifications into develop"
git push origin develop

git branch -d feature/v3-signalr-notifications
git push origin --delete feature/v3-signalr-notifications
```



### Step 70 完成状态

```
知识点：
✅ 理解 SignalR 的传输方式选择（WebSocket → SSE → Long Polling 自动降级）
✅ 理解 Hub 和 Group 的概念（同一用户的多个连接加入同一个 `user-{id}` Group）
✅ 理解 SignalR JWT 从 QueryString 取 Token 的原因（WebSocket 不支持自定义请求头）
✅ 理解通知为什么要持久化（用户离线时推送失败，重新上线可从数据库恢复）
✅ 理解推送失败静默处理的原因（用户不在线是正常情况，不能影响主流程）
✅ 理解为什么 Hub 内部不能沿用 CurrentUserService（IHttpContextAccessor
   面向 HTTP 请求-响应周期设计，Hub 是长连接场景，应直接用 Context.User）
✅ 理解 IHubContext<T> 的作用（让 Hub 外部的普通服务也能向指定 Group 推送消息）
✅ 理解 ExecuteUpdateAsync 的适用场景（批量更新不需要先加载实体到内存）

实现（后端）：
✅ Notification 实体 + NotificationTypes 常量 + EF 配置
✅ Migration: AddNotificationsTable
✅ AuthExtensions 更新（SignalR JWT QueryString 配置）
✅ NotificationGroups 统一 Group 命名
✅ NotificationHub（从 Context.UserIdentifier 解析 userId，并将连接加入用户 Group）
✅ INotificationService 接口 + NotificationService 实现（写DB + 向用户 Group 推送完整通知对象）
✅ NotificationsController（GET/PUT 三个接口，用 CurrentUserService 完全没问题）
✅ AdminCarService：Approve/Reject 时发送通知
✅ OrderService：CreateAsync/CancelAsync 时发送通知
✅ Program.cs：AddSignalR + MapHub

实现（前端）：
✅ @microsoft/signalr 安装
✅ NotificationBell 组件
✅ Layout 集成 NotificationBell
✅ NotificationResponse 类型定义

测试：
✅ FakeNotificationService
✅ AdminCarServiceTests 更新（加入 FakeNotificationService）
✅ 新增2个通知测试（Approve/Reject 发送通知给正确的卖家）
✅ OrderServiceTests 更新（Create/Cancel 验证通知类型、目标卖家和关联订单）
```

## Step 71 · Admin 数据面板

### 这一步做什么

Step 70 完成了实时通知，系统已经能够处理车辆发布、审核、下单、成交和用户通知。

但现在 Admin 只能处理一条条具体业务记录：

```
查看待审核车辆
→ Approve / Reject / Delete
→ 查看审计日志
```

Admin 仍然无法回答更高层的问题：

```
平台现在有多少车辆？
有多少车辆还在等待审核？
本月产生了多少订单？
本月实际完成了多少交易额？
最近 30 天的车辆和收入趋势如何？
平台上哪些品牌最多？
```

这些问题与普通列表查询不同。

列表查询回答的是：

```
“有哪些记录？”
```

Dashboard 统计回答的是：

```
“这些记录整体呈现什么状态和趋势？”
```

这一步会以 Admin Dashboard 为载体，学习：

- SQL Aggregate；
- `Count`、`Sum` 和 `GroupBy`；
- UTC 日期边界；
- 时间序列补零；
- Dashboard DTO；
- 短期缓存；
- Recharts；
- 图表数据与页面状态处理。

最终数据流是：

```bash
Cars / Orders / Users
        ↓
EfAdminStatsRepository
        ↓
AdminStatsService
        ↓
Redis 5 分钟缓存
        ↓
GET /admin/stats
        ↓
TanStack Query
        ↓
统计卡片 + LineChart + PieChart
```

同时，Step 63 已经完成了审计日志的写入和查询接口，但目前还没有前端页面使用它。

审计日志继续使用现有接口：

```
GET /admin/audit-logs
```

本步骤将在 Dashboard 中加入审计日志表格和分页。



### 1. 切出功能分支

先检查当前状态：

```
git status --short --branch
```

确认在干净的 `develop` 后：

```
git pull --ff-only origin develop
git checkout -b feature/v3-admin-dashboard
git push -u origin feature/v3-admin-dashboard
```



### 2. SQL Aggregate 聚合查询

普通查询通常返回一组记录：

```
SELECT *
FROM Cars
WHERE Status = 'Published'
```

Aggregate 查询不会返回每一辆车，而是把多行数据压缩为一个结果：

```
SELECT COUNT(*)
FROM Cars
WHERE Status = 'Published'
```

常见 Aggregate：

```
COUNT   统计记录数量
SUM     合计数值
AVG     平均值
MIN     最小值
MAX     最大值
```

在 EF Core 中对应：

```
await query.CountAsync();
await query.SumAsync();
await query.AverageAsync();
await query.MinAsync();
await query.MaxAsync();
```

#### 2.1 为什么不能先 `ToListAsync` 再统计？

下面的写法虽然能工作，但会把所有车辆加载到应用内存：

```
var cars = await _context.Cars.ToListAsync();

var totalCars = cars.Count(c => c.Status != CarStatus.Deleted);
```

生成的过程是：

```
SQL Server 读取所有 Cars 行
→ 把全部字段传给 API
→ EF Core 创建全部 Car 对象
→ C# 在内存里 Count
```

正确写法：

```
var totalCars = await _context.Cars
    .CountAsync(c => c.Status != CarStatus.Deleted);
```

生成的是类似：

```
SELECT COUNT(*)
FROM Cars
WHERE Status <> 'Deleted'
```

统计发生在数据库中，只返回一个数字。

#### 2.2 Aggregate 查询还需要 `AsNoTracking` 吗？

变更追踪针对的是加载进内存的 Entity。

`CountAsync`、`SumAsync` 和投影后的 `GroupBy` 不会返回完整 Entity，因此本身没有大量实体追踪成本。

因此，这类聚合查询不需要额外调用 `AsNoTracking()`。真正关键的是：

```
不要先加载 Entity
而要让数据库完成聚合
```



### 3. 实现一个最小的 Aggregate 查询

我们同样采用项目约定的分层结构：

```
Controller
  负责 HTTP

Service
  负责业务规则和流程编排

Repository
  负责 EF Core 查询与持久化
```

因此，主要的操作如下：

```
新建 EfAdminStatsRepository
  → 数据库过滤
  → Count / Sum / GroupBy
  → 只返回数据库实际存在的聚合结果

新建 AdminStatsService
  → 决定业务时间范围
  → 补齐没有数据的日期
  → 组合最终 DTO
  → 处理 5 分钟缓存

AdminController 中新增接口 `GET /admin/stats`
  → 处理 HTTP 请求
  → 鉴权
  → 限流
```

我们先实现一个最小的查询：先让 Admin 能读到总车辆数， 来打通数据流。

#### 3.1 定义 Dashboard DTO

新建 `UUcars.API/DTOs/Responses/AdminStatsResponse.cs`

```c#
namespace UUcars.API.DTOs.Responses;

public sealed class AdminStatsResponse
{
    public int TotalCars { get; init; }
}
```

#### 3.2 定义统计数据 Repository

定义仓库接口，新建 `UUcars.API/Repositories/IAdminStatsRepository.cs`：

```c#
namespace UUcars.API.Repositories;

public interface IAdminStatsRepository
{
    Task<int> GetTotalCarsAsync(CancellationToken cancellationToken = default);
}
```

实现接口方法，新建 `UUcars.API/Repositories/EfAdminStatsRepository.cs`：

```c#
using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.Entities.Enums;

namespace UUcars.API.Repositories;

public class EfAdminStatsRepository : IAdminStatsRepository
{
    private readonly AppDbContext _context;

    public EfAdminStatsRepository(AppDbContext context)
    {
        _context = context;
    }

    public async Task<int> GetTotalCarsAsync(CancellationToken cancellationToken = default)
    {
        return await _context.Cars
            .CountAsync(c => c.Status != CarStatus.Deleted, cancellationToken);
    }
}
```

`CountAsync()` 会直接生成数据库聚合查询，不会把 `Car` 实体加载进内存，因此这里不需要额外调用 `AsNoTracking()`。

#### 3.3 实现 AdminStats 业务

新建 `UUcars.API/Services/AdminStatsService.cs`：

```c#
using UUcars.API.DTOs.Responses;
using UUcars.API.Repositories;

namespace UUcars.API.Services;

public class AdminStatsService
{
    private readonly IAdminStatsRepository _adminStatsRepository;

    public AdminStatsService(IAdminStatsRepository adminStatsRepository)
    {
        _adminStatsRepository = adminStatsRepository;
    }

    public async Task<AdminStatsResponse> GetStatsAsync(
        CancellationToken cancellationToken = default)
    {
        var totalCars = await _adminStatsRepository.GetTotalCarsAsync(cancellationToken);

        return new AdminStatsResponse
        {
            TotalCars = totalCars
        };
    }
}
```

#### 3.4 在 AdminController 新增接口

在 `UUcars.API/Controllers/AdminController.cs`中新增接口，并调用AdminStatsService

```c#
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Services;

namespace UUcars.API.Controllers;

[ApiController]
[Route("admin")]
[Authorize(Roles = "Admin")] // Controller 级别：所有 Admin 接口都需要 Admin 角色
public class AdminController : ControllerBase
{
    private readonly AdminCarService _adminCarService;
    private readonly AdminStatsService _adminStatsService;

    public AdminController(AdminCarService adminCarService, AdminStatsService adminStatsService)
    {
        _adminCarService = adminCarService;
        _adminStatsService = adminStatsService;
    }

    ...

    // 新增统计数据接口
    // GET /admin/stats
    [HttpGet("stats")]
    public async Task<IActionResult> GetStats(CancellationToken cancellationToken)
    {
        var stats = await _adminStatsService.GetStatsAsync(cancellationToken);
        return Ok(ApiResponse<AdminStatsResponse>.Ok(stats));
    }
}
```

#### 3.5 注册服务

在 `UUcars.API/Program.cs` 的 Repository 和 Service 注册区域加入：

```c#
builder.Services.AddScoped<IAdminStatsRepository, EfAdminStatsRepository>();
builder.Services.AddScoped<AdminStatsService>();
```

#### 3.6 业务验证

在 Scalar 中发送请求：

```
GET /admin/stats
```

预期结果：

```json
{
  "success": true,
  "data": {
    "totalCars": 41
  },
  "message": null,
  "errors": null
}
```

这样，实现了一个最小的Aggregate 查询， 并打通了完整的后端数据流。



### 4. Dashboard DTO 设计

Dashboard 的统计数据除了上面实现的 `totalCars` 指标外，还需要包含其他核心指标和图表数据。因此接下来定义完整的统计口径和响应 DTO。

#### 4.1 约定“统计口径”

统计代码最容易出现的问题，不是语法错误，而是不同人对同一个指标有不同理解。

例如：

```
monthlyOrders
```

可能表示：

```
本月创建的全部订单
本月完成的订单
本月仍处于 Pending 的订单
本月除 Cancelled 外的订单
```

这几种写法都能通过编译，但返回的是完全不同的业务答案。

因此，Dashboard 开发不能从 `CountAsync()` 开始，而应该先把每个指标的含义锁定。

##### 统计卡片

Dashboard 需要显示 6 个统计卡片：

```
totalCars
  = Draft + PendingReview + Published + Sold
  = 排除 Deleted

pendingCars
  = PendingReview

publishedCars
  = Published
  = 不包含 Sold

totalUsers
  = Users 表全部记录
  = 包含 Admin Seed

monthlyOrders
  = 当前 UTC 月内创建的全部订单
  = 根据 CreatedAt 判断
  = 不因为后来 Cancelled 就从历史订单量里消失

monthlyRevenue
  = 当前 UTC 月内完成的订单金额
  = 只统计 Completed
  = 根据完成时间判断
```

`monthlyOrders` 和 `monthlyRevenue` 的口径不同，这是有意的。

订单量回答的是：

```
“这个月产生了多少购买行为？”
```

成交额回答的是：

```
“这个月真正完成了多少交易？”
```

Pending 和 Cancelled 订单都是已经产生过的订单，所以计入订单量；但它们没有形成真实成交，所以不能计入收入。

除了上面的 6 个统计卡片，还需要按日期和品牌维度返回趋势与分布数据：

##### 每日新增车辆

```
dailyNewCars
  = 近 30 个 UTC 日期内创建的车辆数量
  = 根据 Car.CreatedAt
  = 包括后来变成 Deleted 的车辆
```

这里与 `totalCars` 的口径不同。

`totalCars` 是当前状态快照：

```
“平台现在有多少非 Deleted 车辆？”
```

`dailyNewCars` 是历史事件趋势：

```
“这些日期当时创建了多少车辆？”
```

如果一辆车创建后又被删除，创建事件仍然真实发生过。因此它仍然进入历史新增趋势。

##### 每日收入

```
dailyRevenue
  = 近 30 个 UTC 日期内完成的订单金额
  = Status == Completed
  = 根据订单完成时间分组
```

##### 品牌分布

```
brandDistribution
  = Published + Sold
  = 按 Brand 分组
  = Count 降序
  = 数量相同时 Brand 升序
  = 只取前 10
```

> 为什么不包含 Draft 和 PendingReview？
>
> 因为这些车辆还没有真正进入公开市场。Dashboard 的品牌分布要表达的是已经进入市场的车辆构成，而不是卖家尚未完成或 Admin 尚未通过的草稿。
>
> 为什么包含 Sold？
>
> 因为 Sold 车辆曾经真实进入市场，也反映平台历史上的品牌构成。

上面的一些指标都涉及到了时间维度：

```
当前 UTC 月
近 30 个 UTC 日期
订单完成时间
```

需要对这些时间维度进行统一约定。

##### 近 30 天的边界

```
包含今天
共 30 个 UTC 日期
```

如果今天是：

```
2026-08-08
```

范围就是：

```
2026-07-10 00:00:00 UTC
到
2026-08-09 00:00:00 UTC
```

查询使用半开区间：

```
timestamp >= start
timestamp < endExclusive
```

不是：

```
timestamp <= 2026-08-08 23:59:59.999
```

原因是数据库时间精度可能比毫秒更细。使用下一天的 00:00 作为 exclusive end，不需要猜测一天最后一刻的精度。

##### 订单完成时间

当前 `Order` 只有：

```
CreatedAt
UpdatedAt
```

没有 `CompletedAt`，收入应该按什么时间计算？

订单完成时，`OrderService.CompleteAsync` 会执行：

```
order.Status = OrderStatus.Completed;
order.UpdatedAt = DateTime.UtcNow;
```

当前状态机只允许：

```
Pending → Completed
Pending → Cancelled
```

Completed 订单没有后续编辑流程，所以在目前代码中：

```
Completed 订单的 UpdatedAt = 订单完成时间
```

因此可以使用：

```
Status == Completed + UpdatedAt
```

来统计成交额。

这依赖一个当前成立的业务约束：

> Completed 订单完成后不会再次更新。

如果以后允许修改 Completed 订单，`UpdatedAt` 就不再等同于完成时间，那时才应该增加专用 `CompletedAt`。

#### 4.2 定义 Dashboard DTO

前端发送一次 Dashboard 统计 API 请求：

```bash
GET /admin/stats
```

接口需要返回统一的完整 Dashboard DTO，而不需要为不同指标分别设计 API 请求。

因此需要定义完整的 Dashboard DTO 来对应 Dashboard 统计指标。

修改 `UUcars.API/DTOs/Responses/AdminStatsResponse.cs`，加入完整的 9 个顶层属性：

```c#
namespace UUcars.API.DTOs.Responses;

public class AdminStatsResponse
{
    // 核心指标（统计卡片用）
    public int TotalCars { get; set; }
    public int PendingCars { get; set; }
    public int PublishedCars { get; set; }
    public int TotalUsers { get; set; }
    public int MonthlyOrders { get; set; }
    public decimal MonthlyRevenue { get; set; }

    // 趋势数据 （折线图用）
    public List<DailyCountDto> DailyNewCars { get; set; } = [];
    public List<DailyRevenueDto> DailyRevenue { get; set; } = [];

    // 品牌分布 （饼图用）
    public List<BrandCountDto> BrandDistribution { get; set; } = [];
}

public class DailyCountDto
{
    public DateOnly Date { get; set; }
    public int Count { get; set; }
}

public class DailyRevenueDto
{
    public DateOnly Date { get; set; }
    public decimal Revenue { get; set; }
}

public class BrandCountDto
{
    public string Brand { get; set; } = string.Empty;
    public int Count { get; set; }
}
```

>**为什么日期使用 `DateOnly`？**
>
>这些数据代表：
>
>```
>2026-08-08 这个 UTC 日期桶
>```
>
>不是某一个具体时刻。
>
>如果返回完整 `DateTime`：
>
>```
>"2026-08-08T00:00:00Z"
>```
>
>前端可能把它转成浏览器本地时区，导致日期移动。
>
>使用 `DateOnly` 后 JSON 表达为：
>
>```
>"2026-08-08"
>```
>
>更符合时间序列日期桶的语义。



### 5. 实现完整的 Repository

#### 5.1 补齐接口方法

补充 `IAdminStatsRepository` 接口里的方法：

```c#
public interface IAdminStatsRepository
{
    // ── 核心指标 ─────────────────────────────────────────────
    Task<int> GetTotalCarsAsync(CancellationToken cancellationToken = default);
    Task<int> GetPendingCarsAsync(CancellationToken cancellationToken = default);
    Task<int> GetPublishedCarsAsync(CancellationToken cancellationToken = default);
    Task<int> GetTotalUsersAsync(CancellationToken cancellationToken = default);
    Task<int> GetMonthlyOrdersAsync(DateTime startOfMonth, CancellationToken cancellationToken = default);
    Task<decimal> GetMonthlyRevenueAsync(DateTime startOfMonth, CancellationToken cancellationToken = default);

    // ── 趋势数据 ─────────────────────────────────────────────
    Task<List<DailyCountDto>> GetDailyNewCarsAsync(DateTime dailyFrom, DateTime dailyTo,
        CancellationToken cancellationToken = default);

    Task<List<DailyRevenueDto>> GetDailyRevenueAsync(DateTime dailyFrom, DateTime dailyTo,
        CancellationToken cancellationToken = default);

    // ── 品牌分布 ─────────────────────────────────────────────
    Task<List<BrandCountDto>> GetBrandDistributionAsync(int top, CancellationToken cancellationToken = default);
}
```

然后在 `EfAdminStatsRepository` 中实现这些方法。

#### 5.2 实现核心指标

```c#
public class EfAdminStatsRepository : IAdminStatsRepository
{
    private readonly AppDbContext _context;

    public EfAdminStatsRepository(AppDbContext context)
    {
        _context = context;
    }

    // ── 核心指标 ─────────────────────────────────────────────
    public Task<int> GetTotalCarsAsync(CancellationToken cancellationToken = default)
    {
        return _context.Cars
            .CountAsync(c => c.Status != CarStatus.Deleted, cancellationToken);
    }

    public Task<int> GetPendingCarsAsync(CancellationToken cancellationToken = default)
    {
        return _context.Cars
            .CountAsync(c => c.Status == CarStatus.PendingReview, cancellationToken);
    }

    public Task<int> GetPublishedCarsAsync(CancellationToken cancellationToken = default)
    {
        return _context.Cars
            .CountAsync(c => c.Status == CarStatus.Published, cancellationToken);
    }

    public Task<int> GetTotalUsersAsync(CancellationToken cancellationToken = default)
    {
        return _context.Users.CountAsync(cancellationToken);
    }

    public Task<int> GetMonthlyOrdersAsync(
        DateTime startOfMonth,
        CancellationToken cancellationToken = default)
    {
        return _context.Orders
            .CountAsync(o => o.CreatedAt >= startOfMonth &&
                             o.CreatedAt < startOfMonth.AddMonths(1), cancellationToken);
    }

    public async Task<decimal> GetMonthlyRevenueAsync(
        DateTime startOfMonth,
        CancellationToken cancellationToken = default)
    {
        // SumAsync 在没有数据时返回 null（因为类型是 decimal?），
        // 所以这里用 ?? 0m 保证返回值不为 null
        var result = await _context.Orders
            .Where(o => o.Status == OrderStatus.Completed &&
                        o.UpdatedAt >= startOfMonth &&
                        o.UpdatedAt < startOfMonth.AddMonths(1))
            .Select(o => (decimal?)o.Price)
            .SumAsync(cancellationToken);

        return result ?? 0m;
    }

}
```

#### 5.3 实现趋势数据

##### 理解 `GroupBy`：从一个总数到每天一个数字

月度收入只需要一个数字，例如：

```
monthlyRevenue = 85000
```

折线图需要的是一组日期，例如：

```
2026-08-01 → 0
2026-08-02 → 18000
2026-08-03 → 0
2026-08-04 → 25000
```

如果只写：

```
SumAsync()
```

所有日期会被合并成一个总数。

要按日期分别计算，必须先分组：

```
先按日期把记录分成多组
→ 每组分别 Count 或 Sum
```

SQL 类似：

```
SELECT
    CAST(CreatedAt AS date) AS Date,
    COUNT(*) AS Count
FROM Cars
GROUP BY CAST(CreatedAt AS date)
```

EF Core 对应：

```
.GroupBy(c => c.CreatedAt.Date)
.Select(group => new
{
    Date = group.Key,
    Count = group.Count()
})
```

`group.Key` 是日期，`group.Count()` 是该日期内的车辆数量。

##### 近 30 天每日新增车辆

```c#
public async Task<List<DailyCountDto>> GetDailyNewCarsAsync(
    DateTime dailyFrom,
    DateTime dailyTo,
    CancellationToken cancellationToken = default)
{
    return await _context.Cars
        .Where(c => c.CreatedAt >= dailyFrom && c.CreatedAt < dailyTo)
        .GroupBy(c => c.CreatedAt.Date).Select(g => new DailyCountDto
            {
                Date = DateOnly.FromDateTime(g.Key),
                Count = g.Count()
            }
        ).OrderBy(item => item.Date)
        .ToListAsync(cancellationToken);
}
```

这里没有过滤 `CarStatus`（排除 Deleted），因为这个指标统计历史创建事件。

##### 近 30 天每日收入

```c#
public async Task<List<DailyRevenueDto>> GetDailyRevenueAsync(
    DateTime dailyFrom,
    DateTime dailyTo,
    CancellationToken cancellationToken = default)
{
    return await _context.Orders
        .Where(o => o.Status == OrderStatus.Completed && o.UpdatedAt >= dailyFrom && o.UpdatedAt < dailyTo)
        .GroupBy(o => o.UpdatedAt.Date).Select(g => new DailyRevenueDto
        {
            Date = DateOnly.FromDateTime(g.Key),
            Revenue = g.Sum(o => o.Price)
        }).OrderBy(item => item.Date).ToListAsync(cancellationToken);
}
```

##### 数据库没有记录的日期去哪了？

假设数据库只有：

```
08-01：2 辆
08-03：1 辆
```

`GroupBy` 返回：

```
[
  { "date": "08-01", "count": 2 },
  { "date": "08-03", "count": 1 }
]
```

数据库不会自动创造：

```
08-02：0
```

如果直接把结果交给折线图，横轴会从 08-01 跳到 08-03。视觉上可能像两天连续，实际上中间缺了一天。

因此需要补零。

补零不属于数据库聚合，而属于 Dashboard 的业务展示规则：

```
无数据日期也必须显示
```

所以补零放在 Service，不放 Repository。

#### 5.4 实现品牌分布

品牌分布同样交给数据库完成过滤、分组、排序和截取。Repository 最终只把前 10 条结果返回给 Service。

##### 如何稳定排序？

如果 Toyota 和 BMW 都有 5 辆：

```
Toyota 5
BMW    5
```

只写：

```
OrderByDescending(item => item.Count)
```

数据库不保证两条相同 Count 的记录顺序。不同调用可能返回不同顺序，饼图颜色也会跟着交换。

增加：

```
.ThenBy(item => item.Brand)
```

后：

```
BMW
Toyota
```

顺序固定，图表颜色和图例更稳定。

##### `Take(10)` 的使用

查询的正确思路：

```
数据库 GroupBy
→ 数据库排序
→ 数据库 Top 10
→ API 只接收 10 条
```

完整实现如下：

```c#
public Task<List<BrandCountDto>> GetBrandDistributionAsync(
    int top,
    CancellationToken cancellationToken = default)
{
    return _context.Cars
        .Where(c => c.Status == CarStatus.Published || c.Status == CarStatus.Sold)
        .GroupBy(c => c.Brand)
        .Select(g => new BrandCountDto
        {
            Brand = g.Key,
            Count = g.Count()
        })
        .OrderByDescending(item => item.Count)
        .ThenBy(item => item.Brand)
        .Take(top)
        .ToListAsync(cancellationToken);
}
```



### 6. 实现完整的 AdminStatsService 业务

在前面的最小 Aggregate 查询基础上，接下来补齐剩余指标。开始实现之前，先解决 UTC 时间边界和时间序列补零两个问题。

#### 6.1 UTC 边界问题

月度指标和趋势查询都依赖“当前时间”：

```c#
var nowUtc = DateTime.UtcNow;
```

在service中直接这样写，运行时没有问题，但测试很难固定“现在”。比如要测试：

```
当前时间是 2026-08-01 00:00:00 UTC
```

如果代码内部直接读取系统时钟，测试无法控制这个值，只能依赖实际日期。

.NET 提供了：

```
TimeProvider
```

它把“取得当前时间”抽象成一个依赖：

```
生产环境 → TimeProvider.System
测试环境 → 固定时间的 FakeTimeProvider
```

这不是为了抽象而抽象，而是为了解决 UTC 边界无法稳定测试的问题。

这样我们得到此刻时间如下：

```c#
var nowUtc = _timeProvider.GetUtcNow().UtcDateTime;
```

#### 6.2 时间序列如何补齐？

现在的查询逻辑是 `GroupBy`——**它只会返回"有数据的那些天"**。

```
假设近 30 天里，只有第 1 天、第 5 天、第 10 天创建了新车：
GroupBy 的结果：[{Date: "第1天", Count: 3}, {Date: "第5天", Count: 1}, {Date: "第10天", Count: 2}]

第2、3、4、6、7、8、9天完全不在结果里（不是 Count=0，而是压根没有这一行）
```

对折线图来说，这是个真实问题：

```
Recharts 拿到这个不连续的数组，X 轴会怎么显示？
→ 数据点之间的间距不是按真实天数算的，而是按数组里"第几个元素"算的
→ 图表看起来会是"数据点均匀分布"，但实际上第1天到第5天中间空了3天没有画出来
→ 视觉上完全无法看出"这段时间是真的没有新车，还是查询漏掉了"
```

折线图需要一条连续的时间轴，每一天都要有对应的值（哪怕是0），这样才能正确反映"哪几天是真的没有活动"。

#### 6.3 实现 `AdminStatsService` 业务逻辑

先在 `Program.cs` 注册系统时钟：

```c#
builder.Services.AddSingleton<TimeProvider>(TimeProvider.System);
```

实现基础逻辑

```c#
public class AdminStatsService
{
    private readonly IAdminStatsRepository _adminStatsRepository;
    private readonly TimeProvider _timeProvider;

    public AdminStatsService(IAdminStatsRepository adminStatsRepository, TimeProvider timeProvider)
    {
        _adminStatsRepository = adminStatsRepository;
        _timeProvider = timeProvider;
    }

    public async Task<AdminStatsResponse> GetStatsAsync(
        CancellationToken cancellationToken = default)
    {
        // 获取当前时间戳
        var nowUtc = _timeProvider.GetUtcNow().UtcDateTime;

        // ── 核心指标 ─────────────────────────────────────────────
        var totalCars = await _adminStatsRepository.GetTotalCarsAsync(cancellationToken);
        var pendingCars = await _adminStatsRepository.GetPendingCarsAsync(cancellationToken);
        var publishedCars = await _adminStatsRepository.GetPublishedCarsAsync(cancellationToken);
        var totalUsers = await _adminStatsRepository.GetTotalUsersAsync(cancellationToken);

        // 当前月份的第一天
        var startOfMonth = new DateTime(nowUtc.Year, nowUtc.Month, 1, 0, 0, 0, DateTimeKind.Utc);

        var monthlyOrders = await _adminStatsRepository.GetMonthlyOrdersAsync(startOfMonth, cancellationToken);
        var monthlyRevenue =
            await _adminStatsRepository.GetMonthlyRevenueAsync(startOfMonth, cancellationToken);

        // ── 趋势数据 ─────────────────────────────────────────────
        var todayUtc = DateOnly.FromDateTime(nowUtc);
        var dailyFrom = todayUtc
            .AddDays(-29)
            .ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);
        var dailyTo = todayUtc
            .AddDays(1)
            .ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);

        var dailyNewCars = await _adminStatsRepository.GetDailyNewCarsAsync(dailyFrom, dailyTo, cancellationToken);
        var dailyRevenue = await _adminStatsRepository.GetDailyRevenueAsync(dailyFrom, dailyTo, cancellationToken);

        // ── 品牌分布 ─────────────────────────────────────────────
        var brandDistribution = await _adminStatsRepository.GetBrandDistributionAsync(10, cancellationToken);

        return new AdminStatsResponse
        {
            TotalCars = totalCars,
            PendingCars = pendingCars,
            PublishedCars = publishedCars,
            TotalUsers = totalUsers,
            MonthlyOrders = monthlyOrders,
            MonthlyRevenue = monthlyRevenue,
            DailyNewCars = dailyNewCars,
            DailyRevenue = dailyRevenue,
            BrandDistribution = brandDistribution
        };
    }
}
```

**查询数据补零**

补零应该紧跟在 Repository 查询之后、组装最终 `AdminStatsResponse` 之前完成。在 `AdminStatsService.cs` 里加两个辅助方法，对 `dailyNewCars` 和 `dailyRevenue` 分别做补零。

先明确日期窗口的定义：**近30天，包含今天，一共30个自然日**。

定义辅助方法：

```c#
private static List<DailyCountDto> FillMissingDailyNewCars(
    DateTime dailyFrom,
    DateTime dailyTo,
    List<DailyCountDto> dailyNewCarsFromDatabase)
{
    // 将数据库实际返回的“日期 → 新增车辆数”转换为便于按日期查找的结构。
    // Repository 已经按日期 GroupBy，因此每个日期只会有一条记录。
    var countByDate = dailyNewCarsFromDatabase.ToDictionary(
        item => item.Date,
        item => item.Count);

    // 最终返回给前端的完整 30 天序列。
    var completedDailyNewCars = new List<DailyCountDto>();

    // dailyFrom 是包含边界，dailyTo 是不包含边界；
    // 每次循环处理一个 UTC 日期，直到 dailyTo 前一天。
    for (
        var currentDateTime = dailyFrom;
        currentDateTime < dailyTo;
        currentDateTime = currentDateTime.AddDays(1))
    {
        var currentDate = DateOnly.FromDateTime(currentDateTime);

        completedDailyNewCars.Add(new DailyCountDto
        {
            Date = currentDate,

            // 数据库有当天记录时使用真实数量；
            // 没有记录时补 0，确保图表时间轴连续。
            Count = countByDate.GetValueOrDefault(currentDate, 0)
        });
    }

    return completedDailyNewCars;
}

private static List<DailyRevenueDto> FillMissingDailyRevenue(
    DateTime dailyFrom,
    DateTime dailyTo,
    List<DailyRevenueDto> dailyRevenueFromDatabase)
{
    // 将数据库实际返回的“日期 → 当日成交额”转换为按日期查找的结构。
    var revenueByDate = dailyRevenueFromDatabase.ToDictionary(
        item => item.Date,
        item => item.Revenue);

    // 最终返回给前端的完整 30 天序列。
    var completedDailyRevenue = new List<DailyRevenueDto>();

    // 与 Repository 使用相同的 [dailyFrom, dailyTo) UTC 时间范围。
    for (
        var currentDateTime = dailyFrom;
        currentDateTime < dailyTo;
        currentDateTime = currentDateTime.AddDays(1))
    {
        var currentDate = DateOnly.FromDateTime(currentDateTime);

        completedDailyRevenue.Add(new DailyRevenueDto
        {
            Date = currentDate,

            // 数据库没有当天成交订单时，成交额应为 0。
            Revenue = revenueByDate.GetValueOrDefault(currentDate, 0m)
        });
    }

    return completedDailyRevenue;
}
```

使用补零辅助方法实现完整逻辑。

```c#
public class AdminStatsService
{
    private readonly IAdminStatsRepository _adminStatsRepository;
    private readonly TimeProvider _timeProvider;

    public AdminStatsService(IAdminStatsRepository adminStatsRepository, TimeProvider timeProvider)
    {
        _adminStatsRepository = adminStatsRepository;
        _timeProvider = timeProvider;
    }

    public async Task<AdminStatsResponse> GetStatsAsync(
        CancellationToken cancellationToken = default)
    {
        // 获取当前时间戳
        var nowUtc = _timeProvider.GetUtcNow().UtcDateTime;

        // ── 核心指标 ─────────────────────────────────────────────
        var totalCars = await _adminStatsRepository.GetTotalCarsAsync(cancellationToken);
        var pendingCars = await _adminStatsRepository.GetPendingCarsAsync(cancellationToken);
        var publishedCars = await _adminStatsRepository.GetPublishedCarsAsync(cancellationToken);
        var totalUsers = await _adminStatsRepository.GetTotalUsersAsync(cancellationToken);

        // 当前月份的第一天
        var startOfMonth = new DateTime(nowUtc.Year, nowUtc.Month, 1, 0, 0, 0, DateTimeKind.Utc);

        var monthlyOrders = await _adminStatsRepository.GetMonthlyOrdersAsync(startOfMonth, cancellationToken);
        var monthlyRevenue =
            await _adminStatsRepository.GetMonthlyRevenueAsync(startOfMonth, cancellationToken);

        // ── 趋势数据 ─────────────────────────────────────────────
        var todayUtc = DateOnly.FromDateTime(nowUtc);
        var dailyFrom = todayUtc
            .AddDays(-29)
            .ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);
        var dailyTo = todayUtc
            .AddDays(1)
            .ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);

        var dailyNewCars = await _adminStatsRepository.GetDailyNewCarsAsync(dailyFrom, dailyTo, cancellationToken);
        var dailyRevenue = await _adminStatsRepository.GetDailyRevenueAsync(dailyFrom, dailyTo, cancellationToken);


        // ── 品牌分布 ─────────────────────────────────────────────
        var brandDistribution = await _adminStatsRepository.GetBrandDistributionAsync(10, cancellationToken);

        return new AdminStatsResponse
        {
            TotalCars = totalCars,
            PendingCars = pendingCars,
            PublishedCars = publishedCars,
            TotalUsers = totalUsers,
            MonthlyOrders = monthlyOrders,
            MonthlyRevenue = monthlyRevenue,
            DailyNewCars = FillMissingDailyNewCars(dailyFrom, dailyTo, dailyNewCars),
            DailyRevenue = FillMissingDailyRevenue(dailyFrom, dailyTo, dailyRevenue),
            BrandDistribution = brandDistribution
        };
    }

    // ── 补零辅助方法 ─────────────────────────────────────────────
    ...
}
```

controller不用做修改，继续使用现有的接口。使用 Scalar 或 Postman 进行简单测试：

```json
{
    "success": true,
    "data": {
        "totalCars": 41,
        "pendingCars": 0,
        "publishedCars": 27,
        "totalUsers": 40,
        "monthlyOrders": 2,
        "monthlyRevenue": 12000.00,
        "dailyNewCars": [
            {
                "date": "2026-07-27",
                "count": 0
            },
            ...省略， 总共30个
            {
                "date": "2026-08-25",
                "count": 0
            }
        ],
        "dailyRevenue": [
            {
                "date": "2026-07-27",
                "revenue": 0
            },
            ...省略， 总共30个
            {
                "date": "2026-08-25",
                "revenue": 0
            }
        ],
        "brandDistribution": [
            {
                "brand": "Toyota",
                "count": 8
            },
            {
                "brand": "Honda",
                "count": 7
            },
            {
                "brand": "MAZDA",
                "count": 7
            },
            {
                "brand": "Nissan",
                "count": 5
            },
            {
                "brand": "BMW",
                "count": 2
            },
            {
                "brand": "Ford",
                "count": 2
            },
            {
                "brand": "Hyundai",
                "count": 2
            },
            {
                "brand": "Subaru",
                "count": 2
            },
            {
                "brand": "HHH",
                "count": 1
            },
            {
                "brand": "Kia",
                "count": 1
            }
        ]
    },
    "message": null,
    "errors": null
}
```



### 7. 优化：加入缓存策略

Dashboard 查询不是一条 SQL。一次请求需要：

- 基础 Count；
- 月订单 Count；
- 月收入 Sum；
- 每日车辆 GroupBy；
- 每日收入 GroupBy；
- 品牌 GroupBy。

这些查询远比读取一条车辆详情昂贵。

但 Dashboard 数据也不要求每一秒绝对实时。Admin 能接受：

```
最多延迟 5 分钟
```

因此适合缓存整个 `AdminStatsResponse`：

```
第一次请求
→ 查询数据库
→ 组合 DTO
→ 写入 Redis

5 分钟内再次请求
→ 直接返回 Redis DTO
→ 不执行统计 SQL
```

当前 `/admin/stats` 一次请求会执行：

```
4 个核心 Count
+ 2 个月度聚合
+ 2 个每日 GroupBy
+ 1 个品牌 GroupBy
= 9 条数据库查询
```

这些结果总是一起展示，最合理的缓存粒度是“完整的 `AdminStatsResponse`”，而不是为每个数字建立一个 key。

#### 7.1 缓存策略

```
缓存 key：admin:stats
缓存内容：完整 AdminStatsResponse
TTL：5 分钟
模式：Cache-Aside
```

请求流程：

```
GET /admin/stats
    ↓
Redis 是否有 admin:stats？
    ├─ 有 → 反序列化并直接返回，不执行 9 条查询
    └─ 没有 → 执行现有统计逻辑 → Redis 保存 5 分钟 → 返回结果
```

这里使用一个固定 key 是正确的，因为该 API 没有分页、筛选条件或用户私有数据；所有 Admin 看到的是同一份平台总览。

#### 7.2 不做主动失效

本步骤应采用“5 分钟 TTL 自然过期”，不在车辆、订单、注册等每一个写操作后主动删除 `admin:stats`。

原因是这份 Dashboard 本来就定义为短期缓存数据，允许最多五分钟延迟。若现在加入主动失效，需要修改多个业务 Service：

```
CarService
AdminCarService
OrderService
UserService
```

还要逐一判断每种状态变更是否影响哪些统计，复杂度会突然升高。

因此本步骤的资料一致性定义为：

```
Dashboard 最多显示五分钟前的数据。
五分钟后，下一个请求自动重新聚合。
```

如果未来产品要求“管理员审核通过后卡片必须立刻变化”，再单独做主动失效步骤。

#### 7.3 新增统一缓存 Key

在 `UUcars.API/Services/Cache/CacheKeys.cs` 的 `CacheKeys` 类中加入：

```c#
// Admin Dashboard 的完整统计数据。
// 此接口没有分页或筛选参数，因此所有 Admin 共用一个固定 Key。
public const string AdminStats = "admin:stats";
```

这里不需要 `Prefix`，因为只有一个 Dashboard 结果，没有 `page1`、`page2` 这类需要批量删除的 key。

#### 7.4 在 Service 中加入缓存

```c#
public class AdminStatsService
{
    private readonly IAdminStatsRepository _adminStatsRepository;
    private readonly TimeProvider _timeProvider;
    private readonly ICacheService _cache;

    public AdminStatsService(IAdminStatsRepository adminStatsRepository, TimeProvider timeProvider, ICacheService cache)
    {
        _adminStatsRepository = adminStatsRepository;
        _timeProvider = timeProvider;
        _cache = cache;
    }

    public async Task<AdminStatsResponse> GetStatsAsync(
        CancellationToken cancellationToken = default)
    {
        // Dashboard 没有分页、筛选或用户私有数据，
        // 因此所有 Admin 共用同一个统计缓存 Key。
        var cacheKey = CacheKeys.AdminStats;

        // 缓存命中：直接返回 Redis 中的 AdminStatsResponse。
        // 缓存未命中：才执行下面 lambda 内的完整统计逻辑。
        return await _cache.GetOrSetAsync(cacheKey, async () =>
        {
            // 获取当前 UTC 时间。它放在 lambda 内，
            // 只有真的需要重新查询统计数据时才会计算时间边界。
            var nowUtc = _timeProvider.GetUtcNow().UtcDateTime;

            // ── 核心指标 ─────────────────────────────────────────────
            ...

            // ── 趋势数据 ─────────────────────────────────────────────
            ...

            // ── 品牌分布 ─────────────────────────────────────────────
            ...
        }, TimeSpan.FromMinutes(5), cancellationToken);
    }

    // ── 补零辅助方法 ─────────────────────────────────────────────
    ...
}
```

终端项目根目录中，手动验证是否配置成功

```bash
docker exec uucars-redis redis-cli --scan --pattern 'uucars:admin:stats'
```

预计输出

```bash
uucars:admin:stats
```

### 8. 后端测试

`GET /admin/stats` 的风险主要来自三部分：

```
时间边界是否正确；
真实 SQL 聚合是否正确；
非 Admin 是否被拒绝。
```

缓存可以通过真实 Redis 手动验证：

```
第一次请求：Cache MISS + SQL 查询
第二次请求：Cache HIT + 无 SQL 查询
```

因此自动化测试不再重复 Redis 行为。现有 `SqlServerTestFactory` 也会用 `FakeCacheService` 替换真实 Redis，确保集成测试不依赖本地缓存服务。

本步骤只新增三项测试：

```
1. Service 单元测试：
   固定 UTC 时间，验证近 30 天范围和补零。

2. API 集成测试：
   使用真实 SQL Server，验证 Deleted 排除、月度统计、每日成交额和 Top 10 品牌。

3. API 集成测试：
   验证普通用户访问 GET /admin/stats 得到 403。
```

不测试：

```
DTO 属性
Controller 的简单转发
Redis 序列化
CacheKey 字符串
每一个 CountAsync 的独立实现
```

#### 8.1 Service 单元测试

新建 `FakeAdminStatsRepository`, 使用fake Repository 来隔离数据库

```c#
public class FakeAdminStatsRepository : IAdminStatsRepository
{
    public AdminStatsResponse Stats { get; set; } = new();

    // ── IAdminStatsRepository 实现 ─────────────────────────────
    public Task<int> GetTotalCarsAsync(CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.TotalCars);
    }

    public Task<int> GetPendingCarsAsync(CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.PendingCars);
    }

    public Task<int> GetPublishedCarsAsync(CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.PublishedCars);
    }

    public Task<int> GetTotalUsersAsync(CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.TotalUsers);
    }

    public Task<int> GetMonthlyOrdersAsync(DateTime startOfMonth, CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.MonthlyOrders);
    }

    public Task<decimal> GetMonthlyRevenueAsync(DateTime startOfMonth,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.MonthlyRevenue);
    }

    public Task<List<DailyCountDto>> GetDailyNewCarsAsync(DateTime dailyFrom, DateTime dailyTo,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.DailyNewCars);
    }

    public Task<List<DailyRevenueDto>> GetDailyRevenueAsync(DateTime dailyFrom, DateTime dailyTo,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.DailyRevenue);
    }

    public Task<List<BrandCountDto>> GetBrandDistributionAsync(int top,
        CancellationToken cancellationToken = default)
    {
        return Task.FromResult(Stats.BrandDistribution);
    }
}
```

实现单元测试逻辑，新建`AdminStatsServiceTests`

```c#
using UUcars.API.DTOs.Responses;
using UUcars.API.Services;
using UUcars.Tests.Fakes;

namespace UUcars.Tests.Services;

public class AdminStatsServiceTests
{
    // 和现有 CarServiceTests、OrderServiceTests 保持相同结构：
    // 统一在辅助方法中创建被测试的 Service。
    private static AdminStatsService CreateService(
        FakeAdminStatsRepository repository,
        TimeProvider? timeProvider = null)
    {
        return new AdminStatsService(
            repository,
            timeProvider ?? TimeProvider.System,
            new FakeCacheService());
    }

    [Fact]
    public async Task GetStatsAsync_ShouldFillMissingDaysForLastThirtyDays()
    {
        // Arrange
        var repository = new FakeAdminStatsRepository
        {
            Stats = new AdminStatsResponse
            {
                DailyNewCars =
                [
                    new DailyCountDto
                    {
                        Date = new DateOnly(2026, 7, 30),
                        Count = 2
                    },
                    new DailyCountDto
                    {
                        Date = new DateOnly(2026, 8, 28),
                        Count = 1
                    }
                ],
                DailyRevenue =
                [
                    new DailyRevenueDto
                    {
                        Date = new DateOnly(2026, 8, 27),
                        Revenue = 12000m
                    }
                ]
            }
        };

        // 固定“当前时间”，避免测试结果随着真实日期变化。
        var timeProvider = new FixedTimeProvider(
            new DateTimeOffset(
                2026, 8, 28,
                12, 0, 0,
                TimeSpan.Zero));

        var service = CreateService(repository, timeProvider);


        // Act
        var result = await service.GetStatsAsync();

        // Assert：近 30 天必须正好返回 30 项
        Assert.Equal(30, result.DailyNewCars.Count);
        Assert.Equal(30, result.DailyRevenue.Count);

        // Assert：包含今天，从 29 天前开始
        Assert.Equal(
            new DateOnly(2026, 7, 30),
            result.DailyNewCars[0].Date);

        Assert.Equal(
            new DateOnly(2026, 8, 28),
            result.DailyNewCars[^1].Date);

        // Assert：数据库已有的数据保留原值
        Assert.Equal(
            2,
            result.DailyNewCars.Single(item => item.Date == new DateOnly(2026, 7, 30)).Count);

        Assert.Equal(
            1,
            result.DailyNewCars.Single(item => item.Date == new DateOnly(2026, 8, 28)).Count);

        Assert.Equal(
            12000m,
            result.DailyRevenue.Single(item => item.Date == new DateOnly(2026, 8, 27)).Revenue);

        // Assert：数据库没有返回的日期补 0
        Assert.Equal(
            0,
            result.DailyNewCars.Single(item => item.Date == new DateOnly(2026, 7, 31)).Count);

        Assert.Equal(
            0m,
            result.DailyRevenue.Single(item => item.Date == new DateOnly(2026, 7, 31)).Revenue);
    }
}

// TimeProvider.System 会读取运行测试时的真实时间。
// 这个测试替代实现只返回构造时传入的固定 UTC 时间。
internal class FixedTimeProvider : TimeProvider
{
    private readonly DateTimeOffset _utcNow;

    public FixedTimeProvider(DateTimeOffset utcNow)
    {
        _utcNow = utcNow;
    }

    public override DateTimeOffset GetUtcNow()
    {
        return _utcNow;
    }
}
```

#### 8.2 集成测试

这个测试集中验证同一个目标：

```
真实数据库中的统计数据
经过完整 HTTP 请求后
是否形成正确的 AdminStatsResponse
普通用户权限测试
```

在 `CoreFlowIntegrationTests` 类中加入Admin 统计集成测试的逻辑

```c#
// ===== Admin Dashboard =====

[Fact]
public async Task GetAdminStats_AsAdmin_ShouldReturnCorrectStatistics()
{
    // Arrange
    var nowUtc = DateTime.UtcNow;
    var todayUtc = nowUtc.Date;

    var startOfMonth = new DateTime(
        nowUtc.Year,
        nowUtc.Month,
        1,
        0, 0, 0,
        DateTimeKind.Utc);

    var startOfNextMonth = startOfMonth.AddMonths(1);

    await using var db = Factory.GetDbContext();

    var seller = new User
    {
        Username = "stats-seller",
        Email = "stats-seller@example.com",
        PasswordHash = "test-hash",
        Role = UserRole.User,
        EmailConfirmed = true,
        CreatedAt = nowUtc,
        UpdatedAt = nowUtc
    };

    var buyer = new User
    {
        Username = "stats-buyer",
        Email = "stats-buyer@example.com",
        PasswordHash = "test-hash",
        Role = UserRole.User,
        EmailConfirmed = true,
        CreatedAt = nowUtc,
        UpdatedAt = nowUtc
    };

    db.Users.AddRange(seller, buyer);
    await db.SaveChangesAsync();

    // Published + Sold 共 11 个品牌。
    // Toyota 有 3 辆，其余品牌各 1 辆。
    // Top 10 排序后，ZzzTestBrand 应被排除。
    var marketCarDefinitions = new (string Brand, CarStatus Status)[]
    {
        ("Toyota", CarStatus.Published),
        ("Toyota", CarStatus.Published),
        ("Toyota", CarStatus.Sold),
        ("Mazda", CarStatus.Published),
        ("Honda", CarStatus.Published),
        ("Ford", CarStatus.Published),
        ("BMW", CarStatus.Published),
        ("Audi", CarStatus.Published),
        ("Nissan", CarStatus.Published),
        ("Hyundai", CarStatus.Published),
        ("Kia", CarStatus.Published),
        ("Suzuki", CarStatus.Published),
        ("ZzzTestBrand", CarStatus.Published)
    };

    var marketCars = marketCarDefinitions
        .Select((item, index) => new Car
        {
            Title = $"{item.Brand} test car {index + 1}",
            Brand = item.Brand,
            Model = "Test Model",
            Year = 2020,
            Price = 10000m,
            Mileage = 50000,
            SellerId = seller.Id,
            Status = item.Status,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        })
        .ToList();

    var pendingCar = new Car
    {
        Title = "Pending test car",
        Brand = "PendingBrand",
        Model = "Test Model",
        Year = 2020,
        Price = 10000m,
        Mileage = 50000,
        SellerId = seller.Id,
        Status = CarStatus.PendingReview,
        CreatedAt = nowUtc,
        UpdatedAt = nowUtc
    };

    var draftCar = new Car
    {
        Title = "Draft test car",
        Brand = "DraftBrand",
        Model = "Test Model",
        Year = 2020,
        Price = 10000m,
        Mileage = 50000,
        SellerId = seller.Id,
        Status = CarStatus.Draft,
        CreatedAt = nowUtc,
        UpdatedAt = nowUtc
    };

    var deletedCar = new Car
    {
        Title = "Deleted test car",
        Brand = "DeletedBrand",
        Model = "Test Model",
        Year = 2020,
        Price = 10000m,
        Mileage = 50000,
        SellerId = seller.Id,
        Status = CarStatus.Deleted,
        CreatedAt = nowUtc,
        UpdatedAt = nowUtc
    };

    db.Cars.AddRange(marketCars);
    db.Cars.AddRange(pendingCar, draftCar, deletedCar);
    await db.SaveChangesAsync();

    var soldCar = marketCars.Single(
        car => car.Status == CarStatus.Sold);

    db.Orders.AddRange(
        // 本月第一刻创建：计入 monthlyOrders。
        // 本月完成：计入 monthlyRevenue。
        new Order
        {
            CarId = soldCar.Id,
            BuyerId = buyer.Id,
            SellerId = seller.Id,
            Price = 10000m,
            Status = OrderStatus.Completed,
            CreatedAt = startOfMonth,
            UpdatedAt = nowUtc
        },

        // Pending 订单计入 monthlyOrders，
        // 但不计入 monthlyRevenue。
        new Order
        {
            CarId = soldCar.Id,
            BuyerId = buyer.Id,
            SellerId = seller.Id,
            Price = 5000m,
            Status = OrderStatus.Pending,
            CreatedAt = startOfMonth,
            UpdatedAt = nowUtc
        },

        // 上月创建，不计入 monthlyOrders；
        // 本月完成，所以计入 monthlyRevenue。
        new Order
        {
            CarId = soldCar.Id,
            BuyerId = buyer.Id,
            SellerId = seller.Id,
            Price = 20000m,
            Status = OrderStatus.Completed,
            CreatedAt = startOfMonth.AddTicks(-1),
            UpdatedAt = nowUtc
        },

        // 下月第一刻创建并完成，
        // 不进入当前月份的订单量和成交额。
        new Order
        {
            CarId = soldCar.Id,
            BuyerId = buyer.Id,
            SellerId = seller.Id,
            Price = 40000m,
            Status = OrderStatus.Completed,
            CreatedAt = startOfNextMonth,
            UpdatedAt = startOfNextMonth
        });

    await db.SaveChangesAsync();

    // 使用测试数据库中已经存在的 Admin 登录
    var loginResponse = await Client.PostAsync(
        "/auth/login",
        JsonContent(new
        {
            email = "admin@uucars.com",
            password = "Admin@123456"
        }));

    var adminToken =
        (await DeserializeAsync<ApiResponse<LoginData>>(loginResponse))
        ?.Data?.Token;

    SetBearerToken(adminToken!);

    // Act
    var response = await Client.GetAsync("/admin/stats");

    // Assert
    Assert.Equal(HttpStatusCode.OK, response.StatusCode);

    var result =
        await DeserializeAsync<ApiResponse<AdminStatsResponse>>(response);

    Assert.NotNull(result);
    Assert.True(result.Success);
    Assert.NotNull(result.Data);

    var stats = result.Data;

    // 13 辆 Published/Sold + Pending + Draft；
    // Deleted 不计入 totalCars。
    Assert.Equal(15, stats.TotalCars);
    Assert.Equal(1, stats.PendingCars);
    Assert.Equal(12, stats.PublishedCars);

    // 测试数据库保留 1 个 Admin，再加入 seller 和 buyer。
    Assert.Equal(3, stats.TotalUsers);

    // 当前月创建了 2 个订单；
    // 当前月完成金额为 10000 + 20000。
    Assert.Equal(2, stats.MonthlyOrders);
    Assert.Equal(30000m, stats.MonthlyRevenue);

    // Service 应返回连续的最近 30 个 UTC 日期。
    Assert.Equal(30, stats.DailyNewCars.Count);
    Assert.Equal(30, stats.DailyRevenue.Count);
    Assert.Equal(
        DateOnly.FromDateTime(todayUtc.AddDays(-29)),
        stats.DailyNewCars[0].Date);
    Assert.Equal(
        DateOnly.FromDateTime(todayUtc),
        stats.DailyNewCars[^1].Date);

    // 所有 16 辆车都在今天创建。
    // dailyNewCars 记录创建事件，因此 Deleted 也包含在内。
    Assert.Equal(
        16,
        stats.DailyNewCars.Single(
            item => item.Date == DateOnly.FromDateTime(todayUtc)).Count);

    // 两个 Completed 订单在今天完成。
    Assert.Equal(
        30000m,
        stats.DailyRevenue.Single(
            item => item.Date == DateOnly.FromDateTime(todayUtc)).Revenue);

    // 品牌只返回前 10。
    Assert.Equal(10, stats.BrandDistribution.Count);
    Assert.Equal("Toyota", stats.BrandDistribution[0].Brand);
    Assert.Equal(3, stats.BrandDistribution[0].Count);
    Assert.DoesNotContain(
        stats.BrandDistribution,
        item => item.Brand == "ZzzTestBrand");
}
```

普通用户权限测试， 继续在 `CoreFlowIntegrationTests` 中加入：

```c#
[Fact]
public async Task GetAdminStats_WithNonAdminToken_ShouldReturn403()
{
    // Arrange
    var userToken = await RegisterAndLoginAsync(
        "stats-user@example.com",
        "stats-user");

    SetBearerToken(userToken);

    // Act
    var response = await Client.GetAsync("/admin/stats");

    // Assert
    Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
}
```

运行测试

```bash
dotnet build
dotnet test --filter AdminStats
dotnet test
```



### 9. 前端请求数据

现在完成前端请求数据的逻辑，包括路由跳转、HTTP 请求和响应数据接收。

#### 9.1 新建 AdminDashboardPage 组件

先新建一个简单的 `AdminDashboardPage` 页面，用来确认路由能够正常渲染：

```tsx
function AdminDashboardPage() {
  return <div>AdminDashboardPage</div>;
}

export default AdminDashboardPage;

```

#### 9.2 配置跳转路由

当前 `router.tsx` 里 Admin 路由的 index 渲染的是 `AdminPendingPage`， 需要新增一个 `/admin/dashboard` 子路由，并把 index 改为指向 Dashboard。

```ts
// 新增 import
import AdminDashboardPage from "@/pages/AdminDashboardPage";

// Admin 路由更新
{
  element: <AdminRoute />,
  children: [
    {
      path: "/admin",
      element: withEB(<AdminPage />),
      children: [
          {
            index: true,
            element: <Navigate to="dashboard" replace />,
          },
          { path: "dashboard", element: withEB(<AdminDashboardPage />) },
          { path: "pending", element: withEB(<AdminPendingPage />) },
        ],
    },
  ],
},
```

#### 9.3 更新 AdminPage 导航

打开 `src/pages/AdminPage.tsx`，在 Pending Review 的导航链接之前加入 Dashboard 链接, 用来点击跳转页面

```tsx
// src/pages/AdminPage.tsx
import { NavLink, Outlet } from "react-router-dom";
import { ClipboardList, LayoutDashboard } from "lucide-react";

const tabs = [
  { to: "/admin/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/admin/pending", label: "Pending Review", icon: ClipboardList },
];

export default function AdminPage() {
  return (
    <div className="space-y-6">
      ...
    </div>
  );
}

```

#### 9.4 编写前端 API 接口

先建立与后端一致的 TypeScript contract。 新建 `uucars-web/src/types/admin.ts`：

```ts
export interface DailyCarStat {
  date: string;
  count: number;
}

export interface DailyRevenueStat {
  date: string;
  revenue: number;
}

export interface BrandDistribution {
  brand: string;
  count: number;
}

export interface AdminStats {
  totalCars: number;
  pendingCars: number;
  publishedCars: number;
  totalUsers: number;
  monthlyOrders: number;
  monthlyRevenue: number;
  dailyNewCars: DailyCarStat[];
  dailyRevenue: DailyRevenueStat[];
  brandDistribution: BrandDistribution[];
}

export interface AuditLog {
  id: number;
  adminId: number;
  adminUsername: string;
  action: string;
  entityType: string;
  entityId: number;
  detail: string | null;
  createdAt: string;
}
```

在 `uucars-web/src/types/index.ts` 中统一导出

```ts
export * from "./admin";
```

> 为什么日期在 C# 是 `DateOnly`，TypeScript 还是 `string`？
>
> TypeScript 运行时没有 `DateOnly`。HTTP JSON 传输的是：
>
> ```
> "2026-08-08"
> ```
>
> 因此前端类型应该诚实表示传输格式，而不是假装 Axios 自动把它变成 `Date`。

扩展 `adminApi`, 修改 `uucars-web/src/api/admin.ts` ，在现有 pending/approve/reject/delete 基础上新增：

```ts
getStats: async (): Promise<AdminStats> => {
  const response =
    await apiClient.get<ApiResponse<AdminStats>>("/admin/stats");

  return response.data.data!;
},

getAuditLogs: async (
  page = 1,
  pageSize = 10,
): Promise<PagedResponse<AuditLog>> => {
  const response =
    await apiClient.get<ApiResponse<PagedResponse<AuditLog>>>(
      "/admin/audit-logs",
      { params: { page, pageSize } },
    );

  return response.data.data!;
},
```

继续遵守当前 Axios 分工：

```
apiClient
  → token 和统一 transport error

adminApi
  → 具体 endpoint
  → 解包 response.data.data

页面
  → 只处理业务数据
```

页面不应该知道 Axios response 的层级。

#### 9.5 发送 HTTP 请求，拉取数据

在 `AdminDashboardPage` 组件中编写请求数据的逻辑。这里继续使用 TanStack Query。

Dashboard 有两类数据：

```
Stats
  → 固定一份
  → 后端缓存 5 分钟

Audit Logs
  → 有 page/pageSize
  → 翻页变化
```

如果把它们放进同一个 Query：

```
日志翻页
→ 整个 Query key 变化
→ Stats 也重新请求
```

所以使用两个独立 Query。

Stats：

```
useQuery({
  queryKey: ["admin", "stats"],
  queryFn: adminApi.getStats,
});
```

Audit Logs：

```
useQuery({
  queryKey: ["admin", "audit-logs", { page, pageSize }],
  queryFn: () => adminApi.getAuditLogs(page, pageSize),
});
```

Query key 表达依赖：

```
Stats 不依赖 page
Audit Logs 依赖 page/pageSize
```

因此日志翻页不会让 Stats Query key 改变。

先使用 `useQuery` 拉取数据，并进行简单渲染：

```tsx
import { adminApi } from "@/api";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";

const PAGE_SIZE = 10;
function AdminDashboardPage() {
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

  // ── 拉取统计数据 ─────────────────────────────────────────
  const { data: stats } = useQuery({
    queryKey: ["admin", "stats"],
    queryFn: () => adminApi.getStats(),
  });

  // ── 拉取审计日志 ─────────────────────────────────────────
  const { data: auditLogs } = useQuery({
    queryKey: ["admin", "audit-logs", { page, pageSize: PAGE_SIZE }],
    queryFn: () => adminApi.getAuditLogs(page, PAGE_SIZE),
  });

  return (
    <div>
      <h1>AdminDashboardPage</h1>
      <p>TotalCars: {stats?.totalCars}</p>
      <ul>
        {auditLogs?.items.map((i) => (
          <li key={i.id}>
            {i.action} - {i.entityId} - {i.createdAt}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default AdminDashboardPage;

```



### 10. Recharts 数据渲染

现在前端已经拿到数据，但仍然只是临时输出，例如：

```
<p>TotalCars: {stats?.totalCars}</p>
```

这一节要把数据转换成真正的 Dashboard：

```
AdminStats
├── 6 个核心指标 → 统计卡片
├── dailyNewCars → 每日新增车辆折线图
├── dailyRevenue → 每日成交额折线图
└── brandDistribution → 品牌分布饼图

Audit Logs
└── 表格 + 分页
```

#### 10.1 Recharts 概述和安装

Recharts 是基于 React 组件的数据可视化库。

不用 Recharts 时，我们需要自己处理：

```
SVG 坐标
数据比例
折线路径
坐标轴
Tooltip
图例
响应式尺寸
```

Recharts 把这些能力封装成 React 组件：

```
<LineChart>
  <XAxis />
  <YAxis />
  <Tooltip />
  <Line />
</LineChart>
```

在本项目中主要使用以下组件：

```
ResponsiveContainer   根据父容器尺寸调整图表
LineChart             折线图坐标系统
Line                  读取数据并绘制折线
XAxis / YAxis         横轴和纵轴
CartesianGrid         背景网格
Tooltip               鼠标悬停时显示数据
PieChart              饼图容器
Pie                   绘制品牌扇区
Legend                图例
```

`ResponsiveContainer` 会观察父容器尺寸，因此父元素必须具有真实高度。

下面先通过每日新增车辆折线图理解基本的数据映射。

以每日新增车辆折线图 `dailyNewCars` 为例，后端返回：

```
dailyNewCars: [
  { date: "2026-08-01", count: 2 },
  { date: "2026-08-02", count: 0 },
];
```

我们需要把数据传给图表：

```
<LineChart data={stats.dailyNewCars}>
```

再告诉各组件读取哪个属性：

```
<XAxis dataKey="date" />
<Line dataKey="count" />
```

关系是：

```
data             → 整个对象数组
XAxis dataKey    → 横轴读取 date
Line dataKey     → 折线读取 count
```

Recharts 的 `LineChart` 官方 API 把数据定义为对象数组，并通过 `dataKey` 选择对象属性。

在饼图中设置各扇区颜色时，当前 Recharts 已经将 `Cell` 标记为 deprecated，并计划在 Recharts 4 删除。因此不再使用 `Cell`，而是把 `fill` 直接加入饼图数据，例如：

```tsx
const brandChartData = stats.brandDistribution.map((item, index) => ({
  ...item,
  fill: PIE_COLORS[index % PIE_COLORS.length],
}));
```

安装 Recharts：

```bash
cd uucars-web
npm install recharts
```

不需要安装：

```
npm install @types/recharts
```

Recharts 自身已经包含 TypeScript 类型。

#### 10.2 处理 useQuery 响应状态

HTTP 请求不会直接从“没有数据”跳到“成功数据”，而是会经历：

```
Loading
Success
Error
```

对于数组数据，还可能出现：

```
Empty
```

因此，需要处理 `useQuery` 的不同响应状态。

Stats 和 Audit Logs 是两个独立 Query，所以状态也要独立处理。

修改两个 `useQuery` 的解构：

```tsx
const {
  data: stats,
  isLoading: statsIsLoading,
  error: statsError,
} = useQuery({
  queryKey: ["admin", "stats"],
  queryFn: () => adminApi.getStats(),
});

const {
  data: auditLogs,
  isLoading: auditLogsIsLoading,
  error: auditLogsError,
} = useQuery({
  queryKey: ["admin", "audit-logs", { page, pageSize: PAGE_SIZE }],
  queryFn: () => adminApi.getAuditLogs(page, PAGE_SIZE),
});
```

不能直接在页面顶部写：

```
if (statsError) {
  return <div>Failed</div>;
}
```

这样 Stats 请求失败时，已经成功取得的 Audit Logs 也会被整个隐藏。

正确结构是让两个区域分别处理自己的状态：

```tsx
return (
  <div className="space-y-6">
    {/* Stats 自己处理 Loading / Error / Success */}

    {/* Audit Logs 自己处理 Loading / Error / Empty / Success */}
  </div>
);
```

##### Stats Loading

项目已经有 `Skeleton`，直接引入使用

```
import { Skeleton } from "@/components/ui/skeleton";
```

Stats 加载时先显示六个卡片占位：

```tsx
{statsIsLoading && (
  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
    {Array.from({ length: 6 }).map((_, index) => (
      <Skeleton key={index} className="h-28" />
    ))}
  </div>
)}
```

##### Stats Error

```tsx
{statsError && (
  <div
    className="rounded-[var(--radius-lg)] border px-6 py-10 text-center text-sm"
    style={{
      color: "var(--color-danger)",
      borderColor: "var(--color-border)",
      backgroundColor: "var(--color-surface)",
    }}
  >
    Failed to load dashboard statistics. Please try again.
  </div>
)}
```

##### Stats Success

只有真正获得 `stats` 后才渲染卡片和图表：

```
{stats && (
  <>
    {/* 统计卡片 */}
    {/* 折线图 */}
    {/* 饼图 */}
  </>
)}
```

这样不需要使用不安全的：

```
stats!.totalCars
```

完整的架构：

```tsx
import { adminApi } from "@/api";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";

const PAGE_SIZE = 10;
function AdminDashboardPage() {
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");

  // ── 拉取统计数据 ─────────────────────────────────────────
  const {
    data: stats,
    isLoading: statsIsLoading,
    error: statsError,
  } = useQuery({
    queryKey: ["admin", "stats"],
    queryFn: () => adminApi.getStats(),
  });

  // ── 拉取审计日志 ─────────────────────────────────────────
  const {
    data: auditLogs,
    isLoading: auditLogsIsLoading,
    error: auditLogsError,
  } = useQuery({
    queryKey: ["admin", "audit-logs", { page, pageSize: PAGE_SIZE }],
    queryFn: () => adminApi.getAuditLogs(page, PAGE_SIZE),
  });

  return (
    <div className="space-y-6">
      {/* Stats Loading */}
      {statsIsLoading && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <Skeleton key={index} className="h-28" />
          ))}
        </div>
      )}

      {/* Stats Error */}
      {statsError && (
        <div
          className="rounded-[var(--radius-lg)] border px-6 py-10 text-center text-sm"
          style={{
            color: "var(--color-danger)",
            borderColor: "var(--color-border)",
            backgroundColor: "var(--color-surface)",
          }}
        >
          Failed to load dashboard statistics. Please try again.
        </div>
      )}

      {/* Stats Success */}
      {stats && (
        <>
          <p>stats</p>
          {/* 6 张统计卡片 */}

          {/* 两个折线图 */}

          {/* 品牌分布饼图 */}
        </>
      )}

      {/* Audit Logs 独立区域 */}
      <Card>
        {/* /* Audit Loading / Error / Empty / Success */}
        {auditLogsIsLoading && (
          <div className="space-y-3">
            {Array.from({ length: 5 }).map((_, index) => (
              <Skeleton key={index} className="h-10" />
            ))}
          </div>
        )}
        {auditLogsError && (
          <div
            className="py-10 text-center text-sm"
            style={{ color: "var(--color-danger)" }}
          >
            Failed to load audit logs. Please try again.
          </div>
        )}
        {auditLogs && (
          <>
            <p>audit logs</p>
            {/* auditLogs表格 */}
          </>
        )}
      </Card>
    </div>
  );
}

export default AdminDashboardPage;
```

#### 10.3 新西兰格式与 UTC 日期桶

统计接口返回的是原始数字和日期字符串。前端在显示时需要统一使用新西兰格式。

在 `AdminDashboardPage.tsx` 中定义这些格式转换的辅助方法

```tsx
...

const PAGE_SIZE = 10;

// ── 格式化辅助方法 ─────────────────────────────────────────
// 普通数字：使用新西兰千分位格式
const formatNumber = (value: number) => value.toLocaleString("en-NZ");

// 金额：使用新西兰元格式
const formatCurrency = (value: number) =>
  value.toLocaleString("en-NZ", {
    style: "currency",
    currency: "NZD",
  });

// 趋势图日期：将 yyyy-MM-dd 显示为 dd/MM
const formatChartDate = (value: string) => {
  const [, month, day] = value.split("-");
  return `${day}/${month}`;
};

// 审计日志时间：将 UTC 时间转换为用户本地时间，并使用新西兰格式
const formatAuditDate = (value: string) => {
  const utcValue = value.endsWith("Z") ? value : `${value}Z`;

  return new Date(utcValue).toLocaleString("en-NZ", {
    dateStyle: "medium",
    timeStyle: "short",
  });
};

function AdminDashboardPage() {
  ...
}

```

##### 数字格式

`formatNumber()` 用于车辆数量、用户数量和订单数量：

```
formatNumber(stats.totalCars);
formatNumber(stats.totalUsers);
formatNumber(stats.monthlyOrders);
```

例如：

```
1234567 → 1,234,567
```

##### 金额格式

`formatCurrency()` 用于月度成交额和每日成交额：

```
formatCurrency(stats.monthlyRevenue);
```

例如：

```
1234.5 → $1,234.50
```

指定：

```
currency: "NZD"
```

可以确保金额按照新西兰元显示。

##### 趋势图日期桶

后端趋势 DTO 使用 `DateOnly`：

```
public DateOnly Date { get; set; }
```

前端收到的日期是：

```
2026-08-28
```

这个值表示 UTC 统计中的某一天，不是具体时间点。因此不需要创建 JavaScript `Date`，只需要调整显示顺序：

```
<XAxis dataKey="date" tickFormatter={formatChartDate} />
```

显示结果：

```
2026-08-28 → 28/08
```

近 30 天范围和缺失日期补零已经由后端完成，前端只负责显示接口返回的日期桶。

##### 审计日志时间

审计日志的 `createdAt` 表示操作发生的具体时间，因此需要转换为日期时间：

```
<TableCell>{formatAuditDate(item.createdAt)}</TableCell>
```

如果后端返回的 UTC 时间没有 `Z`：

```
2026-08-28T08:30:00
```

代码会补充为：

```
2026-08-28T08:30:00Z
```

然后由浏览器转换为用户本地时间，并使用 `en-NZ` 格式显示。

#### 10.4 数据渲染

统计数据和审计日志已经分别完成请求状态处理。接下来按照页面组成逐步渲染：

```
统计卡片
→ 每日新增车辆折线图
→ 每日成交额折线图
→ 品牌分布饼图
→ 审计日志表格和分页
```

##### 渲染 6 张统计卡片

统计卡片都包含标题、数值和图标，结构相同。因此先把 6 张卡片的数据整理成数组，再通过 `map()` 渲染。

先引入统计卡片需要的组件

```
import { Card, CardContent } from "@/components/ui/card";
```

引入统计卡片图标：

```tsx
import {
  Car,
  CheckCircle,
  Clock,
  DollarSign,
  ShoppingCart,
  Users,
} from "lucide-react";
```

整理统计卡片数据数组：

在两个 `useQuery()` 后面加入：

```tsx
const statCards = stats
  ? [
      {
        title: "Total cars",
        value: formatNumber(stats.totalCars),
        icon: Car,
      },
      {
        title: "Pending cars",
        value: formatNumber(stats.pendingCars),
        icon: Clock,
      },
      {
        title: "Published cars",
        value: formatNumber(stats.publishedCars),
        icon: CheckCircle,
      },
      {
        title: "Total users",
        value: formatNumber(stats.totalUsers),
        icon: Users,
      },
      {
        title: "Orders this month",
        value: formatNumber(stats.monthlyOrders),
        icon: ShoppingCart,
      },
      {
        title: "Revenue this month",
        value: formatCurrency(stats.monthlyRevenue),
        icon: DollarSign,
      },
    ]
  : [];
```

只有成功取得 `stats` 后，数组才会包含卡片数据。

`icon` 保存的是 React 图标组件。渲染数组时，可以把它赋值给首字母大写的 `Icon`，再作为组件使用。

渲染卡片:

将 Stats Success 中临时的：

```
<p>stats</p>
{/* 6 张统计卡片 */}
```

替换为：

```tsx
...

function AdminDashboardPage() {
...
  // 统计卡片数据数组
  const statCards = stats
    ? [
        {
          title: "Total cars",
          value: formatNumber(stats.totalCars),
          icon: Car,
        },
        {
          title: "Pending cars",
          value: formatNumber(stats.pendingCars),
          icon: Clock,
        },
        {
          title: "Published cars",
          value: formatNumber(stats.publishedCars),
          icon: CheckCircle,
        },
        {
          title: "Total users",
          value: formatNumber(stats.totalUsers),
          icon: Users,
        },
        {
          title: "Orders this month",
          value: formatNumber(stats.monthlyOrders),
          icon: ShoppingCart,
        },
        {
          title: "Revenue this month",
          value: formatCurrency(stats.monthlyRevenue),
          icon: DollarSign,
        },
      ]
    : [];

  return (
    <div className="space-y-6">
      {/* Stats Loading */}
      ...

      {/* Stats Error */}
      ...

      {/* Stats Success */}
      {stats && (
        <>
          {/* 统计卡片 */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {statCards.map((item) => {
              const Icon = item.icon;

              return (
                <Card key={item.title}>
                  <CardContent className="flex items-center justify-between pt-5">
                    <div>
                      <p
                        className="text-sm"
                        style={{ color: "var(--color-text-secondary)" }}
                      >
                        {item.title}
                      </p>

                      <p
                        className="mt-2 text-2xl font-semibold"
                        style={{ color: "var(--color-text-primary)" }}
                      >
                        {item.value}
                      </p>
                    </div>

                    <div
                      className="flex h-11 w-11 items-center justify-center rounded-full"
                      style={{
                        color: "var(--color-accent)",
                        backgroundColor: "var(--color-accent-light)",
                      }}
                    >
                      <Icon className="h-5 w-5" aria-hidden="true" />
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
          {/* 趋势折线图：每日新增车辆 */}
          {/* 趋势折线图：每日成交额 */}
        </>
      )}

      {/* Audit Logs 独立区域 */}
      <Card>
        ...
      </Card>
    </div>
  );
}

```

现在 `stats` 成功返回时，页面会显示 6 张统计卡片。

##### 渲染每日新增车辆折线图

先完成第一张折线图，理解 Recharts 如何把数据字段映射到坐标轴和折线。

补充 Card 组件：

```
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
```

引入折线图需要的 Recharts 组件：

```
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
```

这些组件分别负责：

```
ResponsiveContainer → 图表跟随父容器宽度变化
LineChart           → 折线图容器
CartesianGrid       → 图表背景网格
XAxis               → 日期横轴
YAxis               → 数量纵轴
Tooltip             → 鼠标悬停提示
Line                → 实际折线
```

渲染趋势折线图：每日新增车辆

```tsx
<Card>
  <CardHeader>
    <CardTitle>Daily new cars</CardTitle>
    <CardDescription>
      New cars added during the last 30 days
    </CardDescription>
  </CardHeader>

  <CardContent>
    <div
      className="h-72 w-full"
      role="img"
      aria-label="Daily new cars during the last 30 days"
    >
      <ResponsiveContainer width="100%" height="100%">
        <LineChart
          data={stats.dailyNewCars}
          margin={{ top: 5, right: 10, left: 0, bottom: 0 }}
          accessibilityLayer
        >
          <CartesianGrid
            stroke="var(--color-border)"
            strokeDasharray="3 3"
          />

          <XAxis
            dataKey="date"
            tickFormatter={formatChartDate}
            tick={{
              fill: "var(--color-text-secondary)",
              fontSize: 12,
            }}
          />

          <YAxis
            allowDecimals={false}
            width={50}
            tick={{
              fill: "var(--color-text-secondary)",
              fontSize: 12,
            }}
          />

          <Tooltip
            labelFormatter={(label) => formatChartDate(String(label))}
            formatter={(value) => [
              formatNumber(Number(value)),
              "New cars",
            ]}
            contentStyle={{
              backgroundColor: "var(--color-surface)",
              borderColor: "var(--color-border)",
              borderRadius: "var(--radius-md)",
            }}
          />

          <Line
            type="linear"
            dataKey="count"
            stroke="var(--color-accent)"
            strokeWidth={2}
            dot={false}
            activeDot={{ r: 4 }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  </CardContent>
</Card>
```

数据来源是：

```
data={stats.dailyNewCars}
```

其中每个元素的结构为：

```
{
  date: string;
  count: number;
}
```

因此：

```
<XAxis dataKey="date" />
<Line dataKey="count" />
```

分别读取 `date` 和 `count`。

`ResponsiveContainer` 自身没有固定高度，所以外层必须提供：

```
className="h-72 w-full"
```

否则图表可能没有可用的绘制高度。

##### 渲染每日成交额折线图

第二张折线图的布局与第一张一致，但使用的数据和数值格式不同：

```
dailyNewCars → count → 普通数字
dailyRevenue → revenue → NZD 金额
```

渲染趋势折线图：每日成交额， 并将2个折线图合并成双列图表区域：

```tsx
<div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
  {/* 趋势折线图：每日新增车辆 */}
  <Card>
    <CardHeader>
      <CardTitle>Daily new cars</CardTitle>
      <CardDescription>
        New cars added during the last 30 days
      </CardDescription>
    </CardHeader>

    <CardContent>
      <div
        className="h-72 w-full"
        role="img"
        aria-label="Daily new cars during the last 30 days"
      >
        <ResponsiveContainer width="100%" height="100%">
          <LineChart
            data={stats.dailyNewCars}
            margin={{ top: 5, right: 10, left: 0, bottom: 0 }}
            accessibilityLayer
          >
            <CartesianGrid
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />

            <XAxis
              dataKey="date"
              tickFormatter={formatChartDate}
              tick={{
                fill: "var(--color-text-secondary)",
                fontSize: 12,
              }}
            />

            <YAxis
              allowDecimals={false}
              width={50}
              tick={{
                fill: "var(--color-text-secondary)",
                fontSize: 12,
              }}
            />

            <Tooltip
              labelFormatter={(label) => formatChartDate(String(label))}
              formatter={(value) => [
                formatNumber(Number(value)),
                "New cars",
              ]}
              contentStyle={{
                backgroundColor: "var(--color-surface)",
                borderColor: "var(--color-border)",
                borderRadius: "var(--radius-md)",
              }}
            />

            <Line
              type="linear"
              dataKey="count"
              stroke="var(--color-accent)"
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4 }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </CardContent>
  </Card>

  {/* 趋势折线图：每日成交额 */}
  <Card>
    <CardHeader>
      <CardTitle>Daily revenue</CardTitle>
      <CardDescription>
        Completed order revenue during the last 30 days
      </CardDescription>
    </CardHeader>

    <CardContent>
      <div
        className="h-72 w-full"
        role="img"
        aria-label="Daily revenue during the last 30 days"
      >
        <ResponsiveContainer width="100%" height="100%">
          <LineChart
            data={stats.dailyRevenue}
            margin={{ top: 5, right: 10, left: 0, bottom: 0 }}
            accessibilityLayer
          >
            <CartesianGrid
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />

            <XAxis
              dataKey="date"
              tickFormatter={formatChartDate}
              tick={{
                fill: "var(--color-text-secondary)",
                fontSize: 12,
              }}
            />

            <YAxis
              width={70}
              tickFormatter={(value) => formatNumber(Number(value))}
              tick={{
                fill: "var(--color-text-secondary)",
                fontSize: 12,
              }}
            />

            <Tooltip
              labelFormatter={(label) => formatChartDate(String(label))}
              formatter={(value) => [
                formatCurrency(Number(value)),
                "Revenue",
              ]}
              contentStyle={{
                backgroundColor: "var(--color-surface)",
                borderColor: "var(--color-border)",
                borderRadius: "var(--radius-md)",
              }}
            />

            <Line
              type="linear"
              dataKey="revenue"
              stroke="var(--color-primary)"
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4 }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </CardContent>
  </Card>
</div>
```

`xl:grid-cols-2` 表示：

- 小屏幕中上下排列；
- 大屏幕中左右排列。

##### 渲染品牌分布饼图

品牌分布接口已经按照车辆数量降序返回前 10 个品牌。

饼图需要让不同品牌使用不同颜色，因此在渲染之前，为每条数据补充 `fill` 属性。

先引入饼图组件，在现有 Recharts import 中增加：

```
Legend,
Pie,
PieChart,
```

完整的 Recharts import 变为：

```
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
```

定义饼图颜色，在组件内的 `brandChartData` 之前加入：

```tsx
const PIE_COLORS = [
  "#c0392b",
  "#1c1c1e",
  "#d97706",
  "#2563eb",
  "#16a34a",
  "#7c3aed",
  "#0891b2",
  "#db2777",
  "#65a30d",
  "#64748b",
];
```

接口最多返回 10 个品牌，因此准备 10 种颜色。

整理饼图数据, 在 `statCards` 后面加入：

```
const brandChartData =
  stats?.brandDistribution.map((item, index) => ({
    ...item,
    fill: PIE_COLORS[index % PIE_COLORS.length],
  })) ?? [];
```

原始数据：

```
{
  brand: string;
  count: number;
}
```

整理后增加了 `fill`：

```
{
  brand: string;
  count: number;
  fill: string;
}
```

渲染饼图，在两个折线图区域下面加入：

```tsx
<Card>
  <CardHeader>
    <CardTitle>Brand distribution</CardTitle>
    <CardDescription>
      Top 10 brands by number of active listings
    </CardDescription>
  </CardHeader>

  <CardContent>
    {brandChartData.length === 0 ? (
      <p
        className="py-16 text-center text-sm"
        style={{ color: "var(--color-text-secondary)" }}
      >
        No brand data available.
      </p>
    ) : (
      <div
        className="h-80 w-full"
        role="img"
        aria-label="Top 10 car brands by number of active listings"
      >
        <ResponsiveContainer width="100%" height="100%">
          <PieChart accessibilityLayer>
            <Pie
              data={brandChartData}
              dataKey="count"
              nameKey="brand"
              cx="50%"
              cy="50%"
              innerRadius={55}
              outerRadius={105}
              paddingAngle={2}
            />

            <Tooltip
              formatter={(value) => formatNumber(Number(value))}
              contentStyle={{
                backgroundColor: "var(--color-surface)",
                borderColor: "var(--color-border)",
                borderRadius: "var(--radius-md)",
              }}
            />

            <Legend />
          </PieChart>
        </ResponsiveContainer>
      </div>
    )}
  </CardContent>
</Card>
```

`Pie` 的字段映射为：

```
dataKey="count"
nameKey="brand"
```

因此：

- `count` 决定每个扇区的大小；
- `brand` 作为 Tooltip 和 Legend 中的品牌名称。

##### 渲染审计日志表格

统计区域和审计日志使用不同的查询，因此审计日志继续独立处理自己的 Loading、Error、Empty 和 Success 状态。

先引入需要的现有公共组件，增加：

```
import EmptyState from "@/components/EmptyState";
import Pagination from "@/components/Pagination";
```

增加表格组件：

```
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
```

在现有的 `lucide-react` import 中增加：

```
FileClock,
```

图标 import 变为：

```
import {
  Car,
  CheckCircle,
  Clock,
  DollarSign,
  FileClock,
  ShoppingCart,
  Users,
} from "lucide-react";
```

渲染审计日志占位区域， 将页面底部现有的 Audit Logs `<Card>` 完整替换为：

```tsx
<Card>
  <CardHeader>
    <CardTitle>Audit logs</CardTitle>
    <CardDescription>
      Recent administrative activity on the platform
    </CardDescription>
  </CardHeader>

  <CardContent>
    {/* Audit Loading */}
    {auditLogsIsLoading && (
      <div className="space-y-3">
        {Array.from({ length: 5 }).map((_, index) => (
          <Skeleton key={index} className="h-10" />
        ))}
      </div>
    )}

    {/* Audit Error */}
    {auditLogsError && (
      <div
        className="py-10 text-center text-sm"
        style={{ color: "var(--color-danger)" }}
      >
        Failed to load audit logs. Please try again.
      </div>
    )}

    {/* Audit Empty */}
    {!auditLogsIsLoading &&
      !auditLogsError &&
      auditLogs &&
      auditLogs.items.length === 0 && (
        <EmptyState
          icon={<FileClock className="h-8 w-8" />}
          title="No audit logs"
          description="Administrative activity will appear here."
          className="py-10"
        />
      )}

    {/* Audit Success */}
    {!auditLogsIsLoading &&
      !auditLogsError &&
      auditLogs &&
      auditLogs.items.length > 0 && (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Admin</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Entity</TableHead>
                <TableHead>Detail</TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {auditLogs.items.map((item) => (
                <TableRow key={item.id}>
                  <TableCell>{formatAuditDate(item.createdAt)}</TableCell>

                  <TableCell>{item.adminUsername}</TableCell>

                  <TableCell>{item.action}</TableCell>

                  <TableCell>
                    {item.entityType} #{item.entityId}
                  </TableCell>

                  <TableCell className="max-w-sm whitespace-normal">
                    {item.detail ?? "—"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="mt-6">
            <Pagination totalPages={auditLogs.totalPages} />
          </div>
        </>
      )}
  </CardContent>
</Card>
```

表格中的：

```
<TableRow key={item.id}>
```

使用审计日志自身的 `id` 作为 React 列表键。

分页继续使用项目已有的 `Pagination`。点击分页按钮后，它会更新 URL 中的：

```
?page=2
```

`page` 改变后，审计日志的 Query Key 也会改变：

```
["admin", "audit-logs", { page, pageSize: PAGE_SIZE }]
```

TanStack Query 随后请求对应页的数据。统计 Query Key 没有变化，因此统计接口不会因为审计日志翻页而重新请求。

##### 验证数据渲染

启动前端和后端后，依次检查：

1. 页面显示 6 张统计卡片。
2. 数量使用千分位格式。
3. 月度成交额显示为新西兰元。
4. 每日新增车辆折线图显示 30 个日期桶。
5. 每日成交额折线图的 Tooltip 显示 NZD 金额。
6. 饼图显示最多 10 个品牌和对应图例。
7. 审计日志正确显示时间、Admin、操作、实体和详情。
8. 审计日志没有数据时显示 Empty State。
9. 审计日志分页只更新日志，不影响统计区域。

最后运行：

```
cd uucars-web
npm run build
npm run lint
```

如果 build 和 lint 均通过，说明当前页面的 TypeScript 类型、Recharts 属性和组件引用正确，并且没有引入新的 lint 问题。



### 11. 完整验证

#### 后端

```
dotnet build
dotnet test --filter AdminStats
dotnet test
```

#### 前端

```
cd uucars-web
npm run build
npm run lint
```

#### 手动验收

```
□ Admin 登录后 /admin 跳到 /admin/dashboard
□ 普通用户不能访问 Admin Dashboard
□ 6 张卡片显示
□ totalCars 排除 Deleted
□ publishedCars 不包含 Sold
□ monthlyRevenue 只统计 Completed
□ 两个折线图各有 30 个日期
□ 零数据日期没有消失
□ 品牌只显示前 10
□ 品牌无数据时显示 Empty State
□ Audit Logs 正确分页
□ 日志翻页没有重新请求 Stats
□ 金额使用 NZD
□ 日期和数字使用 en-NZ
□ 手机宽度没有横向溢出
□ Redis 命中后不重复执行统计查询
```



### 12. Git 提交

```
git commit -m "feat: admin statistics dashboard with charts and audit logs"
git push origin feature/v3-admin-dashboard
```

验证完成后按标准流程合并：

```
git checkout develop
git pull --ff-only origin develop
git merge --no-ff feature/v3-admin-dashboard \
  -m "merge: feature/v3-admin-dashboard into develop"
git push origin develop

git branch -d feature/v3-admin-dashboard
git push origin --delete feature/v3-admin-dashboard
```



### Step 71 完成状态

```
概念理解：
□ 理解 SQL Aggregate 与普通列表查询的区别
□ 理解 Count/Sum 为什么应在数据库执行
□ 理解 GroupBy 如何生成日期和品牌聚合
□ 理解 UTC 半开区间避免时间精度边界问题
□ 理解 TimeProvider 如何让当前时间可测试
□ 理解为什么数据库 GroupBy 不会返回零数据日期
□ 理解为什么补零属于 Service 业务组合
□ 理解稳定排序对图表颜色和顺序的重要性
□ 理解 Dashboard DTO 与 Repository 查询结果的区别
□ 理解为什么缓存完整 DTO 而不是分别缓存每个字段
□ 理解 ResponsiveContainer 依赖父容器高度
□ 理解 Recharts dataKey 如何映射对象属性
□ 理解 Stats 与 Audit Logs 应使用独立 Query key

后端实现：
□ AdminStatsResponse
□ IAdminStatsRepository
□ EfAdminStatsRepository
□ AdminStatsService
□ TimeProvider
□ UTC 月度统计
□ 近 30 天每日统计
□ 日期补零
□ 品牌 Top 10
□ 5 分钟 Redis 缓存
□ GET /admin/stats
□ Admin 授权

前端实现：
□ Recharts
□ AdminStats TypeScript contract
□ adminApi.getStats
□ adminApi.getAuditLogs
□ Admin Dashboard 路由与 tab
□ 6 张统计卡片
□ 2 个 LineChart
□ 1 个 PieChart
□ Audit Logs 表格与分页
□ en-NZ / NZD
□ loading/error/empty 状态

测试：
□ Service 单元测试
□ API 集成测试
```



## Step 72 · Google OpenID Connect（OIDC）第三方登录

### 这一步做什么

目前 UUcars 已完成本地认证流程：

```
注册
→ 邮箱验证
→ Email + Password 登录
→ JWT Access Token
→ Refresh Token Cookie
```

但用户只能使用 UUcars 自己保存的密码登录。

本步骤增加 Google 登录。用户在 Login 或 Register 页面点击同一个 Google 按钮后，由 Google 确认身份；UUcars 后端验证 Google 返回的 ID Token，再建立 UUcars 自己的登录会话。

最终数据流：

```
Google Login Button
        ↓
Google 返回 ID Token
        ↓
POST /auth/google
        ↓
GoogleIdTokenService
        ↓
ExternalLoginService
        ↓
User + ExternalLogin
        ↓
现有 JWT + Refresh Token Cookie
        ↓
Zustand auth state
```

本步骤会学习：

- OpenID Connect 登录中的 ID Token；
- `sub`、Issuer、Audience 和 Email Verified；
- 第三方身份与本地 User 的关联；
- EF Core 一对多关系与唯一索引；
- 后端验证外部 Token；
- 复用现有 JWT 和 Refresh Token 登录流程；
- Mock 外部验证器进行单元测试和集成测试；
- React 中接入 Google 登录按钮。



### 1. 切出功能分支

先检查当前状态：

```
git status --short --branch
```

确认当前在干净的 `develop` 后：

```
git pull --ff-only origin develop
git checkout -b feature/v3-google-oidc-login
git push -u origin feature/v3-google-oidc-login
```



### 2. Google 登录流程

Google 登录不是把用户的 Google 密码交给 UUcars，而是让 Google 先确认用户身份，再把确认结果交给 UUcars。

整个过程中有三个参与者：

```
用户
Google
UUcars
```

它们各自负责的事情不同：

```
用户
→ 选择要使用的 Google 账号

Google
→ 完成账号验证
→ 向 UUcars 提供一份身份凭证

UUcars
→ 验证这份凭证是否可信
→ 根据 Google 身份找到对应的站内用户
→ 建立 UUcars 自己的登录状态
```

因此，Google 只负责证明“当前用户是谁”。用户进入 UUcars 后使用的登录状态，仍然由 UUcars 自己创建和管理。

#### 2.1 Google 登录失败

如果用户取消、关闭窗口或 Google 登录失败：

```
Google 不会返回有效身份凭证
→ UUcars 无法继续登录
→ 页面提示本次登录没有完成
```

#### 2.2 Google 返回 ID Token

如果 Google 成功确认用户，前端会收到：

```
ID Token
```

这个 ID Token 是 Google 签发的 JWT，里面包含类似：

```
{
  "iss": "https://accounts.google.com",
  "aud": "uucars-client-id.apps.googleusercontent.com",
  "sub": "10769150350006150715113082367",
  "email": "alice@example.com",
  "email_verified": true,
  "name": "Alice"
}
```

几个字段的含义：

```
iss：谁签发这个 Token
aud：这个 Token 是签发给哪个应用的
sub：Google Account 的稳定唯一标识
email：Google 当前返回的邮箱
email_verified：Google 是否已确认用户控制这个邮箱
```

**其中最重要的是：**

```
Google 用户身份 = sub
```

而不是：

```
Google 用户身份 = email
```

因为邮箱可能改变，而 `sub` 用来稳定标识同一个 Google Account。

前端不能只取出其中的邮箱或用户名交给 UUcars，因为浏览器传来的普通字段可以被修改。它需要把完整的 ID Token 发送给后端：

```
POST /auth/google
{
  "idToken": "..."
}
```

#### 2.3 UUcars 后端验证 Token

收到 ID Token 后，UUcars 后端首先验证这份凭证是否可信，主要确认：

```
它是否由 Google 签发
内容是否被修改过
是否签发给 UUcars 使用
是否仍在有效期内
```

失败时：

```
UUcars 不接受这份身份凭证
→ 本次登录失败
```

验证通过后，UUcars 才能信任 Token 中由 Google 提供的身份数据，例如：

```
sub = G123
email = alice@example.com
```

#### 2.4 后端找到对应 UUcars 用户

Google 身份和 UUcars 站内用户是两个不同概念：

```
Google 身份
→ 由 Google 的 sub 标识

UUcars 用户
→ 由 UUcars 自己的站内编号标识
```

因此，验证 Google 身份后，UUcars 还需要确定这个 Google 身份对应哪个站内用户。

如果这个 Google 身份以前使用过 UUcars：

```
找到原来对应的 UUcars 用户
→ 登录原账号
```

如果这是这个 Google 身份第一次使用 UUcars：

```
根据经过验证的身份信息判断应使用已有站内账号
或创建一个新的 UUcars 用户
```

无论最终对应已有用户还是新用户，UUcars 都需要记住这个对应关系。以后同一个 Google 身份再次登录时，就可以直接找到原来的站内账号。

#### 2.5 创建 UUcars 登录会话

找到对应的 UUcars 用户后，后端建立站内登录会话：

```
生成 UUcars JWT Access Token
→ 创建 Refresh Token
→ 写入 HttpOnly Cookie
→ 把登录结果返回前端
```

前端收到 UUcars 的登录结果后，再保存前端登录状态并进入相应页面。

所以完整原理是：

```
用户选择 Google 账号
→ Google 确认用户身份
→ Google 返回 ID Token
→ UUcars 后端验证 ID Token
→ 确定对应的 UUcars 用户
→ UUcars 建立自己的登录会话
```



### 3. 创建 Google OAuth Client 并准备配置

Google 登录按钮需要一个 Google OAuth Client ID。

这个 Client ID 用来标识：

```
“正在请求 Google 登录的是 UUcars 网站”
```

它不限制只能由创建项目的 Google 账号登录 UUcars。

#### 3.1 创建 Google Cloud Project

先登录 Google Cloud Console：

```
https://console.cloud.google.com/
```

创建独立项目：

```
Project name：UUcars
```

创建后确认顶部项目选择器显示：

```
UUcars
```

#### 3.2 配置 Google Auth Platform 品牌信息

进入：

```
Google Auth Platform
→ 品牌塑造
```

填写：

```
应用名称：UUcars
用户支持邮箱：自己的 Google 邮箱
开发者联系信息：自己的 Google 邮箱
```

`应用名称` 是用户在 Google 登录授权界面中看到的名称。

当前不需要上传 Logo，也不需要配置 Google API 权限。

#### 3.3 设置目标对象和测试用户

进入：

```
Google Auth Platform
→ 目标对象
```

选择：

```
外部（External）
```

含义是：

```
UUcars 未来可以允许任何 Google 账号登录。
```

新建项目通常处于：

```
Testing
```

在开发阶段，仍然先在：

```
测试用户
→ 添加用户
```

加入自己的测试 Google 邮箱。

开发期间可再加入其他测试账号。

Google Console 会在 Testing 页面显示 Test users 和 OAuth user cap，但是否需要发布或验证还取决于实际请求的 Scope。本项目只使用 Google Identity Services 的 `openid`、`email` 和 `profile` 身份信息，不请求 Google API 的敏感或受限访问权限。Step 73 的生产验证会再使用未加入 Test users 的新账号核对实际行为，不在本节根据界面状态推测结果。

参考：[Manage App Audience](https://support.google.com/cloud/answer/15549945) 与 [How user authorisation works](https://developers.google.com/identity/oauth2/web/guides/how-user-authz-works)。

#### 3.4 创建 Web OAuth Client

进入：

```
Google Auth Platform
→ 客户端
→ 创建客户端
```

填写：

```
应用类型：Web 应用
名称：UUcars Local Development
```

名称只用于 Google Cloud Console 内部识别，不会显示给最终用户。

#### 3.5 配置 Authorized JavaScript origins

在：

```
已获授权的 JavaScript 来源
```

点击：

```
添加 URI
```

加入：

```
http://localhost
http://localhost:5173
```

这里填写的是 React + Vite 前端页面地址，不是后端 API 地址。

```
正确：http://localhost:5173
错误：http://localhost:5065
```

Google 登录按钮在浏览器中的 React 页面运行，因此 Google 需要确认：

```
这个前端来源可以使用 UUcars 的 Client ID。
```

如果以后 Vite 实际启动在其他端口，例如：

```
http://localhost:5174
```

再将该地址加入 JavaScript origins。

#### 3.6 不配置 Redirect URI

在：

```
已获授权的重定向 URI
```

保持空白。

本项目使用流程是：

```
Google popup
→ React 收到 ID Token
→ React 调用 POST /auth/google
```

不是：

```
Google 重定向到后端 URL
```

因此当前不需要 Redirect URI。

#### 3.7 保存 Client ID

点击：

```
创建
```

创建后会显示：

```
客户端 ID
客户端密钥
```

只复制：

```
客户端 ID
```

不要使用、下载或保存：

```
客户端密钥
```

本步骤的 Google popup 登录不需要 Client Secret。

#### 3.8 配置本地前后端

在 `uucars-web/.env.local` 中加入：

```
VITE_GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
```

在后端 User Secrets 中加入相同值：

```
dotnet user-secrets set "GoogleAuth:ClientId" \
  "1017312818794-93b9fkeegcnfbohbc9j68s7b073ensja.apps.googleusercontent.com" \
  --project UUcars.API
```

前端使用 Client ID 初始化 Google 登录组件。

后端使用同一个 Client ID 验证 Google ID Token 的：

```
aud
```

确保该 Token 确实是签发给 UUcars 的。

#### 3.9 生产环境配置

本地配置成功不代表生产前后端自动获得 Client ID。部署到 Azure 后，同一个 Google OAuth Client ID 必须通过两条独立的配置路径提供：

| 使用位置 | 配置 Key | 提供位置 | 作用 |
| --- | --- | --- | --- |
| React 生产构建 | `VITE_GOOGLE_CLIENT_ID` | `uucars-web/.env.production` | 初始化 Google 登录按钮 |
| Azure Container Apps API | `GoogleAuth__ClientId` | Container App Environment Variable | 验证 ID Token 的 Audience |

`VITE_GOOGLE_CLIENT_ID` 在 Vite 构建期写入浏览器代码；`GoogleAuth__ClientId` 是 ASP.NET Core 将双下划线映射为 `GoogleAuth:ClientId` 的生产运行时配置。两者的值必须一致，但存放位置不同。

还需要在同一 Google OAuth Web Client 的 **Authorised JavaScript origins** 中添加 Azure Static Web Apps 的完整 Origin，例如：

```text
https://<static-web-app-host>.azurestaticapps.net
```

只填写 Scheme 和 Host，不添加 `/login` 路径。本项目继续使用 Popup ID Token 流程，因此不配置 Redirect URI，也不使用 Client Secret。



### 4. 前端接收 Google 返回的 Credential

上面通过设置我们已经获取了 Google OAuth Client ID，并把它保存到：

```
VITE_GOOGLE_CLIENT_ID
```

但环境变量本身不会让 React 自动拥有 Google 登录功能。前端还需要：

```
加载 Google Identity Services
→ 使用 Client ID 初始化 Google 登录
→ 显示 Google 登录按钮
→ 接收 Google 登录结果
```

#### 4.1 安装 React Google OAuth 包

安装：

```
cd uucars-web
npm install @react-oauth/google
```

这个包主要提供两个组件：

```
GoogleOAuthProvider
→ 初始化 Google 登录环境
→ 保存 Client ID
→ 加载 Google Identity Services
→ 把配置提供给内部组件

GoogleLogin
→ 显示 Google 官方登录按钮
→ 用户完成 Google 登录后触发回调
```

#### 4.2 使用 GoogleOAuthProvider 初始化登录环境

`GoogleLogin` 需要知道：

```
当前网站使用哪个 Google Client ID
Google Identity Services 是否已经加载完成
```

如果每个登录按钮都单独读取和初始化这些配置，会产生重复代码。

`GoogleOAuthProvider` 使用 React Context 把同一份 Google 配置提供给内部组件：

```
GoogleOAuthProvider
└── UUcars React 应用
    ├── LoginPage
    │   └── GoogleLogin
    └── RegisterPage
        └── GoogleLogin
```

因此在 `uucars-web/src/main.tsx` 中引入：

```tsx
import { GoogleOAuthProvider } from "@react-oauth/google";
```

读取 Client ID：

```tsx
const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;

if (!googleClientId) {
  throw new Error("VITE_GOOGLE_CLIENT_ID is not configured.");
}
```

然后包裹现有应用：

```tsx
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <GoogleOAuthProvider clientId={googleClientId}>
      <QueryClientProvider client={queryClient}>
        <AuthInitializer>
          <RouterProvider router={router} />
        </AuthInitializer>

        <Toaster position="bottom-right" />
      </QueryClientProvider>
    </GoogleOAuthProvider>
  </StrictMode>,
);
```

这里的 `clientId` 告诉 Google：

```
这个页面正在代表 UUcars 请求用户登录
```

被 Provider 包裹后，内部任何位置中的 `GoogleLogin` 才能读取这份配置。

#### 4.3 在 LoginPage 中暂时接收 Google 返回值

现在先在 `LoginPage` 中直接加入 `GoogleLogin`，确认前端实际收到的数据类型。

引入：

```
import {
  GoogleLogin,
  type CredentialResponse,
} from "@react-oauth/google";
import { toast } from "sonner";
```

定义成功回调：

```tsx
const handleGoogleSuccess = (response: CredentialResponse) => {
    if (!response.credential) {
      toast.error("Google did not return an ID token.");
      return;
    }
    console.log("Google response:", response);
  };
```

在本地登录表单下方暂时加入：

```tsx
<div className="my-6 flex items-center gap-3">
  <div className="h-px flex-1 bg-[var(--color-border-strong)]" />

  <span className="text-sm text-muted-foreground">
    Or continue with
  </span>

  <div className="h-px flex-1 bg-[var(--color-border-strong)]" />
</div>

<GoogleLogin
  onSuccess={handleGoogleSuccess}
  onError={() => {
    toast.error("Google sign-in was cancelled or failed.");
  }}
/>
```

启动前端：

```
npm run dev
```

访问：

```
http://localhost:5173/login
```

点击 Google 按钮并选择测试账号。

Google 成功确认用户后，收到 `CredentialResponse`对象：

```objc
{
    "credential": "eyJhbGciOiJSUzI...r3aA",
    "clientId": "1017312818794...nsja.apps.googleusercontent.com",
    "select_by": "btn"
}
```

这里没有直接得到：

```
sub
email
name
```

真正的用户身份数据被放在：

```
response.credential
```

这个就是 Google ID Token



### 5. 在后端验证 Google ID Token

前端得到的 `credential` 只是一个字符串。虽然它内部包含 Google 用户信息，但 UUcars 后端不能直接相信前端传来的内容。攻击者也可以自己构造请求，并提交伪造字符串。

因此后端需要对这个字符串进行解析并验证，比如需要确认：

```
Token 是否由 Google 签名
Token 是否签发给 UUcars
Token 是否已经过期
Token 中是否包含有效的用户身份
```

验证通过后，才能把 Google Token 转换为 UUcars 可以使用的身份数据。

#### 5.1 安装 Google 验证库

安装：

```
dotnet add UUcars.API package Google.Apis.Auth
```

这个包提供了验证方法：

```
GoogleJsonWebSignature.ValidateAsync(...)
```

它同时完成**解析和验证**：

1. 拆开 Token，解码其中的 JSON，并转换成 SDK 定义的 `Payload` 对象。
2. 使用 Google 公钥验证签名，确认内容没有被篡改。
3. 检查签发者和时间等条件。
4. 检查通过后，返回 `Payload`；失败则抛出异常。

因此，它不是只把字符串转换成对象。**能取得返回结果，说明 SDK 已执行的验证已经通过。**

Google 公钥的获取和缓存由 SDK 处理，不需要自己实现。

#### 5.2 解析ID Token

后端需要从请求体接收 Token，因此先定义请求 DTO。

创建 `UUcars.API/DTOs/Requests/GoogleLoginRequest.cs`

```c#
using System.ComponentModel.DataAnnotations;

namespace UUcars.API.DTOs.Requests;

public class GoogleLoginRequest
{
    [Required(ErrorMessage = "Google ID token is required.")]
    public string IdToken { get; set; } = string.Empty;
}
```

这样，前端发送的请求 Body 为：

```json
{
  "idToken": "response.credential"
}
```

这里的 `[Required]` 只检查请求是否提供了 Token，**不负责判断 Token 是否真实有效**。

如果收到的字符串不是合法 JWT，接口需要返回认证失败, 因此我们也定义 `InvalidGoogleIdTokenException`异常类。 新建 `UUcars.API/Exceptions/InvalidGoogleIdTokenException.cs`：

```c#
namespace UUcars.API.Exceptions;

public class InvalidGoogleIdTokenException : AppException
{
    public InvalidGoogleIdTokenException()
        : base(
            StatusCodes.Status401Unauthorized,
            "Google authentication failed.")
    {
    }
}
```

把解析逻辑放在 Service 中， 创建`UUcars.API/Services/ExternalLogin/GoogleIdTokenService.cs `，并临时编写解析逻辑。

可以使用`GoogleJsonWebSignature.ValidateAsync`这个方法， 调用后的返回结果:

```c#
<GoogleJsonWebSignature.Payload> payload
```

这个 `payload` 就是对 ID Token 解析后的数据。

先创建接口方法， 方便测试时使用这个解析认证的能力。

新建 ``UUcars.API/Services/ExternalLogin/IGoogleIdTokenService.cs ``

```c#
using Google.Apis.Auth;

namespace UUcars.API.Services.ExternalLogin;

public interface IGoogleIdTokenService
{
    public Task<GoogleJsonWebSignature.Payload> ValidateAsync(string idToken,
        CancellationToken cancellationToken = default);
}
```

实现接口

```c#
using Google.Apis.Auth;

namespace UUcars.API.Services.ExternalLogin;

public class GoogleIdTokenService:IGoogleIdTokenService
{
    public async Task<GoogleJsonWebSignature.Payload> ValidateAsync(string idToken,
        CancellationToken cancellationToken = default)
    {
        try
        {
            return await GoogleJsonWebSignature.ValidateAsync(idToken);
        }
       catch (InvalidJwtException)
        {
            throw new InvalidGoogleIdTokenException();
        }
    }
}
```

这里返回的 `GoogleJsonWebSignature.Payload` 是 **SDK 已经定义好的类型**

`Program.cs`中注册 `GoogleIdTokenService`：

```c#
builder.Services.AddScoped<IGoogleIdTokenService, GoogleIdTokenService>();
```

`AuthController`中添加 `post /auth/google  `接口， 注入上面的GoogleIdTokenService方法，实现临时解析

```c#
[ApiController]
[Route("auth")]
public class AuthController : ControllerBase
{
    ...

    private readonly IGoogleIdTokenService _googleIdTokenService;

    public AuthController(UserService userService, RefreshTokenService refreshTokenService,
        IWebHostEnvironment environment, IGoogleIdTokenService googleIdTokenService)
    {
       ...
        _googleIdTokenService = googleIdTokenService;
    }

...

    [HttpPost("google")]
    public async Task<IActionResult> GoogleLogin(
        [FromBody] GoogleLoginRequest request)
    {
        var payload =
            await _googleIdTokenService.ValidateAsync(request.IdToken);
        return Ok(ApiResponse<GoogleJsonWebSignature.Payload>.Ok(payload, "Parse successful."));
    }

...

}
```

Scalar或者Postman中发送 Http请求，传入前端获取的idToken字符串，解析结果为：

```json
{
  "success": true,
  "data": {
    "scope": null,
    "prn": null,
    "hostedDomain": null,
    "email": "rwial666@gmail.com",
    "emailVerified": true,
    "name": "rwial1",
    "givenName": "rwial1",
    "familyName": null,
    "picture": "https://lh3.googleusercontent.com/a/ACg8ocIQMxcLKdoGGF05NhXT5KPP875_0GdZus4tsESrdZ2Bex4ihg=s96-c",
    "locale": null,
    "issuer": "https://accounts.google.com",
    "subject": "101832463461530622420",
    "audience": "1017312818794-93b9fkeegcnfbohbc9j68s7b073ensja.apps.googleusercontent.com",
    "targetAudience": null,
    "expirationTimeSeconds": 1788482294,
    "notBeforeTimeSeconds": 1788478394,
    "issuedAtTimeSeconds": 1788478694,
    "jwtId": "36e3d8ec5017dd5571acaffab9a351974863a5bd",
    "nonce": null,
    "type": null,
    "audienceAsList": [
      "1017312818794-93b9fkeegcnfbohbc9j68s7b073ensja.apps.googleusercontent.com"
    ]
  },
  "message": "Parse successful.",
  "errors": null
}
```

主要字段对应关系为：

| 返回属性                | Token 中的字段   | 含义                      |
| ----- | ---- | - |
| `issuer`                | `iss`            | 签发者                    |
| `audience`              | `aud`            | Token 的接收应用          |
| `subject`               | `sub`            | Google 用户编号           |
| `email`                 | `email`          | 邮箱                      |
| `emailVerified`         | `email_verified` | Google 提供的邮箱验证状态 |
| `name`                  | `name`           | 显示名称                  |
| `expirationTimeSeconds` | `exp`            | 到期时间                  |
| `issuedAtTimeSeconds`   | `iat`            | 签发时间                  |

返回对象中有些属性可能为 `null`，因为 SDK 的模型包含多种字段，而当前 Token 不一定提供所有字段。

**签名验证保护的是 Token 携带的数据，不是要求每个属性都非空，也不是要求 `EmailVerified` 必须为 `true`。**

#### 5.3 配置 Audience，确认 Token 签发给 UUcars

上面返回的数据中的 `audience`， 它对应的是前端发送google登录时，传入进组件中的

```tsx
const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;

 <GoogleOAuthProvider clientId={googleClientId}>
    ...
 </GoogleOAuthProvider>
```

它表示Google 将这个 Token 签发给哪个应用。

但上面的验证还没有确认这个 Token 是否确实签发给 UUcars 使用。

因此还需要指定 UUcars 的 Client ID，验证 Token 中的 Audience。

`GoogleJsonWebSignature.ValidateAsync()` 还有另一个重载

```c#
public static Task<Payload> ValidateAsync(
    string jwt,
    GoogleJsonWebSignature.ValidationSettings validationSettings)
```

可以传入配置对象 `GoogleJsonWebSignature.ValidationSettings validationSettings` 指定额外的验证条件，其中 `Audience` 用来配置允许接收这个 Token 的 Client ID：

```c#
Audience = UUcars 的 Google Client ID
```

UUcars 使用的 Google Client ID 已经保存进 `user-secrets` 中：

```c#
GoogleAuth:ClientId = 1017312818794-93b9fkeegcnfbohbc9j68s7b073ensja.apps.googleusercontent.com
```

编写配置类 `GoogleAuthSettings`， 用于获取 `GoogleAuth:ClientId`:

```c#
namespace UUcars.API.Configurations;

public class GoogleAuthSettings
{
    public string ClientId { get; set; } = string.Empty;
}
```

在 [Program.cs](/Users/aqiang/Desktop/myGitHub/upload/dotNet Projects/UUcars/UUcars.API/Program.cs) 中绑定：

```c#
builder.Services.Configure<GoogleAuthSettings>(
    builder.Configuration.GetSection("GoogleAuth"));
```

把配置中的 `GoogleAuth` 部分绑定到 `GoogleAuthSettings`，

使 Service 可以通过 `IOptions<GoogleAuthSettings>` 取得 Client ID。

完成验证配置对象的条件设置：

```c#
public class GoogleIdTokenService
{
    private readonly GoogleAuthSettings _settings;

    public GoogleIdTokenService(IOptions<GoogleAuthSettings> options)
    {
        _settings = options.Value;
    }

    public async Task<GoogleJsonWebSignature.Payload> ValidateAsync(string idToken,
        CancellationToken cancellationToken = default)
    {
        try
        {
            var validationSettings = new GoogleJsonWebSignature.ValidationSettings()
            {
                Audience = [ _settings.ClientId]
            };
            return await GoogleJsonWebSignature.ValidateAsync(idToken, validationSettings);
        }
        catch(InvalidJwtException)
        {
            throw new InvalidGoogleIdTokenException();
        }
    }
}
```

一旦设置了配置对象，当后端的ClientId与 id token里的 Audience不一致时， 验证就不能通过。

对于当前单个 Audience 的情况：

```
Token 的 aud 与后端配置的 Client ID 相同
→ Audience 检查通过

Token 的 aud 属于其他应用
→ 验证失败，抛出 InvalidJwtException
```

前端使用 Client ID，是向 Google **申请发给 UUcars 的 Token**；后端使用同一个值，是**检查收到的 Token 是否确实发给 UUcars**。



### 6. 设计 ExternalLogin 数据模型

上面取得的 `payload.Subject` 是 Google 用户编号，但 UUcars 的车辆、收藏等数据关联的是站内 `User.Id`。这两个编号不是同一个东西。

因此，需要保存一条对应关系：这个 Google 账号对应哪个 UUcars 用户。以后再次取得同一个 Google 用户编号，就可以通过这条记录找到站内账号。

我们把这条关联记录定义为 `ExternalLogin`。

经过后端验证后，现在已经确定真正需要长期保存的第三方身份是：

| 字段              | 来源和作用                               |
| ----- | ---- |
| `Provider`        | UUcars 设置为 `"Google"`，表示认证提供方 |
| `ProviderSubject` | 来自 SDK 返回的 `payload.Subject`        |
| `UserId`          | 对应的 UUcars 用户编号                   |

例如：

```
Provider = Google
Subject = 10769150350006150715113082367
UserId = 123
```

`Provider` 不是 Google Payload 返回的属性，而是我们为了记录认证来源定义的字段。

数据库需要表达：

```
Google 的这个 Subject
属于哪个 UUcars User
```

#### 6.1 User 与 ExternalLogin 的关系

关系为：

```
User 1 ──── * ExternalLogin
```

含义是：

```
一个 UUcars User
可以没有 ExternalLogin
也可以拥有一条或多条 ExternalLogin
```

本地密码用户：

```
User
└── ExternalLogins = []
```

本地密码用户可以没有关联记录，因此 `ExternalLogins` 是空集合；数据库中没有该用户对应的 `ExternalLogins` 行。

Google 用户：

```
User
└── ExternalLogins
    └── Google + Subject
```

#### 6.2 新建 ExternalLogin 实体

新建 `UUcars.API/Entities/ExternalLogin.cs`：

```c#

namespace UUcars.API.Entities;

public class ExternalLogin
{
    public int Id { get; set; }

    // 第三方身份提供方，例如 Google
    public string Provider { get; set; } = string.Empty;

    // 第三方平台返回的稳定用户编号，例如 Google sub
    public string ProviderSubject { get; set; } = string.Empty;

    public int UserId { get; set; }

    public User User { get; set; } = null!;

    public DateTime CreatedAt { get; set; }
}
```

这里保存的是：

```
Provider + ProviderSubject → UserId
```

不把 Google Email 当成关联主键。

`ExternalLogin` 不继承 `BaseEntity`，因为这条关联创建后不会频繁修改，不需要单独保存 `UpdatedAt`。

#### 6.3 更新 User 实体

Google 首次登录创建的 User 没有 UUcars 密码，因此修改：

```
UUcars.API/Entities/User.cs
```

将：

```
public string PasswordHash { get; set; } = string.Empty;
```

改为：

```
// Google 首次登录创建的用户没有 UUcars 本地密码
public string? PasswordHash { get; set; }
```

然后加入导航属性：

```
// 本地用户可以没有关联记录；第三方登录用户保存对应的关联记录
public ICollection<ExternalLogin> ExternalLogins { get; set; } = [];
```

这里的可空关系分别是：

```
本地用户
PasswordHash = 有值
ExternalLogins = 空集合

Google-only 用户
PasswordHash = null
ExternalLogins = 包含 Google 记录

本地账号后来使用 Google 登录
PasswordHash = 有值
ExternalLogins = 包含 Google 记录
```

#### 6.4 配置 ExternalLogin

新建 `UUcars.API/Configurations/ExternalLoginConfiguration.cs`：

```c#

using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using UUcars.API.Entities;

namespace UUcars.API.Configurations;

public class ExternalLoginConfiguration
    : IEntityTypeConfiguration<ExternalLogin>
{
    public void Configure(
        EntityTypeBuilder<ExternalLogin> builder)
    {
        builder.HasKey(login => login.Id);

        builder.Property(login => login.Provider)
            .IsRequired()
            .HasMaxLength(30);

        builder.Property(login => login.ProviderSubject)
            .IsRequired()
            .HasMaxLength(255);

        builder.Property(login => login.CreatedAt)
            .IsRequired();

        builder.HasIndex(login => new
            {
                login.Provider,
                login.ProviderSubject
            })
            .IsUnique()
            .HasDatabaseName(
                "IX_ExternalLogins_Provider_ProviderSubject");

        builder.HasIndex(login => login.UserId)
            .HasDatabaseName("IX_ExternalLogins_UserId");

        builder.HasOne(login => login.User)
            .WithMany(user => user.ExternalLogins)
            .HasForeignKey(login => login.UserId)
            .OnDelete(DeleteBehavior.Cascade);
    }
}
```

联合唯一索引保证：

```
Google + 同一个 Subject
```

最多只能关联到一个 UUcars User。

删除 User 时使用 `Cascade`，因为失去所属 User 后，这条外部登录记录也没有独立保留价值。

#### 6.5 允许 PasswordHash 为 NULL

在 `UserConfiguration` 中将：

```c#
builder.Property(user => user.PasswordHash)
    .IsRequired()
    .HasMaxLength(256);
```

改为：

```c#
builder.Property(user => user.PasswordHash)
    .HasMaxLength(256);
```

属性声明为 `string?`后，移除 EF 配置中的 `.IsRequired()`，使 `PasswordHash` 成为可空字段。

#### 6.6 注册 DbSet

在 `AppDbContext` 中加入：

```c#
public DbSet<ExternalLogin> ExternalLogins
    => Set<ExternalLogin>();
```

#### 6.7 生成 Migration

执行：

```
dotnet ef migrations add AddExternalLoginsForGoogleOidc \
  --project UUcars.API \
  --startup-project UUcars.API
```

更新本地数据库：

```
dotnet ef database update \
  --project UUcars.API \
  --startup-project UUcars.API
```



### 7. 实现 ExternalLogin Repository

数据库已经能够保存第三方身份关联，但业务代码还缺少两个操作：

```
根据 Provider + Subject 查找关联
保存新的 ExternalLogin
```

这些是数据库访问操作，因此放进 Repository。

#### 7.1 定义 IExternalLoginRepository

新建 `UUcars.API/Repositories/IExternalLoginRepository.cs`：

```c#

using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public interface IExternalLoginRepository
{
    // 查找第三方账号的关联记录，同时加载对应的 UUcars 用户
    Task<ExternalLogin?> GetByProviderAndSubjectAsync(
        string provider,
        string providerSubject,
        CancellationToken cancellationToken = default);

    // 保存新的第三方账号关联
    Task<ExternalLogin> AddAsync(
        ExternalLogin externalLogin,
        CancellationToken cancellationToken = default);
}
```

#### 7.2 实现 EfExternalLoginRepository

新建 `UUcars.API/Repositories/EfExternalLoginRepository.cs`：

```c#
using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public class EfExternalLoginRepository
    : IExternalLoginRepository
{
    private readonly AppDbContext _context;

    public EfExternalLoginRepository(AppDbContext context)
    {
        _context = context;
    }

    public async Task<ExternalLogin?>
        GetByProviderAndSubjectAsync(
            string provider,
            string providerSubject,
            CancellationToken cancellationToken = default)
    {
        return await _context.ExternalLogins
            .Include(login => login.User)
            .FirstOrDefaultAsync(
                login =>
                    login.Provider == provider &&
                    login.ProviderSubject == providerSubject,
                cancellationToken);
    }

    public async Task<ExternalLogin> AddAsync(
        ExternalLogin externalLogin,
        CancellationToken cancellationToken = default)
    {
        _context.ExternalLogins.Add(externalLogin);
        await _context.SaveChangesAsync(cancellationToken);

        return externalLogin;
    }
}
```

查询中使用：

```
.Include(login => login.User)
```

因为查到 ExternalLogin 后，真正需要登录的是它关联的：

```
User
```

`ExternalLogin` 中保存了 `UserId` 外键，但外键有值不代表 `User` 对象已经加载。这里使用 `Include`，让查询结果同时包含关联的用户。

#### 7.3 同时保存新 User 和 ExternalLogin

全新的 Google 用户需要在同一次数据库保存中创建：

```
User
ExternalLogin
```

如果先保存 User，再单独保存 ExternalLogin，中间失败时可能只留下一个没有登录方式的 Google User。

为了明确表达“同时保存新用户和第三方关联”这个操作，在 `IUserRepository` 中增加一个专用方法:

```c#
Task<User> AddWithExternalLoginAsync(
    User user,
    ExternalLogin externalLogin,
    CancellationToken cancellationToken = default);
```

这个方法只用于：

```
首次使用第三方登录创建的新 User
```

本地注册仍然使用原来的：

```
AddAsync(User user)
```

在 `EfUserRepository` 中实现：

```c#
public async Task<User> AddWithExternalLoginAsync(
    User user,
    ExternalLogin externalLogin,
    CancellationToken cancellationToken = default)
{
    // 在内存中建立关系
    user.ExternalLogins.Add(externalLogin);
	// 让 EF Core 跟踪整个新增对象关系
    _context.Users.Add(user);
    //在同一次事务中保存
    await _context.SaveChangesAsync(cancellationToken);

    return user;
}
```

`user.ExternalLogins.Add(...)` 建立了实体关系。

EF Core 会在一次 `SaveChangesAsync()` 中执行：

```
INSERT Users
→ 取得新 UserId
→ INSERT ExternalLogins
```

#### 7.4 注册 Repository

在 `Program.cs` 中加入：

```c#
builder.Services.AddScoped<
    IExternalLoginRepository,
    EfExternalLoginRepository>();
```



### 8. 实现 ExternalLoginService

本节在 `ExternalLoginService` 中组织登录业务：先调用 `GoogleIdTokenService` 验证 Token，再根据返回的 Google 身份查找或创建对应的 UUcars 账号，最后生成站内 Access Token 并返回登录结果。

账号匹配规则放在业务 Service 中，数据库查询和保存仍由 Repository 完成。

新建 `UUcars.API/Services/ExternalLogin/ExternalLoginService.cs`：

```c#
namespace UUcars.API.Services.ExternalLogin;

public class ExternalLoginService
{
}
```

新建2个方法：

- `FindOrCreateUserAsync()` - 根据验证后的 Google 身份，查找或创建对应的 UUcars 用户
- `LoginAsync()` - 调用 Token 验证和账户处理方法，生成站内 Token 并返回登录结果

```c#
public class ExternalLoginService
{
    public async Task<LoginResponse> LoginAsync(string idToken, CancellationToken cancellationToken)
    {
        // 处理登录逻辑
    }

    private async Task<User?> FindOrCreateUserAsync(GoogleJsonWebSignature.Payload payload,
        CancellationToken cancellationToken = default)
    {
        // 查找或创建对应的 UUcars 用户
    }
}
```

#### 8.1 获取验证后的 Payload 数据

处理站内账号之前，需要取得验证后的 Google 身份数据，因此先在业务入口中调用 `GoogleIdTokenService`。

```c#
public class ExternalLoginService
{
    private readonly IGoogleIdTokenService _googleIdTokenService;

    public ExternalLoginService(IGoogleIdTokenService googleIdTokenService)
    {
        _googleIdTokenService = googleIdTokenService;
    }

    public async Task<LoginResponse> LoginAsync(string idToken,
        CancellationToken cancellationToken = default)
    {
        // 获取认证后的payload
        var payload = await _googleIdTokenService.ValidateAsync(idToken, cancellationToken);

        // 查询关联用户的逻辑
    }


}
```

取得 Payload 后，首先要回答：

> 这个 Google 账号是否已经关联了一个 UUcars 账号？

把账户查询和创建逻辑封装进 `FindOrCreateUserAsync()`，将验证后取得的 `payload` 传给它：

```c#
public class ExternalLoginService
{
    private readonly IGoogleIdTokenService _googleIdTokenService;

    public ExternalLoginService(IGoogleIdTokenService googleIdTokenService)
    {
        _googleIdTokenService = googleIdTokenService;
    }

    public async Task<LoginResponse> LoginAsync(string idToken, CancellationToken cancellationToken)
    {
        // 获取认证后的payload
        var payload = await _googleIdTokenService.ValidateAsync(idToken, cancellationToken);

        // 查询关联用户
        var user=await FindOrCreateUserAsync(payload, cancellationToken);
    }


    private async Task<User?> FindOrCreateUserAsync(GoogleJsonWebSignature.Payload payload,
        CancellationToken cancellationToken = default)
    {
        // ...
    }

}
```



#### 8.2 查找或创建站内用户

先查询 Google 账号的关联记录；找到时返回关联的站内用户，未找到时再根据邮箱处理账号。

##### 1. 已经存在第三方关联记录

使用：

```
Provider = Google
ProviderSubject = payload.Subject
```

进行查询 `ExternalLogin`。

Repository 已经通过 `Include` 加载关联的 `User`，因此找到关联后，可以直接取得对应用户。

```c#
public class ExternalLoginService
{
    private readonly IGoogleIdTokenService _googleIdTokenService;
    private readonly IExternalLoginRepository _externalLoginRepository;

    public ExternalLoginService(IGoogleIdTokenService googleIdTokenService,
        IExternalLoginRepository externalLoginRepository)
    {
        _googleIdTokenService = googleIdTokenService;
        _externalLoginRepository = externalLoginRepository;
    }

    public async Task<LoginResponse> LoginAsync(string idToken, CancellationToken cancellationToken)
    {
       ...
    }

    private async Task<User?> FindOrCreateUserAsync(GoogleJsonWebSignature.Payload payload,
        CancellationToken cancellationToken = default)
    {
        // 查询关联用户的逻辑
        // 1. 已经存在第三方关联——————————————————————————————

        var existingLogin = await _externalLoginRepository.GetByProviderAndSubjectAsync(GoogleProvider,
            payload.Subject,
            cancellationToken);

        if (existingLogin != null) return existingLogin.User;
    }
}
```

##### 2. 没有第三方关联记录时，根据邮箱处理账号

没有关联记录，说明 UUcars 尚未记录这个 Google 账号对应哪个站内用户。

这时需要根据邮箱判断：

```
站内已有同邮箱账号 → 判断是否允许关联

站内没有同邮箱账号 → 创建账号和关联
```

**先明确邮箱要求**

当前用户模型要求邮箱，因此在使用邮箱之前，需要检查：

- 邮箱有值；
- Google 返回的 `EmailVerified` 为 `true`；
- 邮箱长度不超过数据库规定的 100 个字符。

邮箱统一转换为小写，与现有本地注册保持一致。

此外，不能仅凭任意 Google 账号的邮箱字段自动关联站内账号。Google 对 Gmail，以及已验证且带有 `HostedDomain` 的 Workspace 邮箱，能够提供当前邮箱归属依据；其他邮箱即使返回 `EmailVerified = true`，也可能只是过去验证过。

这里采用以下业务规则：

- 首次接入只在上述邮箱归属条件满足时继续。
- 同邮箱站内账号已经验证，才允许自动关联。
- 同邮箱站内账号尚未验证，返回冲突，不自动激活。

未验证的本地账号可能由其他人填写该邮箱并设置密码。直接激活并保留原密码，会让那份密码也获得登录能力。

**定义邮箱业务异常**：

1. 邮箱条件不满足时，返回 `403`。

    ```c#
    namespace UUcars.API.Exceptions;

    public class ExternalLoginNotAllowedException : AppException
    {
        public ExternalLoginNotAllowedException(string message)
            : base(StatusCodes.Status403Forbidden, message)
        {
        }
    }
    ```

2. 同邮箱账号存在，但不能自动关联时，返回 `409`。

    ```c#
    namespace UUcars.API.Exceptions;
    
    public class ExternalLoginConflictException : AppException
    {
        public ExternalLoginConflictException()
            : base(
                StatusCodes.Status409Conflict,
                "This email is already registered and cannot be linked automatically.")
        {
        }
    }
    ```

这两个异常表示业务条件不满足，与第 5 节的 Token 验证失败分开。

**补全邮箱的业务逻辑**：

```c#
public class ExternalLoginService
{
    private readonly IGoogleIdTokenService _googleIdTokenService;
    private readonly IExternalLoginRepository _externalLoginRepository;

    public ExternalLoginService(IGoogleIdTokenService googleIdTokenService,
        IExternalLoginRepository externalLoginRepository)
    {
        _googleIdTokenService = googleIdTokenService;
        _externalLoginRepository = externalLoginRepository;
    }

    public async Task<LoginResponse> LoginAsync(string idToken, CancellationToken cancellationToken)
    {
        ...
    }

    private async Task<User?> FindOrCreateUserAsync(GoogleJsonWebSignature.Payload payload,
        CancellationToken cancellationToken = default)
    {
        // 查询关联用户的逻辑
        // 1. 已经存在第三方关联——————————————————————————————

        var existingLogin = await _externalLoginRepository.GetByProviderAndSubjectAsync(GoogleProvider,
            payload.Subject,
            cancellationToken);

        if (existingLogin != null) return existingLogin.User;

        // 2. 没有关联用户——————————————————————————————

        // 处理邮件的逻辑
        if (string.IsNullOrWhiteSpace(payload.Email) ||
            !payload.EmailVerified)
            throw new ExternalLoginNotAllowedException(
                "A verified email address is required.");

        var email = payload.Email.Trim().ToLowerInvariant();
        if (email.Length > 100)
            throw new ExternalLoginNotAllowedException(
                "The email address exceeds the supported length.");
        var googleConfirmsEmailOwnership =
            email.EndsWith("@gmail.com", StringComparison.Ordinal) ||
            !string.IsNullOrWhiteSpace(payload.HostedDomain);

        if (!googleConfirmsEmailOwnership)
            throw new ExternalLoginNotAllowedException(
                "Please use email registration or your existing sign-in method.");
    }
}
```

**根据站内是否存在同邮箱账号进行判断**

情况1：找到同邮箱的站内账号。这里只判断账号是否存在，不判断它最初通过哪种方式注册。

```c#
public class ExternalLoginService
{
    private const string GoogleProvider = "Google";
    private readonly IGoogleIdTokenService _googleIdTokenService;
    private readonly IExternalLoginRepository _externalLoginRepository;
    private readonly IUserRepository _userRepository;


    public ExternalLoginService(IGoogleIdTokenService googleIdTokenService,
        IExternalLoginRepository externalLoginRepository, IUserRepository userRepository)
    {
        _googleIdTokenService = googleIdTokenService;
        _externalLoginRepository = externalLoginRepository;
        _userRepository = userRepository;
    }

    public async Task<LoginResponse> LoginAsync(string idToken, CancellationToken cancellationToken)
    {
        ...
    }

    private async Task<User?> FindOrCreateUserAsync(GoogleJsonWebSignature.Payload payload,
        CancellationToken cancellationToken = default)
    {
        // 查询关联用户的逻辑
        // 1. 已经存在第三方关联——————————————————————————————

        var existingLogin = await _externalLoginRepository.GetByProviderAndSubjectAsync(GoogleProvider,
            payload.Subject,
            cancellationToken);

        if (existingLogin != null) return existingLogin.User;

        // 2. 没有关联用户——————————————————————————————
        // 处理邮件的逻辑
        if (string.IsNullOrWhiteSpace(payload.Email) ||
            !payload.EmailVerified)
            throw new ExternalLoginNotAllowedException(
                "A verified email address is required.");

        var email = payload.Email.Trim().ToLowerInvariant();
        if (email.Length > 100)
            throw new ExternalLoginNotAllowedException(
                "The email address exceeds the supported length.");
        var googleConfirmsEmailOwnership =
            email.EndsWith("@gmail.com", StringComparison.Ordinal) ||
            !string.IsNullOrWhiteSpace(payload.HostedDomain);

        if (!googleConfirmsEmailOwnership)
            throw new ExternalLoginNotAllowedException(
                "Please use email registration or your existing sign-in method.");

        // 查询是否存在同邮箱的站内账号
        var existingUser = await _userRepository.GetByEmailAsync(
            email,
            cancellationToken);
        // 找到同邮箱的站内账号
        if (existingUser != null)
        {
            // 站内账号的邮箱未验证，抛出冲突异常
            if (!existingUser.EmailConfirmed) throw new ExternalLoginConflictException();
            // 站内账号的邮箱已验证，保存第三方关联记录
            var externalLogin = new ExternalLogin
            {
                Provider = GoogleProvider,
                ProviderSubject = payload.Subject,
                UserId = existingUser.Id,
                CreatedAt = DateTime.UtcNow
            };
            await _externalLoginRepository.AddAsync(externalLogin, cancellationToken);

            return existingUser;
        }
    }
}
```

情况2：未找到同邮箱的站内账号，创建 `User` 和 `ExternalLogin`。新用户的字段赋值如下：

| 用户字段         | 赋值依据                                 |
| ---- | ---- |
| `Username`       | 优先使用 Google 名称，没有则使用邮箱前缀 |
| `Email`          | 规范化后的邮箱                           |
| `PasswordHash`   | 没有设置站内密码，因此为 `null`          |
| `Role`           | 新用户为普通用户                         |
| `EmailConfirmed` | 已通过本分支的邮箱状态及归属检查         |
| 时间字段         | 当前 UTC 时间                            |

用户名最多保留 50 个字符，与现有模型一致；邮箱不能截断，否则会变成另一个地址。

```c#
public class ExternalLoginService
{
    private const string GoogleProvider = "Google";
    private readonly IGoogleIdTokenService _googleIdTokenService;
    private readonly IExternalLoginRepository _externalLoginRepository;
    private readonly IUserRepository _userRepository;


    public ExternalLoginService(IGoogleIdTokenService googleIdTokenService,
        IExternalLoginRepository externalLoginRepository, IUserRepository userRepository)
    {
        _googleIdTokenService = googleIdTokenService;
        _externalLoginRepository = externalLoginRepository;
        _userRepository = userRepository;
    }

    public async Task<LoginResponse> LoginAsync(string idToken, CancellationToken cancellationToken)
    {
       ...
    }

    private async Task<User?> FindOrCreateUserAsync(GoogleJsonWebSignature.Payload payload,
        CancellationToken cancellationToken = default)
    {
        // 查询关联用户的逻辑
        // 1. 已经存在第三方关联——————————————————————————————

        var existingLogin = await _externalLoginRepository.GetByProviderAndSubjectAsync(GoogleProvider,
            payload.Subject,
            cancellationToken);

        if (existingLogin != null) return existingLogin.User;

        // 2. 没有关联用户——————————————————————————————
        // 处理邮件的逻辑
        if (string.IsNullOrWhiteSpace(payload.Email) ||
            !payload.EmailVerified)
            throw new ExternalLoginNotAllowedException(
                "A verified email address is required.");

        var email = payload.Email.Trim().ToLowerInvariant();
        if (email.Length > 100)
            throw new ExternalLoginNotAllowedException(
                "The email address exceeds the supported length.");
        var googleConfirmsEmailOwnership =
            email.EndsWith("@gmail.com", StringComparison.Ordinal) ||
            !string.IsNullOrWhiteSpace(payload.HostedDomain);

        if (!googleConfirmsEmailOwnership)
            throw new ExternalLoginNotAllowedException(
                "Please use email registration or your existing sign-in method.");

        // 查询是否存在同邮箱的站内账号
        var existingUser = await _userRepository.GetByEmailAsync(
            email,
            cancellationToken);
        // 找到同邮箱的站内账号
        if (existingUser != null)
        {
            // 站内账号的邮箱未验证，抛出冲突异常
            if (!existingUser.EmailConfirmed) throw new ExternalLoginConflictException();
            // 站内账号的邮箱已验证，保存第三方关联记录
            var externalLogin = new ExternalLogin
            {
                Provider = GoogleProvider,
                ProviderSubject = payload.Subject,
                UserId = existingUser.Id,
                CreatedAt = DateTime.UtcNow
            };
            await _externalLoginRepository.AddAsync(externalLogin, cancellationToken);

            return existingUser;
        }

        // 未找到同邮箱的站内账号，同时创建用户和第三方关联记录
        var username = string.IsNullOrWhiteSpace(payload.Name)
            ? email.Split('@')[0]
            : payload.Name.Trim();

        var user = new User
        {
            Username = username[..Math.Min(username.Length, 50)],
            Email = email,
            PasswordHash = null,
            Role = UserRole.User,
            EmailConfirmed = true,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };
        var newExternalLogin = new ExternalLogin
        {
            Provider = GoogleProvider,
            ProviderSubject = payload.Subject,
            CreatedAt = DateTime.UtcNow
        };

        return await _userRepository.AddWithExternalLoginAsync(user, newExternalLogin, cancellationToken);
    }
}
```

#### 8.3 实现用户登录

账户处理方法已经能够返回对应的站内用户，接下来根据这个用户生成登录结果，包括：

- 根据站内用户生成 Access Token

    使用已有的`JwtTokenGenerator`类

- 返回 LoginResponse

    其中的 `ExpiresAt` 从刚生成的 UUcars Token 中读取，不再单独计算

`FindOrCreateUserAsync()` 成功时返回用户，失败时抛出异常，没有返回 `null` 的分支，因此最终返回类型使用 `Task<User>`。

完善登录逻辑：

```c#
public class ExternalLoginService
{
    private const string GoogleProvider = "Google";
    private readonly IGoogleIdTokenService _googleIdTokenService;
    private readonly IExternalLoginRepository _externalLoginRepository;
    private readonly IUserRepository _userRepository;
    private readonly JwtTokenGenerator _jwtTokenGenerator;


    public ExternalLoginService(IGoogleIdTokenService googleIdTokenService,
        IExternalLoginRepository externalLoginRepository, IUserRepository userRepository,
        JwtTokenGenerator jwtTokenGenerator)
    {
        _googleIdTokenService = googleIdTokenService;
        _externalLoginRepository = externalLoginRepository;
        _userRepository = userRepository;
        _jwtTokenGenerator = jwtTokenGenerator;
    }

    public async Task<LoginResponse> LoginAsync(string idToken, CancellationToken cancellationToken)
    {
        // 获取认证后的payload
        var payload = await _googleIdTokenService.ValidateAsync(idToken, cancellationToken);

        // 查询关联用户的逻辑
        var user = await FindOrCreateUserAsync(payload, cancellationToken);

        // 生成用户的Access Token
        var token = _jwtTokenGenerator.GenerateToken(user);
        // 读取 过期时间
        var expiresAt = new JwtSecurityTokenHandler()
            .ReadJwtToken(token)
            .ValidTo;

        // 返回登录结果LoginResponse
        return new LoginResponse
        {
            Token = token,
            ExpiresAt = expiresAt,
            User = new UserResponse
            {
                Id = user.Id,
                Username = user.Username,
                Email = user.Email,
                Role = user.Role.ToString(),
                CreatedAt = user.CreatedAt
            }
        };
    }

    private async Task<User> FindOrCreateUserAsync(GoogleJsonWebSignature.Payload payload,
        CancellationToken cancellationToken = default)
    {
        ...
    }
}
```

最后在 `Program.cs` 注册：

```
builder.Services.AddScoped<ExternalLoginService>();
```



### 9. 接通 Google 登录接口并建立 UUcars 会话

第 5 节的 `POST /auth/google` 目前只返回 Google Payload。第 8 节已经能够根据 Token 完成账号处理，并返回 `LoginResponse`。

现在将接口接入业务 Service，再沿用本地登录的 Refresh Token 和 Cookie 处理。

#### 9.1 将接口依赖改为 ExternalLoginService

Controller 不再直接调用 `GoogleIdTokenService`。Token 验证已经由 `ExternalLoginService.LoginAsync()` 组织执行。

在 [AuthController.cs](/Users/aqiang/Desktop/myGitHub/upload/dotNet Projects/UUcars/UUcars.API/Controllers/AuthController.cs) 中，使用`ExternalLoginService`:

```c#
[ApiController]
[Route("auth")]
public class AuthController : ControllerBase
{
    private readonly UserService _userService;
    private readonly RefreshTokenService _refreshTokenService;
    private readonly IWebHostEnvironment _environment;
    private readonly ExternalLoginService _externalLoginService;

    public AuthController(
        UserService userService,
        RefreshTokenService refreshTokenService,
        IWebHostEnvironment environment,
        ExternalLoginService externalLoginService
    )
    {
        _userService = userService;
        _refreshTokenService = refreshTokenService;
        _environment = environment;
        _externalLoginService = externalLoginService;
    }

    ...

    [HttpPost("google")]
    public async Task<IActionResult> GoogleLogin(
        [FromBody] GoogleLoginRequest request, CancellationToken cancellationToken)
    {
        var result = await _externalLoginService.LoginAsync(request.IdToken, cancellationToken);
        return Ok(ApiResponse<LoginResponse>.Ok(result, "sign-in successful."));
    }


    ...
}
```

#### 9.2 复用登录成功后的会话处理

业务 Service 返回的 `LoginResponse` 包含：

```
Access Token
Access Token 的到期时间
站内用户资料
```

为了让浏览器在 Access Token 过期后继续刷新登录状态，还需要创建 Refresh Token。

现有本地登录已经完成这三步：

```
创建并保存 Refresh Token
→ 写入 HttpOnly Cookie
→ 返回 LoginResponse
```

Google 登录也需要相同处理，因此把这段代码提取为 Controller 的私有方法。

在 `AuthController` 中加入：

```c#
private async Task<IActionResult> CompleteLoginAsync(
    LoginResponse result,
    string message,
    CancellationToken cancellationToken)
{
    var refreshToken =
        await _refreshTokenService.CreateRefreshTokenAsync(
            result.User.Id,
            cancellationToken);

    SetRefreshTokenCookie(
        refreshToken.Token,
        refreshToken.ExpiresAt);

    return Ok(
        ApiResponse<LoginResponse>.Ok(
            result,
            message));
}
```

这里使用 `result.User.Id`，因为 Refresh Token 关联的是已经完成认证的站内用户。

`SetRefreshTokenCookie()` 沿用 Controller 中已有的实现。两个到期时间分别属于不同对象：

| 值                       | 用途                                      |
| ---- | ---- |
| `result.ExpiresAt`       | Access Token 的到期时间                   |
| `refreshToken.ExpiresAt` | Refresh Token 的到期时间，用于设置 Cookie |

Refresh Token 不加入响应 Body，而是通过 `Set-Cookie` 响应头交给浏览器保存。

#### 9.3 更新 Google 和本地登录接口

**更新 Google 登录接口**

将原有 `GoogleLogin()` 替换为：

```c#
[HttpPost("google")]
[EnableRateLimiting(RateLimitPolicies.Login)]
public async Task<IActionResult> GoogleLogin(
    [FromBody] GoogleLoginRequest request,
    CancellationToken cancellationToken)
{
    var result = await _externalLoginService.LoginAsync(
        request.IdToken,
        cancellationToken);

    return await CompleteLoginAsync(
        result,
        "Google sign-in successful.",
        cancellationToken);
}
```

这里沿用本地登录的限流策略。

执行顺序为：

```
接收 Google ID Token
→ ExternalLoginService 完成认证和账号处理
→ 取得 LoginResponse
→ 创建 Refresh Token 并写入 Cookie
→ 返回 HTTP 200
```

如果业务方法抛出异常，代码不会继续执行 `CompleteLoginAsync()`，也不会为这次失败的请求创建 Refresh Token。

**更新本地密码登录接口**

本地登录仍由 `UserService` 验证邮箱和密码，只把成功后的重复代码替换为共同方法：

```c#
[HttpPost("login")]
[EnableRateLimiting(RateLimitPolicies.Login)]
public async Task<IActionResult> Login(
    [FromBody] LoginRequest request,
    CancellationToken cancellationToken)
{
    var result = await _userService.LoginAsync(
        request.Email,
        request.Password,
        cancellationToken);

    return await CompleteLoginAsync(
        result,
        "Login successful.",
        cancellationToken);
}
```

两种登录方式现在只在认证业务上不同，成功后的 Refresh Token、Cookie 和响应处理保持一致。

#### 9.4 让本地密码登录正确处理无密码账号

Google 注册创建的用户可能没有站内密码：

```
PasswordHash = null
```

现有 `UserService.LoginAsync()` 查询到用户后，会直接调用：

```c#
_passwordHasher.VerifyHashedPassword(
    user,
    user.PasswordHash,
    password);
```

没有密码哈希的账号不能执行这一步，应直接按凭据错误处理。

在 [UserService.cs](/Users/aqiang/Desktop/myGitHub/upload/dotNet Projects/UUcars/UUcars.API/Services/UserService.cs) 的 `LoginAsync()` 中，将用户不存在判断改为：

```c#
var user = await _userRepository.GetByEmailAsync(
    email,
    cancellationToken);

if (user == null ||
    string.IsNullOrWhiteSpace(user.PasswordHash))
{
    throw new InvalidCredentialsException();
}
```

后面的密码验证和登录结果生成保持不变。

这样：

```
只有 Google 登录方式，没有站内密码
→ 密码登录返回 401

原本有站内密码，后来关联 Google
→ 仍然可以使用原密码登录
```

判断依据是账号是否有 `PasswordHash`，而不是有没有 `ExternalLogin`。

#### 9.5 调整忘记密码流程

当前“忘记密码”用于重置账号已有的站内密码。对于没有站内密码的账号，不通过这个入口自动增加密码登录方式。

在 `UserService.ForgotPasswordAsync()` 中，保留现有的：

```
用户不存在 → 返回
邮箱未验证 → 返回
```

在这两个判断之后、生成 `resetToken` 之前，加入：

```
if (string.IsNullOrWhiteSpace(user.PasswordHash))
{
    _logger.LogWarning(
                "Password reset is not allowed!" );
            return;
}
```

后面的重置 Token 生成、保存和邮件发送逻辑保持不变。

Controller 仍然返回现有统一提示：

```
If this email is registered, a password reset link has been sent.
```

因此，调用方不会通过响应内容得知这个邮箱是否存在，或者账号有没有密码。

#### 9.6 验证接口与会话

先编译 API：

```
dotnet build UUcars.API
```

启动后端：

```
dotnet run --project UUcars.API
```

**验证 Google 登录**

从前端取得新的 `response.credential`，在 Postman 中请求：

```
POST /auth/google
Content-Type: application/json
```

请求体：

```
{
  "idToken": "替换为实际取得的 Google ID Token"
}
```

成功后检查：

- 状态码为 `200`。
- `data.token` 是 UUcars 签发的 Access Token。
- `data.expiresAt` 与该 Token 中的到期时间一致。
- `data.user` 是对应的站内用户。
- 响应头包含 `Set-Cookie`，Cookie 名称为 `refreshToken`，带有 `HttpOnly`。

**验证 Refresh Token**

保持同一个 Postman 客户端和 API 地址，让它携带刚保存的 Cookie，发送：

```
POST /auth/refresh
```

不需要请求 Body。

成功后应返回新的 `accessToken`，并通过 `Set-Cookie` 更新 Refresh Token。说明这次 Google 登录已经接入项目现有的刷新流程。

**验证两种登录方式的兼容性**

| 操作                                 | 预期结果                                  |
| ---- | ---- |
| 原有已验证账号使用正确密码登录       | `200`，仍然设置 Refresh Token Cookie      |
| 无站内密码的 Google 用户尝试密码登录 | `401`，而不是服务器异常                   |
| 无站内密码的用户请求忘记密码         | 返回统一提示，不生成重置 Token            |
| 提交无法通过验证的 Google Token      | `401`，不为本次请求签发新的 Refresh Token |

至此，Google 登录接口返回的不再是供观察的 Payload，而是与本地登录采用相同响应和 Cookie 机制的 UUcars 登录结果。



### 10. 后端测试

第 8 节的 `ExternalLoginService` 负责两件事：

```
调用 GoogleIdTokenService 验证 ID Token
→ 根据验证后的 Payload 查找或创建 UUcars User
```

测试账户匹配逻辑时，不应真的请求 Google。我们只需要让测试提供一个“已经通过 Google 验证的 Payload”，再检查 UUcars 如何处理这个身份。

#### 10.1 创建测试用的 FakeGoogleIdTokenService

生产环境注入真实的 `GoogleIdTokenService`；测试环境注入假的实现，直接提供指定 Payload。

新建 `UUcars.Tests/Fakes/FakeGoogleIdTokenService.cs`：

```c#
using Google.Apis.Auth;
using UUcars.API.Exceptions;
using UUcars.API.Services.ExternalLogin;

namespace UUcars.Tests.Fakes;

public class FakeGoogleIdTokenService : IGoogleIdTokenService
{
    // 单元测试可传入不同 Payload；集成测试使用默认 Google 用户。
    private readonly GoogleJsonWebSignature.Payload _payload;

    public FakeGoogleIdTokenService(
        GoogleJsonWebSignature.Payload? payload = null)
    {
        _payload = payload ?? new GoogleJsonWebSignature.Payload
        {
            Subject = "fake-google-subject",
            Email = "google-user@gmail.com",
            EmailVerified = true,
            Name = "Google Test User"
        };
    }

    public Task<GoogleJsonWebSignature.Payload> ValidateAsync(
        string idToken,
        CancellationToken cancellationToken = default)
    {
        // 用固定字符串模拟 Google 验证失败。
        if (idToken == "invalid-google-token")
        {
            throw new InvalidGoogleIdTokenException();
        }

        // 测试只关心 UUcars 如何处理已验证身份，不重复测试 Google SDK。
        return Task.FromResult(_payload);
    }
}
```

这个 Fake 不解析 Token 字符串。它只模拟两种结果：

```
普通测试 Token
→ 返回预先准备好的 Google Payload

invalid-google-token
→ 模拟 Google 验证失败
```

#### 10.2 创建 FakeExternalLoginRepository

新建 `UUcars.Tests/Fakes/FakeExternalLoginRepository.cs`：

```c#
using UUcars.API.Entities;
using UUcars.API.Repositories;

namespace UUcars.Tests.Fakes;

public class FakeExternalLoginRepository
    : IExternalLoginRepository
{
    // 用内存集合保存 Google 身份与 UUcars User 的关联记录。
    private readonly List<ExternalLogin> _store = [];

    public Task<ExternalLogin?> GetByProviderAndSubjectAsync(
        string provider,
        string providerSubject,
        CancellationToken cancellationToken = default)
    {
        var externalLogin = _store.FirstOrDefault(item =>
            item.Provider == provider &&
            item.ProviderSubject == providerSubject);

        return Task.FromResult(externalLogin);
    }

    public Task<ExternalLogin> AddAsync(
        ExternalLogin externalLogin,
        CancellationToken cancellationToken = default)
    {
        externalLogin.Id = _store.Count + 1;
        _store.Add(externalLogin);

        return Task.FromResult(externalLogin);
    }

    public void Seed(ExternalLogin externalLogin)
    {
        // 预先放入已有的关联记录，用于模拟老用户再次 Google 登录。
        _store.Add(externalLogin);
    }

    public IReadOnlyList<ExternalLogin> Items => _store;
}
```

#### 10.3 更新 FakeUserRepository

`IUserRepository` 已增加 `AddWithExternalLoginAsync()`，测试用的 Repository 也必须实现这个方法。

在 `FakeUserRepository` 中加入：

```c#
public Task<User> AddWithExternalLoginAsync(
    User user,
    ExternalLogin externalLogin,
    CancellationToken cancellationToken = default)
{
    // 模拟数据库为新 User 分配主键。
    user.Id = _store.Count + 1;

    // 模拟 EF Core 保存关系后为 ExternalLogin 补齐关联字段。
    externalLogin.Id = 1;
    externalLogin.UserId = user.Id;
    externalLogin.User = user;

    user.ExternalLogins.Add(externalLogin);
    _store[user.Email.ToLowerInvariant()] = user;

    return Task.FromResult(user);
}
```

这个方法模拟一次保存两个对象：

```
新 User
+
对应的 ExternalLogin
```

#### 10.4 测试账户匹配逻辑

新建 `UUcars.Tests/Services/ExternalLoginServiceTests.cs`：

```c#
using Google.Apis.Auth;
using Microsoft.Extensions.Options;
using UUcars.API.Auth;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Services.ExternalLogin;
using UUcars.Tests.Fakes;

namespace UUcars.Tests.Services;

public class ExternalLoginServiceTests
{
    // 每个测试传入自己的已验证 Payload，隔离真实 Google 网络请求。
    private static ExternalLoginService CreateService(
        GoogleJsonWebSignature.Payload payload,
        FakeUserRepository users,
        FakeExternalLoginRepository externalLogins)
    {
        var jwtSettings = Options.Create(new JwtSettings
        {
            Secret = "test-secret-key-at-least-32-characters!",
            ExpiresInMinutes = 60,
            Issuer = "UUcars.Tests",
            Audience = "UUcars.Tests"
        });

        return new ExternalLoginService(
            new FakeGoogleIdTokenService(payload),
            externalLogins,
            users,
            new JwtTokenGenerator(jwtSettings));
    }

    // 验证：同一 Google Subject 再次登录时，必须回到原先关联的 UUcars User。
    [Fact]
    public async Task LoginAsync_WithKnownGoogleSubject_ShouldUseLinkedUser()
    {
        // Arrange：准备已有的 Provider + Subject 关联记录。
        var users = new FakeUserRepository();
        var externalLogins = new FakeExternalLoginRepository();

        var user = new User
        {
            Id = 1,
            Username = "alice",
            Email = "alice@gmail.com",
            PasswordHash = "existing-hash",
            Role = UserRole.User,
            EmailConfirmed = true,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };

        externalLogins.Seed(new ExternalLogin
        {
            Id = 1,
            Provider = "Google",
            ProviderSubject = "known-google-subject",
            UserId = user.Id,
            User = user,
            CreatedAt = DateTime.UtcNow
        });

        var payload = new GoogleJsonWebSignature.Payload
        {
            Subject = "known-google-subject"
        };

        var service = CreateService(
            payload,
            users,
            externalLogins);

        // Act：模拟该 Google 身份再次登录。
        var result = await service.LoginAsync(
            "valid-google-token",
            CancellationToken.None);

        // Assert：不创建第二条关联，直接返回原 User。
        Assert.Equal(user.Id, result.User.Id);
        Assert.NotEmpty(result.Token);
        Assert.Single(externalLogins.Items);
    }

    // 验证：已验证的本地账号可按同一 Gmail 地址新增 Google 登录关联。
    [Fact]
    public async Task LoginAsync_WithConfirmedLocalUser_ShouldCreateGoogleLink()
    {
        // Arrange：已有可安全复用的本地 User。
        var users = new FakeUserRepository();
        var externalLogins = new FakeExternalLoginRepository();

        var user = new User
        {
            Id = 1,
            Username = "alice",
            Email = "alice@gmail.com",
            PasswordHash = "existing-hash",
            Role = UserRole.User,
            EmailConfirmed = true,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };

        users.Seed(user);

        var payload = new GoogleJsonWebSignature.Payload
        {
            Subject = "new-google-subject",
            Email = "alice@gmail.com",
            EmailVerified = true,
            Name = "Alice"
        };

        var service = CreateService(
            payload,
            users,
            externalLogins);

        // Act：使用同邮箱的 Google Payload 登录。
        var result = await service.LoginAsync(
            "valid-google-token",
            CancellationToken.None);

        // Assert：仍使用原 User，并新增一条 Google 关联。
        var externalLogin = Assert.Single(externalLogins.Items);

        Assert.Equal(user.Id, result.User.Id);
        Assert.Equal(user.Id, externalLogin.UserId);
        Assert.Equal("Google", externalLogin.Provider);
        Assert.Equal("new-google-subject", externalLogin.ProviderSubject);
    }

    // 验证：首次 Google 登录会创建无 PasswordHash 的 User 及其关联记录。
    [Fact]
    public async Task LoginAsync_WithNewGoogleUser_ShouldCreateUserAndLink()
    {
        // Arrange：Repository 中不存在同邮箱 User，也不存在关联记录。
        var users = new FakeUserRepository();
        var externalLogins = new FakeExternalLoginRepository();

        var payload = new GoogleJsonWebSignature.Payload
        {
            Subject = "new-google-subject",
            Email = "new-user@gmail.com",
            EmailVerified = true,
            Name = "New Google User"
        };

        var service = CreateService(
            payload,
            users,
            externalLogins);

        // Act：首次使用该 Google 身份登录。
        var result = await service.LoginAsync(
            "valid-google-token",
            CancellationToken.None);

        var user = await users.GetByEmailAsync(
            "new-user@gmail.com");

        // Assert：新 User 没有本地密码，并保存对应的 Google Subject。
        Assert.NotNull(user);
        Assert.Equal(user.Id, result.User.Id);
        Assert.Null(user.PasswordHash);
        Assert.True(user.EmailConfirmed);

        var externalLogin = Assert.Single(user.ExternalLogins);

        Assert.Equal("Google", externalLogin.Provider);
        Assert.Equal("new-google-subject", externalLogin.ProviderSubject);
    }

    // 验证：未验证的本地同邮箱账号不能被 Google 登录自动关联。
    [Fact]
    public async Task LoginAsync_WithUnconfirmedLocalUser_ShouldThrowConflict()
    {
        // Arrange：邮箱相同，但本地账号尚未完成邮箱验证。
        var users = new FakeUserRepository();
        var externalLogins = new FakeExternalLoginRepository();

        users.Seed(new User
        {
            Id = 1,
            Username = "alice",
            Email = "alice@gmail.com",
            PasswordHash = "existing-hash",
            Role = UserRole.User,
            EmailConfirmed = false,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        });

        var payload = new GoogleJsonWebSignature.Payload
        {
            Subject = "new-google-subject",
            Email = "alice@gmail.com",
            EmailVerified = true,
            Name = "Alice"
        };

        var service = CreateService(
            payload,
            users,
            externalLogins);

        // Act / Assert：登录被拒绝，且不会写入关联记录。
        await Assert.ThrowsAsync<ExternalLoginConflictException>(
            () => service.LoginAsync(
                "valid-google-token",
                CancellationToken.None));

        Assert.Empty(externalLogins.Items);
    }
}
```

这四个测试覆盖账户处理时真正会改变结果的四条路径：

```
已有 Google 关联
→ 使用关联的 UUcars User

已验证的本地同邮箱账号
→ 创建关联，再登录原 User

全新 Google 身份
→ 创建 User 和 ExternalLogin

未验证的本地同邮箱账号
→ 返回冲突，不自动关联
```

#### 10.5 补充 Google-only 用户的密码流程测试

在 `UserServiceTests` 的登录测试区域加入：

```c#
// 验证：Google-only 用户不能使用任意密码通过本地登录。
[Fact]
public async Task LoginAsync_WithGoogleOnlyUser_ShouldRejectPasswordLogin()
{
    // Arrange：Google-only User 没有 PasswordHash。
    var repository = new FakeUserRepository();

    repository.Seed(new User
    {
        Id = 1,
        Username = "google-user",
        Email = "google-user@gmail.com",
        PasswordHash = null,
        Role = UserRole.User,
        EmailConfirmed = true,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    });

    var (service, _) = CreateService(repository);

    // Act / Assert：本地密码登录统一按凭据错误拒绝。
    await Assert.ThrowsAsync<InvalidCredentialsException>(
        () => service.LoginAsync(
            "google-user@gmail.com",
            "AnyPassword@123"));
}
```

在密码重置测试区域加入：

```c#
// 验证：Google-only 用户不能经由忘记密码流程获得本地密码。
[Fact]
public async Task ForgotPasswordAsync_WithGoogleOnlyUser_ShouldNotEnqueueJob()
{
    // Arrange：Google-only User 已验证邮箱，但没有 PasswordHash。
    var repository = new FakeUserRepository();

    repository.Seed(new User
    {
        Id = 1,
        Username = "google-user",
        Email = "google-user@gmail.com",
        PasswordHash = null,
        Role = UserRole.User,
        EmailConfirmed = true,
        CreatedAt = DateTime.UtcNow,
        UpdatedAt = DateTime.UtcNow
    });

    var (service, jobClient) = CreateService(repository);

    // Act：请求重置密码。
    await service.ForgotPasswordAsync("google-user@gmail.com");

    var user = await repository.GetByEmailAsync(
        "google-user@gmail.com");

    // Assert：不生成 Token，也不发送重置邮件任务。
    Assert.Empty(jobClient.EnqueuedJobs);
    Assert.Null(user!.ResetPasswordToken);
}
```

#### 10.6 测试 Google 登录接口

集成测试需要真实经过：

```
HTTP Request
→ AuthController
→ ExternalLoginService
→ EF Core / SQL Server
→ JWT
→ Refresh Token Cookie
```

但不需要在测试时登录真实 Google 账号，所以在测试服务器中替换 `IGoogleIdTokenService`。

在 `SqlServerTestFactory.cs` 中加入：

```c#
...
using UUcars.API.Services.ExternalLogin;
...

// 自定义的 WebApplicationFactory
// 在测试启动时自动拉起 SQL Server 容器，测试结束后自动销毁
public class SqlServerTestFactory : WebApplicationFactory<Program>, IAsyncLifetime
{
    ...
    // ConfigureWebHost：在 WebApplicationFactory 构建应用时调用
    // 在这里替换 DI 服务，把生产用的 SQL Server 换成测试容器
    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.ConfigureServices(services =>
        {
            ...

            // =================================================
            // Google 登录：
            // 测试服务器不请求真实 Google，改为注入固定结果的 Fake
            // =================================================
            var googleServiceDescriptor = services.SingleOrDefault(
                descriptor => descriptor.ServiceType ==
                              typeof(IGoogleIdTokenService));

            if (googleServiceDescriptor != null)
            {
                services.Remove(googleServiceDescriptor);
            }

            services.AddSingleton<
                IGoogleIdTokenService,
                FakeGoogleIdTokenService>();
        });

        // 使用测试环境，避免加载生产配置
        builder.UseEnvironment("Testing");
    }

    ...
}

```

然后在 `CleanDatabaseAsync()` 中，删除 `Users` 前加入：

```c#
public class SqlServerTestFactory : WebApplicationFactory<Program>, IAsyncLifetime
{
    ...
    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
       ...
    }

    // 清理数据库：每个测试方法结束后调用
    // 删除所有业务数据，但保留表结构和 Admin 账号
    // 这样下一个测试面对的是干净的数据库
    public async Task CleanDatabaseAsync()
    {
        ...

        // ExternalLogin 依赖 User，必须在删除普通用户前先清理
        // 避免外键约束冲突
        context.ExternalLogins.RemoveRange(context.ExternalLogins);

        // 只删除普通用户，保留 Admin
        context.Users.RemoveRange(context.Users.Where(u => u.Role != UserRole.Admin));
        await context.SaveChangesAsync();
    }
}

```

在 `CoreFlowIntegrationTests.cs` 中加入：

```c#
// [Collection] 让这个测试类使用共享的 SqlServerTestFactory
// 同一个 Collection 里的所有测试类共享同一个数据库容器
// 避免每个测试类都启动一个新容器（启动容器需要几秒钟，非常耗时）
[Collection("Integration")]
public class CoreFlowIntegrationTests : IntegrationTestBase
{
    public CoreFlowIntegrationTests(SqlServerTestFactory factory)
        : base(factory)
    {
    }

    // =========================================================
    // 本地认证：注册、邮箱验证和密码登录
    // =========================================================

    ...

    // =========================================================
    // Google 认证：Google 身份映射为 UUcars 会话
    // =========================================================

    [Fact]
    public async Task GoogleLogin_WithValidToken_ShouldCreateSession()
    {
        // FakeGoogleIdTokenService 为普通测试 Token 返回固定、已验证的 Google Payload。
        var response = await Client.PostAsync(
            "/auth/google",
            JsonContent(new
            {
                idToken = "valid-google-token"
            }));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        // 响应 Body 返回 UUcars Access Token。
        var result =
            await DeserializeAsync<ApiResponse<LoginData>>(response);

        Assert.NotNull(result?.Data);
        Assert.NotEmpty(result!.Data!.Token);

        // Refresh Token 只通过 HttpOnly Cookie 返回，不出现在响应 Body。
        Assert.Contains(
            response.Headers.GetValues("Set-Cookie"),
            value => value.StartsWith(
                "refreshToken=",
                StringComparison.OrdinalIgnoreCase));

        await using var db = Factory.GetDbContext();

        // 首次 Google 登录应保存一个没有本地密码的 User 和关联记录。
        var user = await db.Users
            .Include(item => item.ExternalLogins)
            .SingleAsync(item =>
                item.Email == "google-user@gmail.com");

        Assert.Null(user.PasswordHash);
        Assert.True(user.EmailConfirmed);

        var externalLogin = Assert.Single(user.ExternalLogins);
        Assert.Equal("Google", externalLogin.Provider);
        Assert.Equal("fake-google-subject", externalLogin.ProviderSubject);

        // 返回的 Access Token 可以访问现有的受保护接口。
        SetBearerToken(result.Data.Token);

        var currentUserResponse =
            await Client.GetAsync("/users/me");

        Assert.Equal(HttpStatusCode.OK, currentUserResponse.StatusCode);
    }


    // =========================================================
    // 认证保护：受保护接口必须要求有效 UUcars Access Token
    // =========================================================

    ...

    // =========================================================
    // 核心业务链路：发布车辆、审核、下单和取消订单
    // =========================================================

    ...

    // =========================================================
    // Admin Dashboard：平台统计和角色授权
    // =========================================================

    ...
}

```

再加入无效 Token 的测试：

```c#
[Collection("Integration")]
public class CoreFlowIntegrationTests : IntegrationTestBase
{
    ...

    // =========================================================
    // Google 认证：Google 身份映射为 UUcars 会话
    // =========================================================

    [Fact]
    public async Task GoogleLogin_WithValidToken_ShouldCreateSession()
    {
        ...
    }

    [Fact]
    public async Task GoogleLogin_WithInvalidToken_ShouldReturn401()
    {
        // FakeGoogleIdTokenService 对该固定值模拟 Google 验证失败。
        var response = await Client.PostAsync(
            "/auth/google",
            JsonContent(new
            {
                idToken = "invalid-google-token"
            }));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);

        await using var db = Factory.GetDbContext();

        // 验证失败时，不应创建 User、ExternalLogin 或登录会话。
        Assert.False(await db.Users.AnyAsync(item =>
            item.Email == "google-user@gmail.com"));
        Assert.False(await db.ExternalLogins.AnyAsync());
    }
    ...
}

```

#### 10.7 编译和测试

先运行本步骤相关测试：

```
dotnet test --filter "FullyQualifiedName~ExternalLoginServiceTests|FullyQualifiedName~GoogleLogin"
```

再运行完整后端测试：

```
dotnet build
dotnet test
```

这一步验证的是 UUcars 对 Google 已验证身份的处理、登录会话建立，以及本地密码流程不会错误处理 Google-only 用户。



### 11. 完成前端 Google 登录流程

第 4 节已经确认，Google 登录成功后，前端可以取得 Google ID Token：

```
response.credential
```

第 9 节已经完成后端接口：

```
POST /auth/google
```

后端接收 ID Token 后，会完成：

```
验证 Google 身份
→ 找到或创建 UUcars User
→ 创建 UUcars Access Token 和 Refresh Token
→ 返回 LoginResponse
```

因此现在需要完成前端完整的登录流程：

```
credential
→ authApi.googleLogin
→ POST /auth/google
→ 后端返回 LoginResponse
→ 页面保存 UUcars 登录状态
→ 页面按自身规则跳转
```

#### 11.1 Google 登录的前端API请求接口

在 `uucars-web/src/api/auth.ts` 的 `authApi` 中加入：

```tsx
import apiClient from "./client";
import type {
  LoginRequest,
  LoginResponse,
  RegisterRequest,
  User,
  ApiResponse,
} from "@/types";

export const authApi = {
  ...

  // 新增Google 登录接口
  googleLogin: async (idToken: string): Promise<LoginResponse> => {
    const response = await apiClient.post<ApiResponse<LoginResponse>>(
      "/auth/google",
      { idToken },
    );
    return response.data.data!;
  }
};

```

请求 Body 是：

```
{
  "idToken": "credential"
}
```

现在两种登录请求的输入不同：

```
本地登录
→ email + password

Google 登录
→ idToken
```

但成功后的输出相同：

```
LoginResponse
```

#### 11.2 处理登录请求的 401

Google 登录接口可能返回：

```
401 Unauthorized
```

例如 Google ID Token 无效、过期，或后端验证失败。

但当前 Axios 响应拦截器看到任何 `401`，都会尝试 `POST /auth/refresh`：

```ts
// src/api/client.ts
const apiClient = axios.create({
  ...
});

// =============================================
// 响应拦截器：统一处理响应和错误
// =============================================
apiClient.interceptors.response.use(
  (response) => {
    ...
    // =============================================
    // 处理 401 Token 过期：自动刷新后重试
    // =============================================
    if (
      error.response?.status === 401 &&
      !originalRequest._retry
    ) {
      originalRequest._retry = true;

      try {
        const response = await axios.post(
          `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
          null,
          { withCredentials: true },
        );
       ...
      } catch {
        ...
      }
    }

   ...
);

export default apiClient;
```

这是为了处理已经登录的用户访问受保护接口时，UUcars Access Token 过期的情况。

例如：

```
用户已登录
→ GET /users/me
→ Access Token 过期
→ 401
→ /auth/refresh
→ 使用新 Token 重试 GET /users/me
```

但登录请求的 `401` 含义不同：

```
POST /auth/login
→ 密码错误

POST /auth/google
→ Google Token 无效
```

这两种情况都**不是已有 UUcars 会话过期，因此不应该触发刷新。**

因此触发刷新时，把这2种情况排除。定义变量 `isSignInRequest`, 用来标识当前失败请求是否是登录请求, 触发刷新的条件中排除：

```ts
// =============================================
// 响应拦截器：统一处理响应和错误
// =============================================
apiClient.interceptors.response.use(
(response) => {
...

// 定义登录的请求
const isSignInRequest =
  originalRequest.url === "/auth/login" ||
  originalRequest.url === "/auth/google";

// =============================================
// 处理 401 Token 过期：自动刷新后重试
// =============================================
if (
  error.response?.status === 401 &&
  !originalRequest._retry &&
  !isSignInRequest
) {
  originalRequest._retry = true;

  try {
    const response = await axios.post(
      `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
      null,
      { withCredentials: true },
    );
   ...
  } catch {
    ...
  }
}
```

修改后：

```
受保护接口返回 401
→ 尝试刷新现有会话

本地登录或 Google 登录返回 401
→ 直接把登录失败错误交给调用页面
```

这样后面 Google 登录组件捕获到的才是正确错误，而不是一次无意义的刷新失败。

#### 11.3 封装 Google 登录按钮

第 4 节为了观察 Google 返回的数据，暂时把：

```
GoogleLogin
handleGoogleSuccess
console.log(response)
```

直接放在 `LoginPage` 中。

现在 `credential` 已经确认，且 `authApi.googleLogin()` 已经存在。下一步可以在这个回调中直接调用后端。

但 Google 登录入口不仅出现在 `LoginPage`，也会出现在 `RegisterPage`。

两个页面都会重复这一段过程：

```
Google 返回 credential
→ 调用 authApi.googleLogin
→ 处理 Google 取消或后端错误
→ 得到 LoginResponse
```

如果把这些代码继续留在 `LoginPage`，再实现 `RegisterPage` 时就需要复制一次。

因此现在提取一个 `GoogleSignInButton`。它只负责：

```
Google 登录按钮
→ credential
→ 调用 UUcars 后端
→ 返回 LoginResponse
```

页面跳转不放在这个组件中，因为两个页面成功后的去向不同。

新建 `uucars-web/src/components/GoogleSignInButton.tsx`：

```tsx
import { GoogleLogin, type CredentialResponse } from "@react-oauth/google";
import { toast } from "sonner";
import { authApi } from "@/api";
import type { LoginResponse } from "@/types";

interface GoogleSignInButtonProps {
  // 回调函数：Google 登录成功后，把 UUcars 的登录结果交给页面。
  onAuthenticated: (result: LoginResponse) => void;
}

function GoogleSignInButton({ onAuthenticated }: GoogleSignInButtonProps) {
  const handleSuccess = async (response: CredentialResponse) => {
    // credential 才是需要发送给 UUcars 后端的 Google ID Token。
    if (!response.credential) {
      toast.error("Google did not return an ID token.");
      return;
    }

    try {
      // 后端验证 Google Token，并返回 UUcars 的登录结果。
      const result = await authApi.googleLogin(response.credential);

      // 页面决定成功后如何保存状态和跳转。
      onAuthenticated(result);
    } catch (error) {
      // Axios 拦截器已将后端错误转换为 Error。
      toast.error(
        error instanceof Error ? error.message : "Google sign-in failed.",
      );
    }
  };

  return (
    <GoogleLogin
      type="icon"
      shape="circle"
      size="large"
      theme="outline"
      onSuccess={(response) => {
        void handleSuccess(response);
      }}
      onError={() => {
        // 用户取消弹窗或 Google 页面本身失败时，不会调用后端。
        toast.error("Google sign-in was cancelled or failed.");
      }}
    />
  );
}

export default GoogleSignInButton;


```

`onAuthenticated` 是组件暴露给页面的回调。

当组件成功拿到后端返回的：

```
LoginResponse
```

它会执行：

```
onAuthenticated(result)
```

由页面决定回调函数里的逻辑：

```
保存状态
跳转位置
```

#### 11.4 LoginPage 接入 Google 登录

`LoginPage` 需要使用`GoogleSignInButton`组件时， 需要先提供一个回调函数，用来接收这个登录结果，并按当前页面原有的规则执行后续的登录逻辑：

- 保存登录状态
- 完成跳转

定义google登录的回调函数 `completeAuthentication`：

```ts
const completeAuthentication = (
  result: LoginResponse,
) => {
  // 保存后端返回的 UUcars User 和 Access Token
  setAuth(result.user, result.token);

  // // 回到受保护页面；没有来源页时按角色进入默认页面
  if (from) {
    navigate(from, { replace: true });
  } else if (result.user.role === "Admin") {
    navigate("/admin", { replace: true });
  } else {
    navigate("/", { replace: true });
  }
};
```

使用 `GoogleSignInButton` 组件：

```tsx
...
import GoogleSignInButton from "@/components/GoogleSignInButton";
...

export default function LoginPage() {
  ...

  const completeAuthentication = (result: LoginResponse) => {
    ...
  };

  const onSubmit = async (data: LoginForm) => {
   ...
  };

  return (
    <div
      className="flex min-h-screen items-center justify-center px-4 py-12"
      style={{ backgroundColor: "var(--color-bg)" }}
    >
      {/* 背景装饰 */}
      ...

      <div className="relative w-full max-w-sm animate-fade-in-up">
        {/* Logo */}
        ...

        {/* 表单卡片 */}
        <div>
          {/* 本地登录表格 */}
          <form>
            ...
          </form>

          {/* 分割线 */}
          <div className="my-6 flex items-center gap-3">
            <div className="h-px flex-1 bg-[var(--color-border-strong)]" />

            <span className="shrink-0 text-sm text-muted-foreground">
              Or continue with
            </span>

            <div className="h-px flex-1 bg-[var(--color-border-strong)]" />
          </div>

          {/* Google登录 */}
          <div className="flex justify-center">
            <GoogleSignInButton onAuthenticated={completeAuthentication} />
          </div>
        </div>
          ...
    </div>
  );
}
```

此时 Google 登录已经接入 `LoginPage`。

但是本地密码登录的 `onSubmit()`里, 登录成功后的逻辑和`completeAuthentication`回调函数的逻辑相同：

```ts

const onSubmit = async (data: LoginForm) => {
    // 清除上次的服务端错误
    setServerError(null);

    try {
      // 调用登录 API
      const result = await authApi.login(data);

      // 登录成功：把用户信息和 Token 存入 Zustand
      setAuth(result.user, result.token);

      // 跳转
      // 有来源页就跳回去，没有的话 Admin 跳管理页、普通用户跳首页
      if (from) {
        navigate(from, { replace: true });
      } else if (result.user.role === "Admin") {
        navigate("/admin", { replace: true });
      } else {
        navigate("/", { replace: true });
      }
    } catch (error) {
      // Axios 拦截器已经把错误提取成 Error 对象
      // 直接读 message 显示给用户
      if (error instanceof Error) {
        setServerError(error.message);
      }
    }
};
```

因此可以直接使用这个回调逻辑：

```ts

const onSubmit = async (data: LoginForm) => {
setServerError(null);
    try {
      const result = await authApi.login(data);
      completeAuthentication(result);

    } catch (error) {
      if (error instanceof Error) {
        setServerError(error.message);
      }
    }
};
```

优化后，两条登录路径会在成功后汇合：

```
密码登录
→ authApi.login
→ completeAuthentication

Google 登录
→ authApi.googleLogin
→ completeAuthentication
```

两者都会使用完全相同的 UUcars 登录状态和跳转规则。

#### 11.5 RegisterPage 接入 Google 登录

本地注册与 Google 登录的成功结果不同。

本地注册成功后：

```
创建未验证 User
→ 显示 Check your email
→ 用户点击邮件中的验证链接
```

Google 登录成功后：

```
后端已完成 Google 身份验证
→ 返回 LoginResponse
→ 可以立即建立 UUcars 前端登录状态
```

因此 `RegisterPage` 不能把 Google 登录结果当作本地注册成功来处理。

Google 登录成功后不应该执行：

```
setIsSuccess(true)
```

因为它不需要等待邮箱验证提示页。

而应该执行：

```
setAuth
→ 进入首页
```

定义Google 登录验证成功后处理的回调函数`completeGoogleAuthentication`：

```ts
const { setAuth } = useAuthStore();

const completeGoogleAuthentication = (
  result: LoginResponse,
) => {
  // Google 登录已经得到 UUcars User 和 Access Token。
  setAuth(result.user, result.token);

  // RegisterPage 没有来源页，成功后直接进入首页。
  navigate("/", { replace: true });
};
```

现有本地 `onSubmit()` 与 `isSuccess` 流程不变。

使用 `GoogleSignInButton`组件：

```tsx
{/* Google登录 */}
<div className="flex justify-center">
    <GoogleSignInButton
      onAuthenticated={completeGoogleAuthentication}
    />
</div>
```

至此，前端的完整流程变为：

```
LoginPage / RegisterPage
→ GoogleSignInButton
→ Google 返回 credential
→ authApi.googleLogin
→ POST /auth/google
→ 后端返回 LoginResponse
→ 页面保存 UUcars 登录状态
→ 页面按自身规则跳转
```

#### 11.6 增加密码显示切换

当前密码输入框使用：

```tsx
<Input type="password" />
```

浏览器会把输入内容显示为圆点。这样可以避免旁边的人直接看到密码，但用户也无法确认自己是否输错。

因此在密码输入框右侧加入一个眼睛按钮：

```
密码隐藏时点击 Eye
→ 显示密码

密码显示时点击 EyeOff
→ 再次隐藏密码
```

这个功能只需要改变输入框的 `type`：

```tsx
type={isPasswordVisible ? "text" : "password"}
```

它不会修改密码值，也不会改变 React Hook Form 的验证和提交过程。

项目中已经有四个密码输入位置：

```
LoginPage：password
RegisterPage：password
ResetPasswordPage：newPassword
ResetPasswordPage：confirmPassword
```

如果每个页面分别保存显示状态并绘制眼睛按钮，就会重复相同的交互代码。因此创建一个 `PasswordInput`，让组件自己管理显示状态；页面通过 props 和 `register()` 管理密码值。

新建 `uucars-web/src/components/PasswordInput.tsx`：

```tsx
import { useState, type ComponentProps } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type PasswordInputProps = ComponentProps<"input">;

function PasswordInput({ className, ...props }: PasswordInputProps) {
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);

  return (
    <div className="relative">
      <Input
        {...props}
        type={isPasswordVisible ? "text" : "password"}
        className={cn("pr-11", className)}
      />

      <button
        type="button"
        className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text-primary)]"
        onClick={() =>
          setIsPasswordVisible((isVisible) => !isVisible)
        }
      >
        {isPasswordVisible ? (
          <EyeOff className="h-4 w-4" />
        ) : (
          <Eye className="h-4 w-4" />
        )}
      </button>
    </div>
  );
}

export default PasswordInput;
```

这里用 `ComponentProps<"input">` 接收普通输入框的属性，因此页面原有的：

```
id
placeholder
autoComplete
React Hook Form register() 返回的属性
```

都可以继续传给内部的 `Input`。

眼睛按钮必须使用：

```tsx
type="button"
```

否则它位于表单内部时，浏览器会把按钮当作提交按钮。

输入框增加 `pr-11`，为右侧眼睛按钮留出空间，避免密码文字与图标重叠。

在 `LoginPage`、`RegisterPage` 和 `ResetPasswordPage` 中引入：

```tsx
import PasswordInput from "@/components/PasswordInput";
```

然后用 `PasswordInput` 替换原来的密码 `Input`。例如登录页：

```tsx
<PasswordInput
  id="password"
  placeholder="••••••••"
  autoComplete="current-password"
  {...register("password")}
/>
```

注册和重置密码使用：

```tsx
autoComplete="new-password"
```

组件内部只切换显示状态，页面原有的密码验证规则和提交数据保持不变。



### 12. 前端测试

第 10 节已经测试了后端账号处理和登录会话，第 11 节完成了前端接入。

现在需要验证前端自己负责的两段逻辑：

```
GoogleSignInButton
→ 把 credential 发送给后端
→ 把 LoginResponse 交给页面

LoginPage
→ 接收 LoginResponse
→ 保存登录状态
→ 完成跳转
```

测试不需要真的打开 Google 弹窗，也不测试 Google 如何签发 ID Token。这些功能由 Google Identity Services 提供。

#### 12.1 建立 GoogleSignInButton 的测试环境

新建：

```
uucars-web/src/test/components/GoogleSignInButton.test.tsx
```

先引入测试当前组件需要的内容：

```
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import GoogleSignInButton from "@/components/GoogleSignInButton";
import { authApi } from "@/api";
```

组件内部会调用：

```
authApi.googleLogin()
```

测试不能发送真实 HTTP 请求，因此先替换这个方法：

```ts
// 测试时不发送真实 HTTP 请求。
// 把 authApi.googleLogin 替换成可以控制和检查的 Mock 函数。
vi.mock("@/api", () => ({
  authApi: {
    googleLogin: vi.fn(),
  },
}));
```

但是当前组件还会渲染 Google 提供的：

```
<GoogleLogin />
```

测试环境没有真实 Google 登录页面，也没有 `GoogleOAuthProvider`。因此将它替换为普通按钮：

```ts
// 测试环境不能打开真实的 Google 登录窗口，
// 因此用一个普通按钮代替 GoogleLogin。
vi.mock("@react-oauth/google", () => ({
  GoogleLogin: ({
    onSuccess,
  }: {
    onSuccess: (response: { credential?: string }) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        // 点击按钮时，模拟 Google 登录成功，
        // 并返回一个 credential。
        onSuccess({
          credential: "google-id-token",
        })
      }
    >
      Mock Google sign in
    </button>
  ),
}));
```

点击这个按钮时，相当于模拟 Google 执行：

```
onSuccess({
  credential: "google-id-token",
});
```

现在测试可以控制 credential，而不依赖真实 Google 服务。

#### 12.2 测试 credential 是否发送给后端

测试的第一段数据流是：

```
Google 返回 credential
→ GoogleSignInButton 调用 authApi.googleLogin()
```

先定义后端成功返回的结果：

```ts
// 模拟 UUcars 后端验证 Google ID Token 后返回的登录结果。
// 因为组件会等待 googleLogin 完成，所以需要准备这个返回值。
const loginResult: LoginResponse = {
  token: "uucars-access-token",
  expiresAt: "2026-09-03T12:00:00Z",
  user: {
    id: 2,
    username: "Alice",
    email: "alice@gmail.com",
    role: "User",
    createdAt: "2026-09-03T10:00:00Z",
  },
};
```

建立测试结构：

```ts
describe("GoogleSignInButton", () => {
  beforeEach(() => {
    // 清除上一个测试留下的 Mock 调用记录。
    vi.clearAllMocks();
  });
  // 测试逻辑
  ...
});
```

然后加入第一个测试：

```ts
describe("GoogleSignInButton", () => {
  beforeEach(() => {

    // 清除上一个测试留下的 Mock 调用记录。
    vi.clearAllMocks();
  });

  /* -------------- 测试 1： ------------- */
  // 验证 Google 返回 credential 后，组件会把它传给 UUcars 的 Google 登录接口。
  it("应该把 Google credential 发送给后端", async () => {

    // 1. 规定 Mock 接口本次调用成功，并返回上面准备好的 UUcars 登录结果。
    vi.mocked(authApi.googleLogin).mockResolvedValueOnce(loginResult);

    // 2. 渲染要测试的组件。
    // 这个测试暂时不检查 onAuthenticated，所以传入一个空的 Mock 函数。
    render(<GoogleSignInButton onAuthenticated={vi.fn()} />);

    // 3. 用户点击模拟的 Google 登录按钮。
    // 创建用户
    const user = userEvent.setup();
    // 点击后，Mock GoogleLogin 会返回 "google-id-token"。
    await user.click(
      screen.getByRole("button", {
        name: /mock google sign in/i,
      }),
    );

    // 4. 检查组件是否把 Google 返回的 credential原样传给了 authApi.googleLogin
    await waitFor(() => {
      expect(authApi.googleLogin).toHaveBeenCalledWith("google-id-token");
    });
  });
});

```

这个测试只回答一个问题：

```
Google 返回的 credential
是否被正确传给 authApi.googleLogin？
```

运行这个测试：

```bash
cd uucars-web

npm test -- --run src/test/components/GoogleSignInButton.test.tsx
```

#### 12.3 测试 LoginResponse 是否交给页面

`authApi.googleLogin()` 成功后，组件还会执行：

```
onAuthenticated(result);
```

这个回调负责把登录结果交还给使用组件的页面。

创建一个 空的Mock 回调函数，记录 onAuthenticated 是否被调用以及收到的数据

```ts
const mockOnAuthenticated = vi.fn();
```

它只会：

- 记录是否被调用；
- 记录调用次数；
- 记录每次收到的参数；
- 默认返回 `undefined`。

它不会执行真实的登录状态保存、页面跳转等业务逻辑。

完整的测试逻辑：

```ts
  /* -------------- 测试 2： ------------- */
  // 验证后端登录成功后，组件会把返回的登录结果交给页面
  it("应该把 UUcars 登录结果交给页面", async () => {
    // 1. 规定 Mock 接口本次调用成功，并返回准备好的 UUcars 登录结果
    vi.mocked(authApi.googleLogin).mockResolvedValueOnce(loginResult);

    // 2. 创建一个 Mock 回调函数，记录 onAuthenticated 是否被调用以及收到的数据
    const mockOnAuthenticated = vi.fn();

    // 3. 渲染组件，并把 Mock 回调函数传给 onAuthenticated
    render(
      <GoogleSignInButton onAuthenticated={mockOnAuthenticated} />,
    );

    // 4. 用户点击模拟的 Google 登录按钮。
    const user = userEvent.setup();

    await user.click(
      screen.getByRole("button", {
        name: /mock google sign in/i,
      }),
    );

    // 5. 检查组件是否把后端返回的 loginResult 交给了页面。
    await waitFor(() => {
      expect(mockOnAuthenticated).toHaveBeenCalledWith(loginResult);
    });
  });
```

这个测试关注的不是 `credential`，而是后续数据流：

```
authApi.googleLogin 返回 loginResult
→ GoogleSignInButton 调用 onAuthenticated(loginResult)
```

运行测试：

```bash
npm test -- --run src/test/components/GoogleSignInButton.test.tsx
```

现在成功路径已经被分成两个清楚的问题：

```
credential 是否发送给后端？
LoginResponse 是否交给页面？
```

#### 12.4 测试后端拒绝登录的情况

成功路径完成后，再考虑后端拒绝 ID Token 的情况：

```
authApi.googleLogin() 抛出错误
→ 显示错误
→ 不执行 onAuthenticated()
```

组件通过 `toast.error()` 显示错误，因此添加 Mock 错误函数：

```ts

// 测试环境不需要真正显示 Sonner 提示框。
// 把 toast.error 替换成 Mock 函数，用来检查组件显示了什么错误。
vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
  },
}));
```

然后加入失败测试：

```ts
/* -------------- 测试 3： ------------- */
  // 验证后端拒绝 Google 登录时，组件会显示错误，
  // 并且不会把登录结果交给页面。
  it("后端拒绝 Google 登录时应该显示错误", async () => {
    // 1. 模拟后端验证失败。
    // mockRejectedValueOnce 表示这次调用不会返回 LoginResponse，
    // 而是返回一个被拒绝的 Promise，并抛出指定错误。
    vi.mocked(authApi.googleLogin).mockRejectedValueOnce(
      new Error("Invalid Google ID token"),
    );

    // 2. 创建 Mock 回调函数。
    // 如果登录失败，这个函数不应该被调用。
    const mockOnAuthenticated = vi.fn();

    // 3. 渲染组件，并把 Mock 回调传给 onAuthenticated。
    render(<GoogleSignInButton onAuthenticated={mockOnAuthenticated} />);

    // 4. 用户点击模拟的 Google 登录按钮。
    // Mock GoogleLogin 会把 "google-id-token" 交给组件。
    const user = userEvent.setup();

    await user.click(
      screen.getByRole("button", {
        name: /mock google sign in/i,
      }),
    );

    // 5. googleLogin 是异步调用。
    // 等待组件捕获错误后，检查 toast.error 收到的错误信息。
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Invalid Google ID token");
    });

    // 6. 后端没有返回登录结果，
    // 因此组件不能调用登录成功回调。
    expect(mockOnAuthenticated).not.toHaveBeenCalled();
  });
```

运行测试

```bash
# 运行当前测试
npm test -- --run \
  src/test/components/GoogleSignInButton.test.tsx \
  -t "后端拒绝 Google 登录时应该显示错误"

# 运行全部测试
npm test -- --run \
  src/test/components/GoogleSignInButton.test.tsx
```

这里不继续测试 Google SDK 内部的弹窗、账号选择或 Token 生成，只验证 UUcars 对后端失败的处理。

#### 12.5 测试 LoginPage 如何处理 Google 登录结果

前三个测试已经确认 `GoogleSignInButton` 能够调用后端，并把 `LoginResponse` 交给页面。

现在继续验证页面收到结果后的处理：

```
LoginPage 收到 LoginResponse
→ setAuth(user, token)
→ 跳转到登录后的页面
```

这里测试的是 `LoginPage`，不需要再次测试真实的 `GoogleSignInButton`。因此把它替换成一个普通按钮。点击按钮时，直接向 `LoginPage` 提供模拟的 `LoginResponse`。

创建 `GoogleSignInButton`的 Mock 组件：

```ts
// 当前测试只关心 LoginPage 收到登录结果后如何处理。
// 因此用普通按钮代替真实的 GoogleSignInButton。
vi.mock("@/components/GoogleSignInButton", () => ({
  default: ({
    onAuthenticated,
  }: {
    onAuthenticated: (result: LoginResponse) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        // 点击按钮时，模拟 GoogleSignInButton
        // 已经取得后端返回的 UUcars 登录结果。
        onAuthenticated({
          token: "google-uucars-token",
          expiresAt: "2026-09-03T12:00:00Z",
          user: {
            id: 2,
            username: "Google User",
            email: "google-user@gmail.com",
            role: "User",
            createdAt: "2026-09-03T10:00:00Z",
          },
        })
      }
    >
      Mock Google sign in
    </button>
  ),
}));
```

这个 Mock 不会调用 `authApi.googleLogin()`。

它只模拟前三个测试已经确认的数据流结果：

```
GoogleSignInButton 已经取得 LoginResponse
→ 调用 LoginPage 提供的 onAuthenticated
```

因此，现有的 `authApi` Mock 仍然只需要保留：

```ts
vi.mock("@/api", () => ({
  authApi: {
    login: vi.fn(),
  },
}));
```

添加测试：

```ts
  /* -------------- 测试 4： ------------- */
  // 验证 LoginPage 收到 Google 登录结果后，
  // 会保存用户和 Access Token，并跳转到首页。
  it("Google 登录成功后应该保存状态并跳转", async () => {
    // 1. 渲染 LoginPage。
    // 页面中的 GoogleSignInButton 已经被替换成普通测试按钮。
    renderLoginPage();

    // 2. 用户点击模拟的 Google 登录按钮。
    const user = userEvent.setup();

    await user.click(
      screen.getByRole("button", {
        name: /mock google sign in/i,
      }),
    );

    // 3. 检查 LoginPage 是否把后端返回的
    // User 和 Access Token 保存到认证状态中。
    expect(mockSetAuth).toHaveBeenCalledWith(
      {
        id: 2,
        username: "Google User",
        email: "google-user@gmail.com",
        role: "User",
        createdAt: "2026-09-03T10:00:00Z",
      },
      "google-uucars-token",
    );

    // 4. 当前没有来源页面，并且登录用户不是 Admin，
    // 所以登录成功后应该进入首页。
    expect(mockNavigate).toHaveBeenCalledWith("/", {
      replace: true,
    });
  });
```

这里不需要 `waitFor()`，因为 Mock 按钮调用 `onAuthenticated()` 后，`setAuth()` 和 `navigate()` 都是同步执行的。`await user.click()` 完成后即可检查结果。

运行测试：

```bash
# 单独运行这个测试
npm test -- --run src/test/pages/LoginPage.test.tsx \
  -t "Google 登录成功后应该保存状态并跳转"

# 然后运行 LoginPage 的全部测试
npm test -- --run src/test/pages/LoginPage.test.tsx
```

第四个测试验证的是：

```
Mock GoogleSignInButton 提供 LoginResponse
→ LoginPage 执行 completeAuthentication
→ setAuth(user, token)
→ navigate("/")
```

#### 12.6 运行前端测试

先运行本步骤直接相关的测试：

```bash
cd uucars-web

npm test -- --run \
  src/test/components/GoogleSignInButton.test.tsx \
  src/test/pages/LoginPage.test.tsx
```

相关测试通过后，再运行完整前端测试：

```bash
npm test -- --run
```

#### 12.7 完整项目验证

后端：

```bash
dotnet build
dotnet test
```

前端：

```bash
cd uucars-web

npm run lint
npm run build
npm test -- --run
```

#### 12.8 手动验证真实 Google 流程

自动测试中的 Google 组件是 Mock，因此还需要使用真实测试账号确认：

```
□ Login 和 Register 页面可以打开 Google 账号选择窗口

□ 全新 Google 用户可以登录
  → 创建 User
  → PasswordHash 为 NULL
  → 创建 ExternalLogin

□ 同一个 Google 账号再次登录
  → 使用原来的 User
  → 不创建重复记录

□ 已验证的同邮箱本地账号使用 Google 登录
  → 使用原来的 User
  → 保存 Google 登录关联

□ Google 登录后刷新页面
  → Refresh Token 可以恢复登录状态

□ 原有注册、邮箱验证和密码登录仍然正常
```



### Git 提交

提交并推送：

```bash
git add .
git commit -m "feat: add Google OIDC login"
git push origin feature/v3-google-oidc-login
```

验证后合并回 `develop` 并删除功能分支：

```bash
git checkout develop
git pull --ff-only origin develop

git merge --no-ff feature/v3-google-oidc-login \
  -m "merge: feature/v3-google-oidc-login into develop"

git push origin develop

git branch -d feature/v3-google-oidc-login
git push origin --delete feature/v3-google-oidc-login
```



### Step 72 完成状态

```
概念理解：
□ 理解 GoogleOAuthProvider 的作用
□ 理解 CredentialResponse 中的 credential
□ 理解 ID Token 与 Access Token 的区别
□ 理解后端对 Google ID Token 的验证过程
□ 理解 Google sub 是稳定的第三方身份标识
□ 理解 User 与 ExternalLogin 的一对多关系
□ 理解本地用户可以没有 ExternalLogin 记录
□ 理解 Google-only 用户的 PasswordHash 可以为空
□ 理解三个账户匹配分支
□ 理解 Google 登录成功后仍使用 UUcars 自己的 JWT 会话

后端实现：
□ GoogleAuthSettings
□ IGoogleIdTokenService / GoogleIdTokenService
□ InvalidGoogleIdTokenException
□ ExternalLogin Entity
□ ExternalLoginConfiguration
□ ExternalLogin Migration
□ IExternalLoginRepository
□ EfExternalLoginRepository
□ ExternalLoginService
□ POST /auth/google
□ Google-only 密码登录保护
□ Refresh Token Cookie 复用

前端实现：
□ @react-oauth/google
□ GoogleOAuthProvider
□ GoogleLogin
□ authApi.googleLogin
□ GoogleSignInButton
□ LoginPage Google 登录
□ RegisterPage Google 登录
□ Axios 401 登录请求区分
□ Zustand 登录状态更新

测试：
□ ExternalLoginService 核心分支单元测试
□ Google-only 密码登录测试
□ FakeGoogleIdTokenService
□ Google 登录 API、数据库和 Cookie 集成测试
□ GoogleSignInButton 与 LoginPage 组件测试
□ 后端与前端完整验证
```



## Step 73 · 运行时升级与 CI/CD 完善

### 目标与范围

到 Step 72 为止，UUcars 的主要业务已经完成，并能在本地正常运行和测试：

```text
React Frontend
→ ASP.NET Core API
→ SQL Server / Redis
→ Google OIDC、邮件、R2 等外部服务
```

项目也已经具备 Dockerfile、Docker Compose 和 GitHub Actions，为自动化 CI/CD 提供了基础。

但是，这些工程配置是在不同开发阶段逐步加入的，仍可能存在版本过时、配置缺失或验证范围不一致等问题：

```text
本地后端项目
→ 使用 .NET 9

Docker Image
→ 使用 .NET 9 SDK 和 Runtime

GitHub Actions
→ 使用 .NET 9 构建后端
→ 只执行非 Integration Tests

Frontend
→ 本地有 Lint、Vitest 和 Production Build
→ GitHub Actions 没有独立执行这些检查

Playwright
→ 本地已有真实测试
→ GitHub Actions 中仍然只是占位任务
```

因此，本步骤需要统一升级和完善整个交付流程，避免出现以下脱节：

```text
本地项目已经升级
→ Dockerfile 仍然使用旧 Runtime
→ Docker Build 失败

本地测试全部通过
→ GitHub Runner 没有执行相同测试
→ 问题直到合并后才被发现

应用在本机可以读取 User Secrets
→ Docker 和 GitHub Runner 没有这些配置
→ 换一个运行位置就无法启动
```

完成这些工作后，本地开发、自动化验证和生产部署才能可靠衔接。

本步骤按照同一份代码的真实交付顺序推进，主线如下：

```text
本地运行配置的完善
        ↓
本地构建
        ↓
本地核心测试和完整 E2E
        ↓
构建并启动 Docker 应用
        ↓
GitHub Actions 重现构建和测试
        ↓
GitHub Actions 执行完整 E2E
        ↓
通过 main 发布门禁部署到 Azure
```

这里会反复出现四个词：

```text
运行（Run）
→ 启动应用，让 API 或页面真正提供服务

构建（Build）
→ 检查源码能否被编译和打包
→ 后端生成 DLL 等发布文件
→ 前端生成 dist 静态文件

测试（Test）
→ 使用自动化检查代码行为是否符合预期

部署（Deploy）
→ 把经过验证的 Image 或静态文件放到目标运行平台
```

它们是连续但不同的环节。构建成功只能证明代码能够生成产物，不代表应用一定能够启动；应用能够启动，也不代表所有业务流程都正确；测试通过后，还需要确认相同过程能够在一个全新的环境中重现。

本步骤的目标不是增加新的业务功能，而是回答一个工程问题：

```text
同一份 UUcars 源码
能否从开发电脑开始
经过构建、测试、容器和 GitHub Runner
稳定地到达可以发布的状态？
```



### 1. 准备功能分支

从最新的 `develop` 切出功能分支：

```bash
git status --short --branch
git checkout develop
git pull --ff-only origin develop
git checkout -b feature/v3-runtime-cicd
git push -u origin feature/v3-runtime-cicd
```

检查结果：

```bash
git status --short --branch
```

```text
feature/v3-runtime-cicd
→ 跟踪 origin/feature/v3-runtime-cicd
```



### 2. 梳理项目交付流程

在开始检查和完善配置之前，先完整梳理项目的交付流程。

#### 2.1 明确各运行环境的职责

代码从本地走到 Azure 的过程中涉及四个运行位置：

```text
开发电脑
本地 Docker
GitHub Runner
Azure
```

它们使用同一份源代码，但承担的职责不同。

##### 本地开发

开发电脑是代码变化最先被验证的位置。

后端可以直接运行：

```bash
dotnet run --project UUcars.API
```

前端可以启动 Vite Development Server：

```bash
cd uucars-web
npm run dev
```

本地还会执行：

```text
后端 Restore 和 Build
后端单元测试与集成测试
前端 Lint、组件测试和 Production Build
前后端连接后的 Playwright E2E
```

因此，本地环境首先回答：

```text
当前源码能不能运行？
能不能构建？
已有自动测试能不能通过？
完整用户流程能不能走通？
```

这些问题都确认后，才有必要把应用放进容器。

##### 本地 Docker

本地 Docker 阶段主要处理后端 API。

Dockerfile 会把 API 源码构建成 Image：

```text
API 源码
→ 使用 .NET SDK Image 编译和发布
→ 将发布产物复制到 ASP.NET Core Runtime Image
→ 生成 uucars-api Image
```

Docker Compose 再启动：

```text
SQL Server Container
Redis Container
API Container
```

这一阶段主要回答：

```text
API 能不能被打包成 Image？
Image 能不能脱离开发电脑中的 SDK 运行？
容器内的 API 能不能连接 SQL Server 和 Redis？
API 能不能返回基础响应？
```

本地已经执行过的完整测试不会因为 API 进入容器就全部重复一遍。Docker 阶段验证的是打包和容器运行，不是重新建立一套测试体系。

这里还需要区分两种“测试中使用 Docker”的情况：

```text
Integration Tests 使用 Testcontainers
→ 测试命令仍然在本机或 GitHub Runner 中执行
→ Docker 只负责临时启动测试数据库

Docker Compose 运行 API Image
→ API 自己也进入容器
→ 验证容器化后的应用能否启动
```

虽然两者都需要 Docker，但验证目标不同。

##### GitHub Actions

代码 Push 到 GitHub 后，Workflow 会获得一个新的 GitHub Runner。

Runner 不是开发电脑的远程副本，它不会自动拥有：

```text
本机已经安装的 .NET SDK
本机使用的 Node.js
node_modules
NuGet Restore 结果
User Secrets
本机正在运行的 SQL Server 和 Redis
本地构建出来的 DLL 或 dist
```

因此，GitHub Actions 需要从源码重新开始：

```text
Checkout 源码
→ 准备运行时
→ 恢复依赖
→ 重新构建
→ 重新测试
```

这一步回答：

```text
项目是否只在当前开发电脑上能够运行？
还是任何满足明确条件的全新环境都能重现结果？
```

当然测试还包括： Runner 临时启动 E2E 需要的完整环境，执行已经在本地验证过的 Playwright 流程。

##### Azure 生产部署

Azure 是最终运行应用的位置，但它不是 Step 73 的主要验证环境。

当前后端发布过程是：

```text
GitHub Actions 构建 API Image
→ 推送到 GitHub Container Registry
→ Azure Container Apps 拉取并运行 Image
```

因此，Azure Container Apps 不需要再次安装 .NET SDK，也不会重新编译 API。运行所需的 .NET Runtime 已经包含在 Image 中。

当前前端发布过程是：

```text
GitHub Actions / Static Web Apps Action 构建前端
→ 生成 dist 静态文件
→ Azure Static Web Apps 托管这些文件
```

前端部署完成后只是静态文件，不需要持续运行 Node.js Server。

当前步骤只需要把部署前的构建、测试、配置输入和 Workflow 准备正确。Azure 部署后的检查再后面的步骤中进行。

#### 2.2 检查现有 GitHub Actions Workflows

GitHub Actions 配置位于：

```text
.github/workflows/
```

Step 72 完成时有两个 Workflow：

```text
ci.yml
→ 后端测试、API Image 构建和 Azure Container Apps 部署
→ 还包含一个 E2E 占位 Job

azure-static-web-apps-black-coast-04ba93800.yml
→ 构建并部署 React 前端到 Azure Static Web Apps
```

它们都是 YAML 文件。

YAML 只负责用缩进、键值对和列表保存结构。真正赋予 `on`、`jobs`、`steps`、`uses` 和 `run` 含义的是 GitHub Actions。

一个 Workflow 可以理解为：

```text
Workflow
→ 一个 YAML 文件描述的一整套自动化流程

Job
→ Workflow 中一组相对独立的工作
→ 每个 Job 默认获得自己的 Runner

Step
→ Job 内按顺序执行的一项操作
```

例如：

```yaml
jobs:
  test:
    name: Unit Tests
    runs-on: ubuntu-latest

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Build
        run: dotnet build --no-restore
```

这里：

```text
test
→ 自定义 Job ID
→ GitHub 不会因为它叫 test 就自动执行测试

name
→ GitHub 页面中显示的名称

runs-on
→ Job 使用什么 Runner

steps
→ Job 内按顺序执行的步骤

uses
→ 调用已经封装好的 Action

run
→ 执行 Shell 命令
```

真正决定“执行测试”的是：

```yaml
run: dotnet test
```

而不是 Job ID 或显示名称。

另外几个会在当前项目中用到的字段：

```text

on
→ 什么时候启动整个 Workflow

if
→ 满足什么条件才运行当前 Job 或 Step

needs
→ 当前 Job 需要等待同一 Workflow 中的哪些 Job

with
→ 给 Action 提供参数

env
→ 为 Workflow、Job 或 Step 提供环境变量

permissions
→ 设置 GITHUB_TOKEN 或 OIDC 所需权限

working-directory
→ 指定 run 命令在哪个目录执行
```

现在阅读后端 Workflow 的触发条件：

```yaml
on:
  push:
    branches: ["**"]
  pull_request:
    branches: [main, develop]
```

它表示：

```text
Push 到任意分支
→ 触发 Workflow

向 main 或 develop 发起或更新 Pull Request
→ 触发 Workflow
```

当前项目的实际开发流程主要是：

```text
功能分支提交并 Push
→ 检查 Workflow
→ 本地 merge --no-ff 回 develop
→ Push develop
```

所以 PR 触发已经存在，但不是当前每次开发必须经过的步骤。

接着检查 `ci.yml` 中的四个 Job。

##### `test`：后端构建与测试

```text
Checkout
→ Setup .NET 9
→ Restore
→ Build
→ 只运行非 Integration Tests
```

当前测试命令是：

```yaml
run: dotnet test --no-build --filter "FullyQualifiedName!~Integration"
```

这说明 Integration Tests 仍然只在本地运行，没有进入 CI。

##### `build-and-push`：构建并推送镜像

```yaml
needs: test
if: github.ref == 'refs/heads/main'
```

它只在 `main` 上运行，而且必须等待 `test` 通过。随后它会构建 API Image，并推送到 GHCR。

##### `deploy`：部署 Container App

```yaml
needs: build-and-push
if: github.ref == 'refs/heads/main'
```

它等待 Image 构建成功，再登录 Azure 并更新 Azure Container Apps。

##### `e2e`：端到端测试占位

当前 E2E Job 也只在 `main` 上运行，并且依赖：

```yaml
needs: [test, build-and-push]
```

但是它没有执行：

```bash
npm run e2e
```

实际只执行：

```bash
echo "E2E tests would run against Staging environment here"
```

因此，现在看到 E2E Job 绿色，只能证明占位命令执行成功，不能说明 Playwright 测试通过。

再检查前端 Workflow：

```text
Push 到 main
→ 构建并部署前端

针对 main 的 Pull Request
→ 创建或关闭 Static Web Apps Preview
```

它没有在普通功能分支和 `develop` 上执行前端 Lint、Vitest 和 Production Build。

两个 Workflow 是独立文件：

```text
ci.yml 中的 needs
→ 只能控制 ci.yml 里的 Job

不能直接让 Static Web Apps Workflow
→ 等待 ci.yml 中的 Backend 或 Frontend Job
```

这意味着后面整理发布条件时，必须明确区分：

```text
同一个 Workflow 内能够自动建立的 Job 依赖
项目开发流程约定的合并条件
两个独立 Workflow 的实际执行结果
```

#### 2.3 确定实施顺序

阅读现有文件后，我们当前的配置情况：

| 位置 | 当前状态 | 主要问题 |
| --- | --- | --- |
| 本地后端 | API 与 Tests 使用 `net9.0` | 需要统一升级并重新验证 |
| 本地前端 | 有 Lint、Vitest、Build 和 Playwright | 未明确统一 Node.js 版本，完整流程需要重新验证 |
| Docker | SDK 与 Runtime Image 使用 .NET 9 | 必须在本地升级通过后同步 |
| Backend CI | .NET 9，只运行非 Integration Tests | 与本地测试范围不一致 |
| Frontend CI | 没有独立质量检查 Job | 功能分支和 `develop` 不验证前端 |
| CI E2E | 只执行占位 `echo` | 没有运行真实 Playwright |
| 后端部署 | `main` 构建 Image 并部署 Container Apps | 留到 后面的步骤 观察真实发布结果 |
| 前端部署 | 独立 Workflow 在 `main` 构建并部署 | 与后端 Workflow 没有跨文件 `needs` |

这些问题不能同时修改，因为后面的环境依赖前面已经确认的结果。

因此，后续严格按照下面的顺序推进：

```text
第一阶段：本地

完善本地运行配置
→ 整理 API 启动流程
→ 验证本地 Build
→ 运行单元、集成和前端组件测试
→ 运行本地完整 E2E

第二阶段：Docker

同步已经确认的后端运行时
→ 构建 API Image
→ 配置并启动 Compose
→ 检查容器和基础响应

第三阶段：GitHub Actions

让 Runner 使用本地已经确认的版本和命令
→ 执行 Backend 与 Frontend 核心检查
→ 重现本地已经通过的 E2E
→ 核对交给生产部署流程的输入
```



### 3. 完善本地运行配置

前面已经确定，代码变化首先要在本地完成运行、构建和测试，然后才进入 Docker 和 GitHub Actions。

因此，现在先处理本地环境。这里暂时不修改 Dockerfile 和 Workflow，只确认开发电脑使用的运行时、依赖和配置来源。

当前本地环境的状态是：

```text
Backend
→ UUcars.API 和 UUcars.Tests 使用 .NET 9
→ Microsoft Packages 主要使用 9.x

Frontend
→ 项目依赖已经使用较新的 Vite、TypeScript 和 React
→ package.json 没有声明 Node.js 版本

Local dependencies
→ SQL Server 和 Redis 使用本地开发专用的独立 Containers
→ 不与后面的 Docker Compose 环境共用数据

Configuration
→ appsettings.json 中混合了通用配置和本地开发配置
→ 真实 Secret 保存在 User Secrets
```

本地环境需要先整理清楚，否则后面无法判断 Docker 或 GitHub Actions 中的失败究竟来自代码，还是来自版本和配置差异。

#### 3.1 准备后端运行环境

先检查本机安装的 .NET SDK：

```bash
dotnet --version
dotnet --list-sdks
```

当前本机已经安装：

```text
.NET SDK 10.0.401
```

因此可以先在本地完成 .NET 10 升级，再把已经验证过的版本同步到 Docker 和 GitHub Actions。

##### 更新项目目标框架

API 和测试项目存在项目引用关系：

```text
UUcars.Tests
→ 引用 UUcars.API
```

如果只升级 API，测试项目仍然停留在旧目标框架，后面恢复依赖和运行测试时就可能出现兼容问题。因此两个项目一起修改。

在 `UUcars.API/UUcars.API.csproj` 中修改：

```xml
<TargetFramework>net10.0</TargetFramework>
```

在 `UUcars.Tests/UUcars.Tests.csproj` 中也修改：

```xml
<TargetFramework>net10.0</TargetFramework>
```

##### 更新配套 NuGet Packages

目标框架升级后，ASP.NET Core、EF Core 和测试 Host 相关 Packages 也要使用对应的 10.x 版本。

目标框架已经改变，但并不是把所有 Packages 都直接升级到最新版本。先执行：

```bash
dotnet list package --outdated
```

输出中的三列分别表示：

```text
Requested
→ .csproj 当前直接请求的版本

Resolved
→ NuGet 实际解析并安装的版本

Latest
→ 当前可以取得的最新稳定版本
```

接下来先识别与目标框架直接配套的 Packages，而不是照着 `Latest` 一次升级所有依赖。ASP.NET Core、EF Core、Microsoft Extensions 和测试 Host 属于 .NET 运行时相关依赖，需要从 9.x 同步到 10.x；其他第三方 Packages 暂时保留原版本。

后端项目需要同步的主要 Packages 是：

```text
Microsoft.AspNetCore.Authentication.JwtBearer
Microsoft.AspNetCore.OpenApi
Microsoft.EntityFrameworkCore
Microsoft.EntityFrameworkCore.InMemory
Microsoft.EntityFrameworkCore.SqlServer
Microsoft.EntityFrameworkCore.Tools
Microsoft.Extensions.Caching.StackExchangeRedis
```

测试项目需要同步：

```text
Microsoft.AspNetCore.Authentication.JwtBearer
Microsoft.AspNetCore.Mvc.Testing
Microsoft.EntityFrameworkCore.Design
Microsoft.EntityFrameworkCore.InMemory
```

根据检查结果，手动把两个 `.csproj` 中这些 Package References 更新到当前 .NET 10 的稳定补丁版本 `10.0.12`。修改的是项目声明的版本号，Package 文件本身仍然由后面的 NuGet Restore 自动下载，不需要手动下载。

测试项目中的 `Testcontainers.MsSql` 同时从 `4.11.0` 更新到 `4.14.0`。

这里没有一次性升级所有第三方 Packages。当前只调整与 .NET 目标框架直接相关，或者本次恢复依赖实际需要调整的部分，避免把无关依赖升级混入当前问题。

##### 恢复 NuGet 依赖

修改目标框架和 Packages 后，先执行：

```bash
dotnet restore
```

第一次 Restore 出现 `NU1605`：

```text
Detected package downgrade:
System.IdentityModel.Tokens.Jwt from 8.19.2 to 8.17.0
```

依赖关系是：

```text
Microsoft.AspNetCore.Authentication.JwtBearer 10.0.12
→ Microsoft.IdentityModel.Protocols.OpenIdConnect 8.19.2
→ System.IdentityModel.Tokens.Jwt >= 8.19.2

UUcars.API
→ 直接引用 System.IdentityModel.Tokens.Jwt 8.17.0
```

项目直接引用的 `8.17.0` 低于新认证 Package 要求的 `8.19.2`，NuGet 将这个版本回退视为错误。

因此，在 `UUcars.API.csproj` 中把直接引用改为：

```xml
<PackageReference Include="System.IdentityModel.Tokens.Jwt"
                  Version="8.19.2" />
```

再次执行：

```bash
dotnet restore
```

这次 Restore 可以完成，说明 .NET 10 项目所需的依赖已经能够正确解析。这里只确认依赖恢复，完整编译留到本地 Build 阶段单独验证。

##### 准备本地 SQL Server 和 Redis

本地运行 API 时，应用进程由开发电脑上的 .NET Runtime 执行，但数据库和缓存仍然需要先运行。

项目之前已经为本地开发创建了两个独立 Containers：

```text
uucars-sqlserver
uucars-redis
```

因此，这里直接启动这两个已有 Containers：

```bash
docker start uucars-sqlserver uucars-redis
```

然后检查它们是否正在运行：

```bash
docker ps \
  --filter name=uucars-sqlserver \
  --filter name=uucars-redis
```

API 在开发电脑上运行，因此访问的是 Docker 暴露到本机的端口：

```text
SQL Server
→ localhost:1433

Redis
→ localhost:6379
```

这里不使用 `docker-compose.yml`。本地开发依赖和后面的完整 Docker 环境分别使用不同的 Containers，避免两个运行环境共用数据库、Redis 和持久化数据。

本机运行的 API 通过 `localhost` 访问这两个独立 Containers。`sqlserver:1433` 和 `redis:6379` 是 Docker Compose 内部网络使用的地址，要等后面 API 自己进入 Container 后才会使用。

完成这一步后，本地后端已经具备：

```text
.NET 10 SDK
→ net10.0 API 和 Tests
→ 可以恢复的 NuGet 依赖
→ 可访问的本地 SQL Server 和 Redis
```

但应用启动还需要完整配置，因此下一步继续整理配置来源。

#### 3.2 明确后端配置来源

ASP.NET Core 应用并不是只读取一个 `appsettings.json`。

`Program.cs` 中的：

```csharp
var builder = WebApplication.CreateBuilder(args);
```

除了创建应用 Builder，还会按照默认规则加载多个配置来源。Development 环境中，当前项目主要使用：

```text
appsettings.json
→ appsettings.Development.json
→ User Secrets
→ 环境变量
→ 命令行参数
```

同一个配置 Key 出现在多个来源时，后加载的值覆盖前面的值。

例如：

```text
appsettings.json
JwtSettings:Secret = PLACEHOLDER

User Secrets
JwtSettings:Secret = 本地真实值

应用最终读取
→ User Secrets 中的值
```

##### 确认当前环境名称

本地通过 `dotnet run` 启动 API 时，`UUcars.API/Properties/launchSettings.json` 设置：

```json
"ASPNETCORE_ENVIRONMENT": "Development"
```

因此应用会继续加载：

```text
appsettings.Development.json
Development 环境中的 User Secrets
```

`launchSettings.json` 当前只负责本地启动地址和环境名称，不在里面保存数据库密码、JWT Secret 或第三方服务密钥。

##### 整理基础配置

原来的 `appsettings.json` 同时包含通用配置、本地连接地址和部分占位值，而且没有完整列出 Google 与 Application Insights 配置。

为了先看清楚 API 需要哪些配置，基础文件保留完整的配置结构：

```text
ConnectionStrings
→ SQL Server、Redis

JwtSettings
→ Secret、有效时间、Issuer、Audience

EmailSettings
→ Resend ApiKey、发件人和前端地址

StorageSettings
→ Cloudflare R2 连接信息

GoogleAuth
→ Google Client ID

ApplicationInsights
→ Connection String
```

先整理数据库、Redis 和 JWT：

```json
"ConnectionStrings": {
  "DefaultConnection": "PLACEHOLDER_OVERRIDE_IN_REAL_ENVIRONMENTS",
  "Redis": "PLACEHOLDER_OVERRIDE_IN_REAL_ENVIRONMENTS"
},
"JwtSettings": {
  "Secret": "PLACEHOLDER_OVERRIDE_WITH_USER_SECRETS",
  "ExpiresInMinutes": 60,
  "Issuer": "UUcars",
  "Audience": "UUcarsUsers"
}
```

再补全邮件配置：

```json
"EmailSettings": {
  "ApiKey": "PLACEHOLDER_OVERRIDE_IN_REAL_ENVIRONMENTS",
  "FromName": "UUcars",
  "FromEmail": "PLACEHOLDER_OVERRIDE_IN_REAL_ENVIRONMENTS",
  "BaseUrl": "PLACEHOLDER_OVERRIDE_IN_REAL_ENVIRONMENTS"
}
```

最后补全 R2、Google 和 Application Insights：

```json
"StorageSettings": {
  "AccessKeyId": "PLACEHOLDER_OVERRIDE_WITH_USER_SECRETS",
  "SecretAccessKey": "PLACEHOLDER_OVERRIDE_WITH_USER_SECRETS",
  "AccountId": "PLACEHOLDER_OVERRIDE_WITH_USER_SECRETS",
  "BucketName": "uucars-images",
  "PublicUrl": "PLACEHOLDER_OVERRIDE_WITH_USER_SECRETS"
},
"GoogleAuth": {
  "ClientId": "PLACEHOLDER_OVERRIDE_IN_REAL_ENVIRONMENTS"
},
"ApplicationInsights": {
  "ConnectionString": ""
}
```

这里的 Placeholder 不是可以使用的真实配置。它们只让基础配置文件明确显示每个模块需要哪些 Key；不同运行环境再提供对应的实际值。

`Serilog` 和 `AllowedHosts` 仍然保留在基础配置中，因为它们不是只属于本地开发的值。

##### 整理开发环境配置

本地开发特有、而且不属于 Secret 的值放进 `appsettings.Development.json`：

```json
"ConnectionStrings": {
  "Redis": "localhost:6379"
},
"EmailSettings": {
  "FromEmail": "onboarding@resend.dev",
  "BaseUrl": "http://localhost:5173"
},
"Cors": {
  "AllowedOrigins": [
    "http://localhost:5173",
    "http://localhost:3000"
  ]
}
```

Development 环境原有的详细 Serilog 日志级别继续保留。

这里没有把 SQL Server 连接字符串写进 Development 文件，因为连接字符串包含本地数据库密码，仍然由 User Secrets 提供。

##### 检查 User Secrets

当前 API 项目已经配置 `UserSecretsId`。本地真实值继续保存在项目目录之外，不会提交到 Git。

检查已配置的 Key：

```bash
dotnet user-secrets list --project UUcars.API
```

当前本地运行需要确认这些 Key 已经存在：

```text
ConnectionStrings:DefaultConnection
JwtSettings:Secret
EmailSettings:ApiKey
StorageSettings:AccessKeyId
StorageSettings:SecretAccessKey
StorageSettings:AccountId
StorageSettings:PublicUrl
GoogleAuth:ClientId
```

当前笔记只记录 Key，不记录命令输出中的真实值。

整理后，本地 Development 环境的配置来源可以概括为：

| 配置 | 本地实际来源 |
| --- | --- |
| SQL Server 连接字符串 | User Secrets |
| Redis 地址 | `appsettings.Development.json` |
| JWT 普通参数 | `appsettings.json` |
| JWT Secret | User Secrets |
| Email 发件地址和前端地址 | `appsettings.Development.json` |
| Email ApiKey | User Secrets |
| R2 BucketName | `appsettings.json` |
| R2 账号和访问凭据 | User Secrets |
| Google Client ID | User Secrets |
| Application Insights | 基础配置中的空值，本地不启用 |
| CORS Origins | `appsettings.Development.json` |

环境变量也是 ASP.NET Core 支持的配置来源。例如：

```text
JwtSettings__Secret
```

会映射到：

```text
JwtSettings:Secret
```

双下划线 `__` 用来表示配置层级。但是当前本地业务配置已经通过 Development 文件和 User Secrets 提供，所以不再额外设置一套同名环境变量。

这一小节只确认配置结构和来源。配置是否能让整个 API 正确启动，会在整理启动流程后实际验证。


#### 3.3 准备前端运行环境

后端运行时明确后，再检查前端。

先查看本机版本：

```bash
node --version
npm --version
```

当前使用：

```text
Node.js 24
```

Step 72 的 `package.json` 没有记录 Node.js 要求。本地能够安装依赖，并不能保证后面的全新环境会自动选择同一个版本。

因此，在 `package.json` 中加入：

```json
"engines": {
  "node": "24.x"
}
```

`engines` 用来说明这个项目期望使用的 Node.js 版本。它不会自动替开发电脑切换 Node.js，但 npm 和后面的自动化环境可以根据它检查或选择版本。

##### 恢复前端依赖

项目已经提交 `package-lock.json`，因此使用：

```bash
cd uucars-web
npm ci
```

`npm ci` 严格按照 Lock File 安装依赖，不在安装过程中重新选择一套版本，更适合验证已有项目能否被重复安装。

安装过程中出现的 Deprecation、Install Scripts 和 Audit 信息属于依赖警告，不等于安装失败。先确认 `npm ci` 的退出结果，再使用：

```bash
npm audit
```

第一次检查报告了多项依赖漏洞。这里不能直接执行 `npm audit fix --force`，而是先查看漏洞来自哪些直接依赖和间接依赖。

检查发现 `shadcn` 被保存在 `dependencies` 中，但项目源码没有从这个 Package 导入任何运行时代码。shadcn/ui 的组件已经生成到项目源码中，CLI 本身不需要跟随浏览器应用一起安装，因此删除这个不再需要的运行依赖：

```bash
npm uninstall shadcn
```

以后需要继续生成 shadcn/ui 组件时，可以临时运行：

```bash
npx shadcn@latest add <component-name>
```

移除无用依赖后，再使用非破坏性修复：

```bash
npm audit fix
```

不使用 `--force`，避免为了清除警告直接引入可能包含 Breaking Changes 的主版本升级。

剩余漏洞集中在 Vitest `4.1.10`、`@vitest/coverage-v8` 和间接依赖 `@vitest/mocker`。漏洞范围截至 `4.1.10`，同一主版本已经提供 `4.1.11`，因此不需要跨到 Vitest 5，只更新两个直接依赖：

```bash
npm install -D vitest@4.1.11 @vitest/coverage-v8@4.1.11
```

`@vitest/mocker` 由 Vitest 间接引入，会随 Vitest 一起更新。最终 `package.json` 中保持：

```json
"@vitest/coverage-v8": "^4.1.11",
"vitest": "^4.1.11"
```

依赖调整完成后，再次执行：

```bash
npm audit
```

确认新的依赖树中是否仍然存在需要当前处理的漏洞。

这里只确认前端运行时和依赖能够正确恢复。Lint、组件测试和 Production Build 仍然放在后面的独立阶段运行。

##### 确认 Vite 本地配置

前端代码实际读取两个环境变量：

```text
VITE_API_BASE_URL
→ Axios、Refresh Token 和 SignalR 使用的 API 地址

VITE_GOOGLE_CLIENT_ID
→ Google OAuth Provider 使用的前端 Client ID
```

本地值保存在：

```text
uucars-web/.env.local
```

`.env.local` 已经被 `.gitignore` 排除，不会提交到仓库。

为了让项目明确说明本地启动需要哪些变量，可以提供不含真实值的 `.env.example`：

```dotenv
VITE_API_BASE_URL=http://localhost:5065
VITE_GOOGLE_CLIENT_ID=YOUR_GOOGLE_CLIENT_ID
```

开发者根据示例创建自己的 `.env.local`，再填入实际值。

根目录 `.gitignore` 原本使用 `.env.*` 忽略所有环境文件。为了允许提交这个不含真实值的示例，在该规则后加入：

```gitignore
!uucars-web/.env.example
```

这样 `.env.local` 仍然不会进入 Git，而 `.env.example` 可以作为配置说明提交。

这里要注意，只有以 `VITE_` 开头的变量才会被 Vite 暴露给前端代码。它们最终会进入浏览器能够读取的 JavaScript，因此不能用来保存：

```text
数据库密码
JWT Secret
Resend ApiKey
R2 SecretAccessKey
```

Google Client ID 用来标识 OAuth Client，不是 Google Client Secret，所以可以作为前端构建变量。后端验证 Google ID Token 时使用同一个 Client ID，但本地后端的值来自 User Secrets，两边的配置来源不同。

完成这一步后，本地前端已经明确：

```text
使用 Node.js 24
→ package.json 声明版本要求
→ npm ci 可以恢复依赖
→ .env.local 提供本地公开配置
→ Secret 不进入 Vite 环境变量
```

#### 3.4 验证本地运行配置

最后分别检查后端和前端的准备结果。

后端：

```bash
dotnet --version
dotnet restore
docker ps \
  --filter name=uucars-sqlserver \
  --filter name=uucars-redis
dotnet user-secrets list --project UUcars.API
```

前端：

```bash
cd uucars-web
node --version
npm ci
npm audit
```

本节验证完成后，应该得到：

```text
Backend
→ API 与 Tests 使用 net10.0
→ NuGet 依赖可以恢复
→ SQL Server 和 Redis 可以从本机访问
→ Development 配置与真实 Secret 来源明确

Frontend
→ 使用 Node.js 24
→ npm 依赖可以重复安装
→ 不需要的 shadcn CLI 运行依赖已经移除
→ Vitest 4 使用包含安全修复的补丁版本
→ 本地 Vite 变量来源明确
→ 没有把后端 Secret 暴露给浏览器
```

到这里完成的是本地运行环境准备，还没有证明 API 能够正确完成整个启动过程。下一步从 `Program.cs` 开始，整理配置读取、服务注册和应用启动顺序。

---

### 4. 整理 API 启动流程

第 3 节已经准备好本地运行所需的版本、依赖和配置值。本节继续检查 API 如何按正确顺序使用这些配置。

当前 `Program.cs` 能够运行，却混合了配置读取、框架能力、基础设施、业务服务、数据库初始化和请求管道。先确定项目需要的目标启动顺序，再把现有代码迁移到这个结构中。

设定的目标顺序是：

```text
Bootstrap Logger
→ 创建 Builder 并加载配置
→ 配置正式 Serilog
→ 读取启动必需的配置
→ 注册 ASP.NET Core 框架能力
→ 注册基础设施
→ 注册应用与业务服务
→ Build Application
→ 初始化数据库与后台任务
→ 配置 Middleware
→ 映射 Endpoints
→ Run
```

这个顺序同时体现了两种关系：

```text
注册阶段
→ 先准备配置，再按层次登记依赖
→ 大部分 Add... 调用只登记创建规则，不会立即执行业务

运行阶段
→ 先完成启动时必须执行的初始化
→ 再让 HTTP 请求进入 Middleware 和 Endpoint
```

#### 4.1 检查现有入口顺序

整理前的入口主要存在以下问题：

```text
配置读取
→ 数据库、JWT、Redis 等配置分散在各项注册内部
→ 必需配置缺失时，部分位置不能给出明确错误

服务注册
→ 框架能力、基础设施和业务服务交错排列
→ Email、Storage、Cache 的实现与直接依赖分散注册
→ Redis 在注册阶段立即连接
→ Testing 环境名称在多个位置手写

Build 之后
→ Hangfire 定时任务早于数据库初始化
→ OpenAPI Endpoint 混在 Middleware 中间
→ Rate Limiting 需要用户身份，却位于 Authentication 前面

失败处理
→ catch 记录 Fatal Log 后没有继续抛出异常
```

还要区分三种执行时机：

```text
普通 C# 语句
→ 执行到该行时立即运行

DI Factory
→ 注册阶段只保存创建规则
→ 服务第一次被解析时才执行

Middleware 与 Endpoint
→ 启动时登记到应用
→ HTTP 请求到来后才参与处理
```

本节按目标结构从上到下整理，每完成一个阶段就编译检查，不一次性重写整个入口。

#### 4.2 启动日志并创建 Builder

API 还没有 Builder 时，正式 Serilog 不能读取完整配置和 DI 服务。因此入口最前面的 Bootstrap Logger 保留：

```csharp
Log.Logger = new LoggerConfiguration()
    .WriteTo.Console()
    .CreateBootstrapLogger();
```

它只负责覆盖最早的启动阶段。例如 JSON 配置格式错误导致 Builder 创建失败时，外层 `catch` 仍能通过当前 `Log.Logger` 输出 Fatal Log。

随后进入 `try` 并创建 Builder：

```csharp
var builder = WebApplication.CreateBuilder(args);
```

这一步完成后，ASP.NET Core 已按默认规则加载配置，后面的代码统一从：

```csharp
builder.Configuration
```

读取最终结果，不需要分别读取 `appsettings.json`、Development 配置、User Secrets 或环境变量。

正式 Serilog 的配置回调较长，但它内部只有一个职责：配置应用正式使用的日志系统。新建 `UUcars.API/Extensions/LoggingExtensions.cs`，将这段代码提取为 Host 扩展方法：

```csharp
public static class LoggingExtensions
{
    public static IHostBuilder UseUUcarsSerilog(this IHostBuilder host)
    {
        return host.UseSerilog((context, services, configuration) =>
        {
            configuration
                .ReadFrom.Configuration(context.Configuration)
                .ReadFrom.Services(services)
                .WriteTo.Console()
                .WriteTo.File(
                    "logs/uucars-.log",
                    rollingInterval: RollingInterval.Day,
                    retainedFileCountLimit: 30);

            var applicationInsightsConnectionString =
                context.Configuration["ApplicationInsights:ConnectionString"];

            if (string.IsNullOrWhiteSpace(applicationInsightsConnectionString))
            {
                return;
            }

            var telemetryConfiguration =
                services.GetService<TelemetryConfiguration>();

            if (telemetryConfiguration is null)
            {
                Console.WriteLine(
                    "[WARNING] ApplicationInsights ConnectionString 已配置，" +
                    "但 TelemetryConfiguration 服务未成功注册，AI 日志功能未启用。");
                return;
            }

            configuration.WriteTo.ApplicationInsights(
                telemetryConfiguration,
                new TraceTelemetryConverter());
        });
    }
}
```

回到 `Program.cs`，Builder 创建后只保留：

```csharp
builder.Host.UseUUcarsSerilog();
```

这个扩展方法只负责正式 Serilog 的配置，不包含 Bootstrap Logger，也不负责注册 Application Insights 服务。后面的 `AddApplicationInsightsTelemetry(...)` 仍属于基础设施注册；`UseSerilog` 的回调在 Host Build 时执行，因此能够从最终的 DI 容器读取 `TelemetryConfiguration`。

到这里形成第一段稳定顺序：

```text
Bootstrap Logger
→ CreateBuilder
→ UseUUcarsSerilog
```

#### 4.3 读取启动所需配置

Builder 创建后，先取得多个注册步骤共同依赖或启动时必须存在的配置。这样可以把“读取配置”和“使用配置”分开。

数据库连接字符串是 API 启动的必要条件：

```csharp
var databaseConnectionString = builder.Configuration
    .GetConnectionString("DefaultConnection");

if (string.IsNullOrWhiteSpace(databaseConnectionString))
{
    throw new InvalidOperationException(
        "Connection string 'DefaultConnection' is not configured.");
}
```

这只能证明配置值存在。连接是否有效，要等 Build 后执行 Migration 时验证。

JWT 配置同时供两个不同职责使用：

```text
JWT Bearer Authentication
→ 验证请求携带的 Token

JwtTokenGenerator
→ 登录成功后生成 Token
```

它们必须使用同一组 `Secret`、`Issuer` 和 `Audience`，但不应该因为共享配置就合并成同一个服务。先取得同一个配置节，并登记强类型 Options：

```csharp
var jwtSection = builder.Configuration
    .GetRequiredSection("JwtSettings");

builder.Services.Configure<JwtSettings>(jwtSection);
```

`Configure<JwtSettings>` 只完成配置绑定。真正生成 Token 的 `JwtTokenGenerator` 仍留在后面的应用服务阶段；验证 Token 的 Authentication 则在框架能力阶段注册。

项目自定义的 `Testing` 环境也属于启动约定。新建 `UUcars.API/Configurations/AppEnvironments.cs`：

```csharp
namespace UUcars.API.Configurations;

public static class AppEnvironments
{
    public const string Testing = "Testing";
}
```

然后将原先使用 `"Testing"` 的位置改为 `AppEnvironments.Testing`：

| 文件 | 使用位置 |
| --- | --- |
| `UUcars.Tests/Integration/ApiIntegrationTestFactory.cs` | `builder.UseEnvironment(...)` |
| `UUcars.API/Extensions/HangfireExtensions.cs` | 判断是否跳过真实 Hangfire |
| `UUcars.API/Program.cs` | 判断是否挂载 Hangfire 功能 |

这个常量只统一设置方与判断方使用的名称，不会自动创建配置文件或测试环境。

先检查项目中是否还存在其他手写值：

```bash
grep -R -n --include='*.cs' '"Testing"' UUcars.API UUcars.Tests
```

结果应只保留 `AppEnvironments` 中的定义。

#### 4.4 注册 ASP.NET Core 框架能力

配置来源明确后，先注册承载 HTTP API 所需的框架能力。这一组描述“应用能够怎样接收和处理请求”，不包含具体业务模块：

```csharp
builder.Services.AddControllers();
builder.Services.AddOpenApi();
builder.Services.AddUUcarsCors(builder.Configuration);
builder.Services.AddJwtAuthentication(jwtSection);
builder.Services.AddRateLimiting();
builder.Services.AddSignalR();
builder.Services.AddHttpContextAccessor();
```

其中 Authentication 使用前面取得的 `jwtSection`。修改 `UUcars.API/Extensions/AuthExtensions.cs` 的参数：

```csharp
public static IServiceCollection AddJwtAuthentication(
    this IServiceCollection services,
    IConfigurationSection jwtSection)
```

方法内部直接绑定传入的配置节：

```csharp
var jwtSettings = jwtSection.Get<JwtSettings>()
    ?? throw new InvalidOperationException(
        "JwtSettings is not configured.");
```

后面的 `AddAuthentication`、`AddJwtBearer` 和 SignalR Query Token 处理保持不变。

`AddJwtAuthentication` 在这里登记传入 Token 的验证规则；生成 Token 的 `JwtTokenGenerator` 留到应用服务阶段注册。

完成这一阶段后先编译：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore
```

#### 4.5 注册基础设施

框架能力之后，登记业务服务运行时依赖的数据库、缓存、邮件、存储和后台任务设施。

##### 注册数据库访问

使用 4.3 已检查的连接字符串登记 DbContext：

```csharp
builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseSqlServer(databaseConnectionString));
```

`AddDbContext` 只登记如何创建 `AppDbContext`，不会立即连接数据库，也不会执行 Migration。

##### 注册邮件服务

`ResendEmailService` 直接依赖 `IResend` 和 `IOptions<EmailSettings>`。现有 `AddEmailService` 已负责这些依赖，因此将具体实现也放入同一个扩展方法：

```csharp
services.AddScoped<IEmailService, ResendEmailService>();
```

然后删除 `Program.cs` 中重复的实现注册，只保留：

```csharp
builder.Services.AddEmailService(builder.Configuration);
```

注册服务不会发送邮件。真实网络请求仍在业务代码调用 `IEmailService` 时发生。

##### 注册对象存储

`R2StorageService` 直接依赖 `IAmazonS3` 和 `IOptions<StorageSettings>`。同样在 `AddStorageService` 中补齐：

```csharp
services.AddScoped<IStorageService, R2StorageService>();
```

删除 `Program.cs` 中重复的实现注册，只保留：

```csharp
builder.Services.AddStorageService(builder.Configuration);
```

##### 注册缓存

`RedisCacheService` 需要 `IDistributedCache`、`IConnectionMultiplexer` 和 Logger。整理前的入口使用：

```csharp
ConnectionMultiplexer.Connect(redisConnectionString)
```

作为 `AddSingleton` 的实参。C# 会先计算实参，所以这会在注册阶段立即连接 Redis。

新建 `UUcars.API/Extensions/CacheExtensions.cs`，集中登记缓存的完整依赖链：

```csharp
using StackExchange.Redis;
using UUcars.API.Services.Cache;

namespace UUcars.API.Extensions;

public static class CacheExtensions
{
    public static IServiceCollection AddCacheServices(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        var redisConnectionString = configuration
            .GetConnectionString("Redis");

        if (string.IsNullOrWhiteSpace(redisConnectionString))
        {
            throw new InvalidOperationException(
                "Connection string 'Redis' is not configured.");
        }

        services.AddSingleton<IConnectionMultiplexer>(_ =>
            ConnectionMultiplexer.Connect(redisConnectionString));

        services.AddStackExchangeRedisCache(options =>
        {
            options.Configuration = redisConnectionString;
            options.InstanceName = "uucars:";
        });

        services.AddSingleton<ICacheService, RedisCacheService>();

        return services;
    }
}
```

Factory Lambda 保存创建规则，第一次解析 `IConnectionMultiplexer` 时才建立连接。删除原有 Redis 注册块和单独的 `ICacheService` 注册，入口改为：

```csharp
builder.Services.AddCacheServices(builder.Configuration);
```

原来的 `localhost:6379` 回退一并删除。缺少必要配置时应明确失败，不能悄悄连接另一个地址。

##### 注册后台任务

`UserService` 原来直接依赖 Hangfire 的 `IBackgroundJobClient`。这虽然能够把邮件加入队列，但业务代码必须知道 Hangfire 的调用方式，也需要直接指定后台执行的 `IEmailService` 方法。

在 `Services/BackgroundJobs` 中增加项目自己的边界：

```csharp
public interface IBackgroundJobService
{
    void EnqueueEmailVerification(string email, string token);
    void EnqueuePasswordReset(string email, string token);
    void RegisterRecurringJobs();
}
```

接口只表达当前应用需要完成的后台工作，不暴露 Hangfire 的 `Job`、`IBackgroundJobClient` 或 `IRecurringJobManager`。当前实现 `HangfireBackgroundJobService` 再把这些应用操作转换为 Hangfire 调用：

```text
EnqueueEmailVerification
→ Hangfire 调用 IEmailService.SendEmailVerificationAsync

EnqueuePasswordReset
→ Hangfire 调用 IEmailService.SendPasswordResetAsync

RegisterRecurringJobs
→ 通过 IRecurringJobManager 登记 TokenCleanupService
```

`AddHangfireServices` 继续负责 Hangfire Storage、Server 和 Worker，并在最后登记适配器：

```csharp
services.AddScoped<IBackgroundJobService,
    HangfireBackgroundJobService>();
```

入口仍然只需要调用基础设施注册方法：

```csharp
builder.Services.AddHangfireServices(
    builder.Configuration,
    builder.Environment);
```

##### 注册 Application Insights

Application Insights 在当前项目中承担两项相关但不同的工作：

```text
AddApplicationInsightsTelemetry
→ 登记 ASP.NET Core 请求、依赖和 Telemetry 服务

Serilog Application Insights Sink
→ 把 Serilog 日志发送到同一个 Application Insights 资源
```

Serilog Sink 已由 `UseUUcarsSerilog()` 配置。把入口文件中零散的 Telemetry 注册也移入 `LoggingExtensions`：

```csharp
public static IServiceCollection AddUUcarsApplicationInsights(
    this IServiceCollection services,
    IConfiguration configuration)
{
    var connectionString =
        configuration["ApplicationInsights:ConnectionString"];

    services.AddApplicationInsightsTelemetry(options =>
    {
        options.ConnectionString = connectionString;
    });

    return services;
}
```

`Program.cs` 改为：

```csharp
builder.Services.AddSingleton<TimeProvider>(TimeProvider.System);
builder.Services.AddUUcarsApplicationInsights(builder.Configuration);
```

这次整理没有改变 Application Insights 的启用规则。Connection String 为空时不发送远程 Telemetry；配置有效值后，ASP.NET Core Telemetry 和 Serilog Sink 才使用对应资源。

经过整理后，Email、Storage、Cache、Background Jobs 和 Application Insights 都通过各自的扩展方法进入启动流程，`Program.cs` 只保留注册入口。

完成基础设施注册后再次编译：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore
```

#### 4.6 按业务模块注册应用服务

基础设施准备完成后，再登记使用这些设施的应用服务。这里按业务模块排列，每个模块把 Repository 放在 Service 前面，便于看出依赖方向：

```text
User
→ IPasswordHasher<User>
→ IUserRepository
→ JwtTokenGenerator
→ IBackgroundJobService
→ UserService

Car
→ ICarRepository / ICarImageRepository
→ CarService

Favorite
→ IFavoriteRepository
→ FavoriteService

Order
→ IOrderRepository
→ OrderService

其余模块
→ 保持 Repository / Service 的对应关系
```

`JwtTokenGenerator` 此时才注册：

```csharp
builder.Services.AddScoped<JwtTokenGenerator>();
```

它通过 `IOptions<JwtSettings>` 使用 4.3 的绑定结果，并由登录、Refresh Token 和外部登录业务调用。

`UserService` 不再注入 `IBackgroundJobClient` 或仅为后台任务准备的 `IEmailService`。注册、重发验证邮件和忘记密码流程只调用项目自己的接口：

```csharp
_backgroundJobService.EnqueueEmailVerification(email, token);
_backgroundJobService.EnqueuePasswordReset(email, token);
```

`UserService` 决定什么时候需要后台任务；`HangfireBackgroundJobService` 决定如何交给 Hangfire 执行。应用业务与具体后台任务产品由此分开。

`CurrentUserService` 放在应用服务区域：

```csharp
builder.Services.AddScoped<CurrentUserService>();
```

它使用前面框架阶段登记的 `IHttpContextAccessor`，向业务代码提供当前用户信息。

Google 登录模块依次注册 `IGoogleIdTokenService`、`IExternalLoginRepository` 和 `ExternalLoginService`。它们分别负责验证 Google ID Token、访问外部登录关联数据和组织登录业务；`GoogleAuthSettings` 已在前面的配置阶段完成绑定。

完成全部应用服务注册后执行：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore
```

#### 4.7 构建 WebApplication

配置、框架能力、基础设施和应用服务全部登记后，再构建应用：

```csharp
var app = builder.Build();
```

`Build` 会把 `builder.Services` 中的描述组装为应用使用的 Service Provider，并完成 Host 和正式 Serilog 的构建。

Build 成功不表示所有服务都已经创建，也不表示数据库和 Redis 一定可连接。例如 Redis Factory 仍要等第一次解析时执行。此时 HTTP Server 也尚未开始监听。

Build 之后才能通过 `app.Services` 创建 Scope，执行应用启动前必须完成的初始化。

#### 4.8 初始化数据库并注册定时任务

整理前的 Migration 位于 Endpoints 后面，而周期任务登记更早执行。两者都依赖 SQL Server，因此目标顺序应该先确认数据库可用，再登记定时任务。

把现有 Migration 块移动到：

```csharp
var app = builder.Build();
```

之后，保留原有 `MigrateAsync`、五次尝试和三秒等待：

```text
Build
→ 创建启动 Scope
→ 解析 AppDbContext
→ 连接 SQL Server
→ 应用待执行的 Migration
```

启动时还没有 HTTP Request Scope，因此需要主动调用 `app.Services.CreateScope()`。这一步只应用已有 Migration，不修改实体，也不生成新 Migration。

数据库初始化成功后，再登记应用需要的 Recurring Jobs：

```csharp
if (!app.Environment.IsEnvironment(AppEnvironments.Testing))
{
    app.UseBackgroundJobs();
}
```

`UseBackgroundJobs()` 是启动初始化，不是 HTTP Middleware。它从已经构建好的 DI 容器取得 `IBackgroundJobService`，然后登记周期任务：

```csharp
using var scope = app.ApplicationServices.CreateScope();
var backgroundJobService = scope.ServiceProvider
    .GetRequiredService<IBackgroundJobService>();

backgroundJobService.RegisterRecurringJobs();
```

具体的 `IRecurringJobManager.AddOrUpdate(...)` 留在 `HangfireBackgroundJobService` 内部。入口只知道应用需要登记后台任务，不再直接操作 Hangfire 的周期任务 API。

任务登记仍位于数据库初始化之后，也不依赖 Dashboard 先完成配置。

先验证代码结构：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore
```

#### 4.9 配置 Middleware 顺序

启动初始化完成后，开始建立 HTTP 请求管道。Middleware 的顺序以“后面的步骤依赖前面已经准备好的什么”为标准：

```csharp
app.UseMiddleware<GlobalExceptionMiddleware>();
app.UseSecurityHeaders();
app.UseCors(CorsExtensions.PolicyName);
app.UseAuthentication();
app.UseRateLimiter();
app.UseAuthorization();
```

对应关系是：

```text
Global Exception
→ 捕获后续管道抛出的未处理异常

Security Headers
→ 为后续响应补充安全响应头

CORS
→ 先处理浏览器跨域与 Preflight 请求

Authentication
→ 验证 JWT 并建立 HttpContext.User

Rate Limiting
→ 已登录请求按用户分区，匿名请求按 IP 分区

Authorization
→ 使用已经建立的身份检查 Endpoint 权限
```

当前 Rate Limiting 的 Browse 和 Write 策略会读取 `HttpContext.User`，所以必须先执行 Authentication。这里只调整顺序，不修改限流额度、Token 验证规则或授权要求。

Hangfire Dashboard 会处理 `/hangfire` 请求，因此属于请求管道，并放在 Authentication、Rate Limiting 和 Authorization 之后：

```csharp
if (!app.Environment.IsEnvironment(AppEnvironments.Testing))
{
    app.UseHangfireDashboard("/hangfire", new DashboardOptions
    {
        Authorization = app.Environment.IsDevelopment()
            ? new[] { new HangfireLocalDevAuthorizationFilter() }
            : new[] { new HangfireAdminAuthorizationFilter() }
    });
}
```

这与 4.8 的 `UseBackgroundJobs()` 分开后，数据库初始化、后台任务登记和 Dashboard 请求授权各自处于正确阶段。

#### 4.10 映射应用端点并启动主机

请求管道完成后，集中映射应用可以匹配的 Endpoints。

开发环境下的 API 文档属于 Endpoint，不是 Middleware：

```csharp
if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
    app.MapScalarApiReference(options =>
        options
            .WithTitle("UUcars API Documentation")
            .WithTheme(ScalarTheme.Moon));
}
```

随后映射业务 API 与 SignalR Hub：

```csharp
app.MapControllers();
app.MapHub<NotificationHub>("/hubs/notification");
```

所有启动准备完成后才执行：

```csharp
app.Run();
```

执行到这里，Host 开始运行 HTTP Server 和后台服务，并等待应用停止。

最后修正失败退出状态：

```csharp
catch (Exception ex)
{
    Log.Fatal(ex, "Application terminated unexpectedly during startup");
    throw;
}
finally
{
    Log.CloseAndFlush();
}
```

`throw;` 让启动失败返回非零状态；`Log.CloseAndFlush()` 在进程结束前刷新并关闭当前 Serilog Logger。早期失败时它可能仍是 Bootstrap Logger，正式日志建立后则是正式 Logger。

文件末尾的 `public partial class Program` 保留，`WebApplicationFactory<Program>` 需要通过它建立集成测试 Host。

#### 4.11 验证完整启动链路

先确认第 3 节准备的独立开发容器仍在运行：

```bash
docker ps --filter name=uucars-sqlserver --filter name=uucars-redis
```

构建并使用现有 `http` Profile 启动 API：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore
dotnet run --project UUcars.API --no-build --launch-profile http
```

启动日志应确认：

```text
Hosting environment: Development
Starting Hangfire Server
Now listening on: http://localhost:5065
```

Migration 当前没有单独输出成功日志；启动过程没有在 Migration 阶段抛出异常，并最终进入监听状态，就说明该启动初始化已经完成。

另开终端请求开发环境的 OpenAPI Endpoint：

```bash
curl -i http://localhost:5065/openapi/v1.json
```

返回 `200 OK` 和 OpenAPI JSON，说明 Host 已监听端口，请求能够经过 Middleware 并匹配 Endpoint。

OpenAPI 不会解析车辆业务和缓存依赖，再请求公开车辆列表：

```bash
curl -i "http://localhost:5065/cars?page=1&pageSize=20"
```

这个请求会进入 `CarsController` 与 `CarService`，并解析 Cache 和 Database 依赖。结合日志中的 `Cache MISS`、EF Core SQL 查询和最终的 `200 OK`，可以确认本地 Redis、SQL Server 与公开读取链路能够协同工作。

这只是启动后的 Smoke Check，用于验证本节整理的配置与启动顺序。完整构建、自动测试和 E2E 分别在后续小节继续验证。使用 `Ctrl+C` 停止 API 后，本节完成。

### 5. 验证本地构建

前两节完成了本地运行环境和 API 启动流程整理，但“代码看起来正确”并不等于“项目能够生成可运行产物”。

现在分别构建后端和前端：

```text
Backend Build
→ 编译 API 与 Tests
→ 生成 .NET Assemblies 和运行配置

Frontend Build
→ TypeScript 类型检查
→ Vite 打包浏览器资源
→ 生成 dist 静态文件
```

这一节只处理构建阶段发现的问题。业务行为是否正确，留给下一节的自动测试验证。

#### 5.1 构建后端项目

第 3 节已经完成 NuGet Restore，因此从仓库根目录执行：

```bash
dotnet build --no-restore
```

仓库根目录存在 `UUcars.sln`，所以这条命令会构建 Solution 中的两个项目：

```text
UUcars.API
UUcars.Tests
```

`--no-restore` 表示使用前面已经恢复的依赖，不在 Build 阶段再次执行 Restore。这样如果构建失败，可以先把问题定位在编译，而不是依赖下载。

##### 检查后端构建流程

后端 Build 会依次检查：

```text
.NET 10 SDK 能否识别两个项目
→ API 与 Tests 的 Package References 是否兼容
→ C# 代码是否能够编译
→ Tests 是否能够引用 API
→ Nullable 和其他编译检查是否通过
```

默认构建配置是 `Debug`。成功后，主要产物位于：

```text
UUcars.API/bin/Debug/net10.0/
UUcars.Tests/bin/Debug/net10.0/
```

其中：

```text
UUcars.API.dll
→ 编译后的 API 程序集

UUcars.API.runtimeconfig.json
→ 应用运行所需的 .NET Runtime 信息

UUcars.API.deps.json
→ 应用依赖关系

UUcars.Tests.dll
→ 后面由 Test Runner 加载的测试程序集
```

`bin` 和 `obj` 都是可以重新生成的本地产物，已经被 `.gitignore` 排除，不提交到 Git。

项目以前使用过 `net9.0`，所以目录中可能仍然存在旧的：

```text
bin/Debug/net9.0/
```

这不代表当前项目仍然构建到 .NET 9。判断本次结果时，要查看当前 `TargetFramework` 对应的 `net10.0` 目录和本次 Build 日志。

##### 修正 Nullable 警告

第一次 Build 成功，但测试项目出现：

```text
warning CS8602: Dereference of a possibly null reference
```

位置在：

```text
UUcars.Tests/Services/UserServiceTests.cs
→ RegisterAsync_ShouldNotStorePasswordAsPlainText
```

这个测试从 Repository 重新读取刚注册的用户，然后检查数据库中保存的内容不是明文密码。原来的断言是：

```csharp
var stored = await repo.GetByEmailAsync("test@example.com");
Assert.NotNull(stored);
Assert.NotEqual("Test@123456", stored.PasswordHash);
Assert.True(stored.PasswordHash.Length > 20);
```

`Assert.NotNull(stored)` 只证明用户对象不为空，并没有证明它的 `PasswordHash` 属性不为空。因此编译器在下面这行发现了风险：

```csharp
stored.PasswordHash.Length
```

`User.PasswordHash` 现在允许为空，因为只使用 Google 登录的用户没有本地密码。虽然这个测试走的是本地注册，开发者知道它应该生成密码哈希，但编译器只能根据属性类型判断，因此仍然认为 `PasswordHash` 可能为空。

这个测试本来就需要验证“本地注册会生成密码哈希”，因此在检查密码内容和长度之前，先增加对 `stored.PasswordHash` 的非空断言。

把原来的断言部分修改为：

```csharp
var stored = await repo.GetByEmailAsync("test@example.com");
Assert.NotNull(stored);

// 本地注册必须生成密码哈希；只有第三方登录用户的 PasswordHash 才可以为空。
Assert.NotNull(stored.PasswordHash);
Assert.NotEqual("Test@123456", stored.PasswordHash);
Assert.True(stored.PasswordHash.Length > 20);
```

关键修改是新增这一行：

```csharp
Assert.NotNull(stored.PasswordHash);
```

执行到后面的断言时，编译器已经知道 `PasswordHash` 不是 `null`，因此可以安全访问它的内容和 `Length`。

这里没有使用：

```csharp
stored.PasswordHash!.Length
```

`!` 只是要求编译器忽略风险，并没有验证运行时的实际值。`Assert.NotNull` 不仅消除 Nullable 警告，也表达了这个测试真正要求的业务结果：

```text
Google-only user
→ PasswordHash 可以为空

Local registration user
→ PasswordHash 必须存在
```

再次执行：

```bash
dotnet build --no-restore
```

后端 Solution 可以使用 .NET 10 完成构建，并且这个 Nullable 警告不再出现。

检查本次生成的产物：

```bash
ls -la UUcars.API/bin/Debug/net10.0
ls -la UUcars.Tests/bin/Debug/net10.0
```

至少应该看到：

```text
UUcars.API.dll
UUcars.API.deps.json
UUcars.API.runtimeconfig.json
UUcars.Tests.dll
```

这些文件已经证明 API 与 Tests 可以生成当前 `net10.0` 的开发阶段程序集，不需要手动复制或提交。

这里没有执行 `dotnet publish`。Build 用来验证源码和生成开发阶段程序集；API Image 所需的 Publish 会在 Dockerfile 的构建阶段执行。

#### 5.2 构建前端生产版本

后端 Build 通过后，继续验证前端能否生成浏览器实际加载的 Production Bundle。进入前端目录：

```bash
cd uucars-web
```

`package.json` 中的 Build Script 是：

```json
"build": "tsc -b && vite build"
```

它包含两个连续阶段。

##### 执行 TypeScript 编译

```text
tsc -b
→ 按 tsconfig references 检查前端代码和 Vite 配置
→ 出现 TypeScript Error 时停止
```

这里的 `-b` 是 TypeScript Build Mode。项目根 `tsconfig.json` 引用了：

```text
tsconfig.app.json
→ React 应用代码

tsconfig.node.json
→ Vite 等 Node.js 配置代码
```

只有 TypeScript 检查通过，才会继续执行 Vite。

##### 执行 Vite 生产构建

```text
vite build
→ 读取 Production Mode 的 Vite 配置
→ 处理 React、CSS、图片和其他静态资源
→ 压缩并生成带 Hash 的文件名
→ 输出到 dist
```

Build 时读取的 `VITE_` 变量会被写入生成的 JavaScript，而不是在浏览器打开页面时再从 `.env` 文件读取。因此，执行 Build 前先确认当前 Production Mode 的配置输入。

当前前端使用：

```text
VITE_API_BASE_URL
VITE_GOOGLE_CLIENT_ID
```

本地执行 Production Build 时：

```text
VITE_API_BASE_URL
→ 来自 .env.production

VITE_GOOGLE_CLIENT_ID
→ 当前本地由 .env.local 提供
```

因此，本地构建只能证明当前开发电脑具备这些值。换到新的构建环境时，也必须在 Build 前提供相同的 Key。

这些变量会进入浏览器 Bundle，所以只能保存可以公开的前端配置。修改它们后必须重新执行 Build，已有 `dist` 不会自动变化。

确认 Build Script 与配置输入后执行：

```bash
npm run build
```

##### 修正 Vite 配置兼容性

第一次执行 Build 时出现：

```text
Your Vite config uses features that are unsupported by
configLoader: 'native'

__dirname (vite.config.ts)
Use import.meta.dirname instead
```

当前前端是 ESM 项目：

```json
"type": "module"
```

原来的 `vite.config.ts` 使用 CommonJS 的 `__dirname`：

```ts
import path from "path";

alias: {
  "@": path.resolve(__dirname, "./src"),
}
```

Node.js 24 和当前 Vite 可以直接使用 ESM 的 `import.meta.dirname`，因此修改为：

```ts
import path from "node:path";

alias: {
  "@": path.resolve(import.meta.dirname, "./src"),
}
```

这里没有通过设置 `VITE_CONFIG_NATIVE_IGNORE_WARNING=true` 隐藏警告，而是把配置改为当前模块系统支持的写法。

再次执行：

```bash
npm run build
```

Vite 配置兼容警告消失，前端能够继续生成 `dist`。构建过程中仍会报告：

```text
Some chunks are larger than 500 kB after minification
```

当前主要 JavaScript 文件大约是：

```text
1,230 kB minified
366 kB gzip
```

这个警告不表示构建失败，也不应该通过提高 `chunkSizeWarningLimit` 隐藏。当前先记录实际大小，Bundle 拆分需要结合后续测量单独处理，不在本节改变前端加载结构。

#### 5.3 检查前端构建产物

Build Command 返回成功后，继续检查 Vite 实际写入 `dist` 的文件：

```bash
find dist -maxdepth 2 -type f
```

主要结构应该包括：

```text
dist/index.html
dist/assets/*.js
dist/assets/*.css
dist/assets/*.{jpg,svg}
dist/staticwebapp.config.json
```

资源文件名中的 Hash 用于缓存失效。源码变化后文件内容和 Hash 会变化，浏览器就会请求新的文件，而不是继续使用旧缓存。

##### 统一 staticwebapp.config.json 的来源

检查构建产物时发现仓库存在两个源文件：

```text
uucars-web/staticwebapp.config.json
uucars-web/public/staticwebapp.config.json
```

两份内容并不一致，但 `dist/staticwebapp.config.json` 只来自 `public` 目录。原因是 Vite 对这两个位置的处理不同：

```text
public 目录中的文件
→ Build 时原样复制到 dist 根目录

项目根目录中的普通 JSON 文件
→ 不会自动进入 dist
```

因此，保留 `public/staticwebapp.config.json` 作为唯一来源，并把完整配置写入该文件：

```json
{
  "navigationFallback": {
    "rewrite": "/index.html",
    "exclude": [
      "/assets/*",
      "/*.{css,js,ico,png,jpg,svg}"
    ]
  }
}
```

删除没有进入构建产物的重复文件：

```text
uucars-web/staticwebapp.config.json
```

重新构建并检查复制结果：

```bash
npm run build
cat dist/staticwebapp.config.json
```

此时 `dist` 中的配置应与 `public/staticwebapp.config.json` 一致。

Navigation Fallback 让静态托管服务在用户直接访问 React Router 路由时返回 `index.html`，再由前端 Router 处理 URL。`exclude` 防止真实的 JavaScript、CSS 和图片请求被改写成页面入口。这里只确认配置来源和构建结果；实际托管行为要在对应部署环境中验证。

#### 5.4 预览前端生产版本

`npm run dev` 使用源码启动 Development Server，不能证明 `dist` 能够被加载。

使用：

```bash
npm run preview
```

Vite 默认在下面的地址提供 `dist`：

```text
http://localhost:4173
```

打开页面，确认：

```text
index.html 能够加载
→ JavaScript 和 CSS 资源没有 404
→ React 应用能够初始化
→ 浏览器请求使用 Build 时写入的 VITE_API_BASE_URL
```

当前 Production Build 的 API 地址来自 `.env.production`，所以 Preview 不会因为本地 API 正在运行就自动改用 `localhost:5065`。本节只核对构建产物使用了预期地址，不把 Preview 当作本地前后端联调。

也可以先检查首页响应：

```bash
curl -I http://localhost:4173
```

`vite preview` 不会读取 `staticwebapp.config.json` 的托管规则。这里验证的是 Vite 生成的浏览器 Bundle 能否运行；本节对静态配置的验证只确认它已经正确进入 `dist`。

#### 5.5 确认本地构建结果

完成后端 Build、前端 Production Build、产物检查与 Preview 后，本地构建结果可以汇总为：

```text
Backend
→ API 和 Tests 生成 net10.0 Assemblies
→ 实际 Nullable 警告已经按业务要求修正

Frontend
→ TypeScript Build 通过
→ Vite Production Build 通过
→ ESM 配置警告已修正
→ dist 包含页面资源和唯一的 staticwebapp.config.json
→ Production Preview 可以加载应用

Known result
→ JavaScript Bundle 较大，但不阻止当前构建
```

这一步只证明项目能够生成并加载构建产物，不能证明登录、数据库操作和页面交互都正确。下一步继续运行后端与前端自动测试。

---

### 6. 运行本地核心测试

前一节已经证明前后端代码能够生成构建产物。现在继续回答另一个问题：

```text
代码可以编译
≠
业务行为仍然正确
```

当前项目在进入完整浏览器 E2E 之前，先完成四项本地检查：

```text
Backend Unit Tests
→ 直接测试 Service 业务规则
→ Repository 和外部依赖使用 Fake

Backend Integration Tests
→ 通过 HTTP 调用真实 API Pipeline
→ 使用真实 SQL Server Testcontainer

Frontend ESLint
→ 检查静态代码、React Hooks 和 Fast Refresh 规则

Frontend Component Tests
→ 在 jsdom 中渲染组件和页面
→ API、Router 和 Store 使用 Mock
```

这些检查验证的范围不同，因此按从快到慢、从独立模块到组合链路的顺序执行：

```text
Backend Unit Tests
→ Backend Integration Tests
→ Frontend ESLint
→ Frontend Component Tests
```

Playwright 需要同时启动真实前端、API 和浏览器，留到下一节处理。

#### 6.1 运行后端单元测试

后端测试项目中，`Services` 目录主要保存单元测试：

```text
UserServiceTests
CarServiceTests
OrderServiceTests
AdminCarServiceTests
AdminStatsServiceTests
ExternalLoginServiceTests
```

这些测试直接创建 Service，并注入 Fake Repository、Fake Cache、Fake Storage 或 Fake Notification Service。

`UserServiceTests` 注入 `FakeBackgroundJobService`，验证业务是否请求了邮箱验证或密码重置任务，不需要引用 Hangfire 的测试类型。

例如：

```text
ExternalLoginServiceTests
→ 不启动 API Server
→ 不请求 Google
→ 使用 FakeGoogleIdTokenService 和 Fake Repositories
→ 只验证已有账号关联、新用户创建和冲突等业务分支
```

因此单元测试不需要启动 SQL Server、Redis 或其他第三方服务。

前一节已经完成 Build，可以直接运行编译后的非 Integration Tests：

```bash
dotnet test --no-build \
  --filter 'FullyQualifiedName!~Integration'
```

这里：

```text
--no-build
→ 使用第 5 节生成的测试程序集

FullyQualifiedName!~Integration
→ 排除完整名称中包含 Integration 的测试
→ 当前只运行 Services 等单元测试
```

这一步重点确认两类变化没有破坏现有业务规则。

第一，.NET 10 和 Package 升级没有改变现有 Service 行为。

第二，Google 登录加入后，`PasswordHash` 允许为空，但本地密码登录规则仍然正确：

```text
本地注册用户
→ 必须生成 PasswordHash

Google-only 用户
→ 没有 PasswordHash
→ 不能使用密码登录
```

本次实际运行结果为：

```text
Passed: 53
Failed: 0
```

这个结果说明独立业务类在运行时与依赖升级后仍然符合现有规则，但没有验证 Controller、Middleware、DI、EF Core 和真实数据库。下一步需要把这些部分组合起来测试。

#### 6.2 整理集成测试运行边界

单元测试只创建独立 Service，不能证明应用启动后，Controller、Middleware、Service、Repository 和数据库能够正确组合。因此，集成测试继续验证下面这条核心链路：

```text
HTTP Request
→ ASP.NET Core Middleware
→ Controller
→ Service
→ Repository
→ EF Core
→ SQL Server
```

这里不需要同时验证所有外部平台。当前集成测试的边界统一为：

```text
UUcars 核心链路
→ 使用真实应用代码

SQL Server
→ 使用 Testcontainers 创建的真实临时数据库

核心链路之外的外部依赖
→ 不连接真实平台
→ 在依赖注入容器中替换为 Fake
```

这样可以验证应用内部各层是否真正连通，又不会在测试期间连接 Redis、Google、Resend、Cloudflare R2 或启动 Hangfire Worker。

集成测试目录中的文件按单向关系协作：

```text
IntegrationCollection.cs
→ 声明整组测试共享 ApiIntegrationTestFactory

CoreFlowIntegrationTests.cs
→ 保存测试步骤和断言
→ 继承 IntegrationTestBase

IntegrationTestBase.cs
→ 管理每个测试共用的 HttpClient、数据生命周期和辅助方法
→ 使用 ApiIntegrationTestFactory

ApiIntegrationTestFactory.cs
→ 管理整套 API 测试环境
→ 启动 SQL Server Testcontainer
→ 根据 Program 创建 Testing API Host
→ 替换测试环境中的依赖
```

依赖方向可以简化为：

```text
CoreFlowIntegrationTests
→ IntegrationTestBase
→ ApiIntegrationTestFactory
→ Program + SQL Server Testcontainer
```

测试用例只描述业务行为；公共测试流程由 Base Class 提供；整套运行环境由 Factory 统一建立。各文件按单向依赖分工，测试初始化逻辑只保留一份。

##### 共享 API 测试环境

`IntegrationCollection` 告诉 xUnit，所有 `[Collection("Integration")]` 测试类共享同一个 `ApiIntegrationTestFactory`：

```csharp
[CollectionDefinition("Integration")]
public class IntegrationCollection
    : ICollectionFixture<ApiIntegrationTestFactory>
{
}
```

这里没有手写 `Start()` 入口。运行 `dotnet test` 后，xUnit 会发现带有 `[Fact]` 的测试，并根据 `[Collection("Integration")]` 创建对应的 Collection Fixture。

Factory 实现了 `IAsyncLifetime`，所以 xUnit 创建它以后会自动调用 `InitializeAsync()`：

```csharp
public async Task InitializeAsync()
{
    await _sqlContainer.StartAsync();
}
```

Testcontainers 随后通过本机 Docker Engine 创建临时 SQL Server Container。整个 Integration Collection 共用这一套数据库环境，不会为每个 Test Method 重新启动 Container。

所有 Integration Tests 完成后，xUnit 自动调用 Factory 的 `DisposeAsync()`，停止临时 SQL Server：

```csharp
public new async Task DisposeAsync()
{
    await _sqlContainer.StopAsync();
}
```

SQL Server Container 和 Testing API Host 都属于同一套集成测试环境。Factory 需要把 Container 生成的动态连接字符串注入 Test Host，因此由同一个 Factory 统一管理二者的生命周期。

##### 创建测试 API 主机

`ApiIntegrationTestFactory` 继承 `WebApplicationFactory<Program>`。它不是另一套应用入口，而是以真实 `Program.cs` 为基础创建专供测试使用的 Host：

```csharp
public class ApiIntegrationTestFactory
    : WebApplicationFactory<Program>, IAsyncLifetime
{
    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment(AppEnvironments.Testing);

        builder.ConfigureServices(services =>
        {
            ConfigureTestDatabase(services);
            ReplaceExternalServices(services);
            ConfigureTestRateLimiting(services);
        });
    }
}
```

Factory 首先把 Host 环境设置为项目统一定义的 `Testing`：

```csharp
builder.UseEnvironment(AppEnvironments.Testing);
```

`Program.cs` 据此跳过不属于当前核心链路的 Hangfire Server、Worker、Recurring Jobs 和 Dashboard。`Testing` 不是 ASP.NET Core 的预设名称，因此 Factory 与 `Program.cs` 必须共同使用 `AppEnvironments.Testing`，不能分别手写字符串。

当前没有单独的 `appsettings.Testing.json`。Test Host 仍会先读取基础配置，然后由 Factory 把运行集成测试所需的依赖替换掉。真正动态变化的 SQL Server Connection String 来自 Testcontainer，不需要为它创建固定配置文件。

数据库替换保留真实 EF Core 和 SQL Server 行为，只改变连接目标：

```csharp
services.RemoveAll<DbContextOptions<AppDbContext>>();
services.AddDbContext<AppDbContext>(options =>
    options.UseSqlServer(_sqlContainer.GetConnectionString()));
```

核心链路之外的依赖则统一使用测试实现：

```text
IBackgroundJobService
→ FakeBackgroundJobService

ICacheService
→ FakeCacheService

IGoogleIdTokenService
→ FakeGoogleIdTokenService

IEmailService
→ FakeEmailService

IStorageService
→ FakeStorageService
```

这些 Fake 保留应用需要的接口，使 DI 和业务流程可以继续运行，但不会连接真实外部平台。Rate Limiter 不是外部服务，它仍然保留在 Middleware Pipeline 中，只把测试策略改为 `NoLimiter`，避免整组重复请求互相消耗配额。

因此，Factory 建立的是下面这套测试环境：

```text
真实 Program 和依赖注入
→ 真实 Middleware、Controller、Service、Repository、JWT 和 EF Core
→ Testcontainer 中的真实 SQL Server
→ 外部依赖的 Fake 实现
→ 不限制请求次数的测试限流策略
```

##### 统一测试初始化与清理

`IntegrationTestBase` 不负责创建 Container 或重新配置 Host。它接收已经由 xUnit 创建的 Factory，并为每个测试实例创建 `HttpClient`：

```csharp
protected IntegrationTestBase(ApiIntegrationTestFactory factory)
{
    _factory = factory;
    Client = factory.CreateClient();
}
```

`CreateClient()` 会触发 `WebApplicationFactory` 构建 Testing Host。Host 仍然执行真实 `Program.cs`，因此应用启动阶段的 Migration 也会在临时 SQL Server 中完成。

Base Class 同样实现 `IAsyncLifetime`。xUnit 会在每个 Test Method 前后自动调用：

```text
InitializeAsync
→ 确认测试需要的 Admin 账号存在

DisposeAsync
→ 删除本次测试生成的业务数据
→ 释放本次测试使用的 HttpClient
```

Migration 已经由 `Program.cs` 在 Test Host 启动时执行，因此 Base Class 和 Factory 不再重复执行 Migration。Factory 只负责准备 Admin 和清理数据。

Base Class 还提供 `CreateDbContext()`、`RegisterAndLoginAsync()`、JSON 序列化和 Bearer Token 等公共辅助方法。它们隐藏重复的测试准备步骤，但不包含具体 Test Method 的断言。

##### 精简核心业务测试

`CoreFlowIntegrationTests` 继承 Base Class，并通过构造函数把共享 Factory 交给它：

```csharp
[Collection("Integration")]
public class CoreFlowIntegrationTests : IntegrationTestBase
{
    public CoreFlowIntegrationTests(ApiIntegrationTestFactory factory)
        : base(factory)
    {
    }
}
```

具体测试只需要：

```text
通过 Client 发送 HTTP Request
→ 检查 HTTP Response
→ 必要时通过 CreateDbContext 检查数据库结果
```

`CoreFlowIntegrationTests` 不再直接管理 Factory、Container、Host 初始化和数据清理。至此，四个文件的职责保持单向且明确。

先确认整理后的测试项目能够编译：

```bash
dotnet build UUcars.Tests/UUcars.Tests.csproj --no-restore
```

本次 Build 结果为：

```text
Warnings: 0
Errors: 0
```

Build 通过只说明这些类型和引用能够正确组成测试项目。Container、Testing Host 和真实请求链路是否能够运行，还需要下一小节实际执行 Integration Tests。

#### 6.3 运行后端集成测试

集成测试需要 Testcontainers 通过本机 Docker Engine 启动 SQL Server，因此先确认 Docker Desktop 正在运行，再从仓库根目录执行：

```bash
dotnet test UUcars.Tests/UUcars.Tests.csproj --no-build \
  --filter 'FullyQualifiedName~Integration'
```

执行后，各文件不是互相主动调用，而是由 xUnit 和 `WebApplicationFactory` 按生命周期依次触发：

```text
dotnet test 启动 xUnit
→ xUnit 发现 CoreFlowIntegrationTests 中的 [Fact]
→ 根据 [Collection("Integration")] 创建 ApiIntegrationTestFactory
→ 调用 Factory.InitializeAsync()
→ Testcontainers 启动临时 SQL Server
→ xUnit 创建 CoreFlowIntegrationTests
→ Base Class 构造函数调用 Factory.CreateClient()
→ WebApplicationFactory 根据 Program 创建 Testing Host
→ ConfigureWebHost 替换测试数据库和外部依赖
→ Program 启动并对临时数据库执行 Migration
→ xUnit 调用 Base Class.InitializeAsync()
→ 准备 Admin 测试账号
→ 执行具体 [Fact]
```

##### 验证注册与登录请求

以 `RegisterAndLoginAsync()` 为例，它首先使用 Testing Host 的 `HttpClient` 调用真实注册接口：

```text
POST /auth/register
→ Controller 接收请求
→ UserService 执行业务规则
→ EF Core Repository 写入临时 SQL Server
→ Email Confirmation Token 保存到数据库
→ FakeBackgroundJobService 接收应用的后台任务调用
→ 不启动 Hangfire Worker，也不发送真实邮件
```

注册完成后，测试直接从临时数据库读取 Email Confirmation Token：

```csharp
await using var db = CreateDbContext();
var user = await db.Users
    .FirstOrDefaultAsync(user => user.Email == email.ToLower());

var verifyToken = user!.EmailConfirmationToken;
```

然后继续调用真实 API：

```text
GET /auth/verify-email
→ 更新真实数据库状态

POST /auth/login
→ 使用真实 PasswordHasher 检查密码
→ 生成真实 UUcars JWT
```

`RegisterAndLoginAsync()` 返回 Access Token 后，具体测试把它放入 `Authorization` Header，再调用 `/users/me`、车辆、订单或 Admin 接口。请求会经过真实 Authentication Middleware，因此 JWT 的生成、解析和授权都属于当前核心链路。

Google 登录测试使用同一套 Testing Host。区别只是 `FakeGoogleIdTokenService` 提供固定的 Google 身份结果，不向 Google 发送网络请求；后续的账号映射、数据库写入、JWT 和 Cookie 仍然使用真实应用代码。

因此，集成测试保留的是 UUcars 自己需要负责的行为：

```text
Request Pipeline
→ Authentication 与 Authorisation
→ Controller 与 Service 业务流程
→ Repository 与 EF Core
→ SQL Server 数据结果
```

##### 清理测试环境

每个 Test Method 完成后，xUnit 调用 `IntegrationTestBase.DisposeAsync()`。它删除本次创建的车辆、订单、外部登录和普通用户，但保留数据库结构与 Admin 测试账号。下一个测试因此可以复用同一个 Container，又不会继承上一个测试的业务数据。

整组 Integration Tests 完成后，xUnit 再调用 Factory 的 `DisposeAsync()`：

```text
每个测试结束
→ 清理本次业务数据并释放 HttpClient

整组测试结束
→ 停止临时 SQL Server Container
```

这组测试重点覆盖：

```text
注册、邮箱确认和密码登录
Google 登录成功与失败
JWT 认证后的 /users/me
车辆创建和提交审核
Admin 审核、订单和权限
Admin Dashboard 数据
401、403 和 409 等关键状态码
```

本次实际运行结果为：

```text
Passed: 12
Failed: 0
Skipped: 0
```

这个结果说明 .NET 10、Testing Host、真实 JWT、EF Core 10 和临时 SQL Server 组成的 API 核心链路能够工作。它验证的是 UUcars 应用行为，不代表外部平台本身已经通过测试。

#### 6.4 运行前端 ESLint

后端核心测试通过后，进入前端目录：

```bash
cd uucars-web
```

前一节的 `npm run build` 会运行 TypeScript 和 Vite，但不会执行 ESLint。因此先运行：

```bash
npm run lint
```

ESLint 不渲染页面，也不执行组件交互。它检查的是：

```text
ESLint 规则
React Hooks 使用方式
无效或可疑的 TypeScript / JavaScript 写法
```

依赖升级后，ESLint 使用了更新的 React Hooks 和 Fast Refresh 规则。第一次执行时，输出包括：

```text
coverage 目录中的 3 个生成文件 Warning
→ 这些文件不属于项目源码

CarForm 的 incompatible-library Warning
→ React Compiler 跳过自动 Memoization

badge.tsx 和 button.tsx 的 Fast Refresh Error
→ 文件同时导出了 Component 和样式 Variants
```

这些信息分别来自生成文件、现有 UI 组件组织方式和 React Compiler 兼容检查，需要按照它们在项目中的实际作用逐项处理。

##### 排除生成的覆盖率文件

`coverage` 中的 JavaScript 是 Vitest 生成的覆盖率报告，不是项目源码。ESLint 扫描它们时会报告无意义的 `eslint-disable` 警告。

在 `eslint.config.js` 的全局忽略项中同时排除：

```js
globalIgnores(["dist", "coverage"]),
```

这只排除可以重新生成的构建和覆盖率产物，不会跳过 `src` 中的代码。

##### 保留 UI 组件所需导出

`badge.tsx` 和 `button.tsx` 除了导出 React Component，还导出了 `badgeVariants`、`buttonVariants` 等样式配置。新的 Fast Refresh 规则会把这种写法报告为 Error。

这些辅助导出是现有 UI 组件的正常用法，因此不全局关闭规则，只在 UI 组件目录增加范围明确的 Override：

```js
{
  files: ['src/components/ui/**/*.{ts,tsx}'],
  rules: {
    'react-refresh/only-export-components': 'off',
  },
},
```

这样其他页面和业务组件仍然接受 Fast Refresh 检查。

##### 保留现有收藏同步行为

更新后的 React Hooks 规则还会检查 Effect 中同步更新 State 的写法。`CarDetailPage` 当前根据查询结果同步收藏状态，因此会触发：

```text
react-hooks/set-state-in-effect
```

当前版本先保持已经工作的收藏逻辑，不在测试流程整理过程中改写页面状态结构。因此在通用规则中保留现有配置：

```js
rules: {
  "react-hooks/set-state-in-effect": "off",
},
```

这只保持当前规则边界，不表示同步 `setState` 是所有 Effect 的通用写法。页面状态结构需要单独分析，不能为了让本节的 Lint 通过顺带改写功能代码。

##### 确认剩余 ESLint 警告

`CarForm` 使用 React Hook Form 的 `watch()`。React Compiler 规则会报告：

```text
Compilation Skipped: Use of incompatible library
```

这条 Warning 表示 React Compiler 不会自动 Memoize 这一段，不表示表单已经失效，也不会让 ESLint 返回失败。本步骤先保留现有 React Hook Form 实现并记录警告，不为了消除 Warning 重写表单。

修改配置后再次执行：

```bash
npm run lint
```

最终结果应没有 ESLint Error。`CarForm` 的兼容性 Warning 可以保留，因为它说明 React Compiler 跳过这段自动优化，不会阻止现有表单运行。

Lint 通过只能证明代码符合当前静态规则，不能证明页面行为正确，因此继续运行组件测试。

#### 6.5 运行前端组件测试

继续在 `uucars-web` 中执行完整 Vitest Suite：

```bash
npm test -- --run
```

这条命令可以拆成：

```text
npm test
→ 执行 package.json 中的 vitest

--
→ 后面的参数交给 vitest，而不是 npm

--run
→ 执行一次完整测试后退出
→ 不进入本地 Watch Mode
```

当前测试配置使用：

```text
jsdom
→ 提供 document、window 等浏览器 API

src/test/setup.ts
→ 加载 @testing-library/jest-dom

exclude: e2e/**
→ Playwright Tests 不交给 Vitest
```

因此这一步会运行组件和页面测试，但不会运行 Playwright E2E。

##### 修正 LoginPage 测试定位

完整测试运行时，`LoginPage.test.tsx` 出现：

```text
Found multiple elements with the role "button"
and name /sign in/i
```

测试页面中现在有两个按钮：

```text
Sign in
Mock Google sign in
```

原来的查询：

```ts
screen.getByRole("button", {
  name: /sign in/i,
});
```

`/sign in/i` 表示名称中只要包含 `sign in` 就匹配，所以两个按钮都会被找到。Testing Library 不知道测试想点击哪一个，于是主动报错，而不是随机选择。

这些测试要点击的是本地密码登录按钮，因此把 `LoginPage.test.tsx` 中对应的查询改为：

```ts
screen.getByRole("button", {
  name: /^sign in$/i,
});
```

正则中的：

```text
^
→ 从名称开头开始

$
→ 在名称结尾结束
```

所以它只匹配完整名称 `Sign in`，不会匹配 `Mock Google sign in`。

这次修改不改变组件，也不会为了让测试通过删除 Google 登录按钮。问题来自测试选择器已经不能准确表达目标，因此只修正测试定位方式。

修改后重新运行整个 Vitest Suite：

```bash
npm test -- --run
```

完整运行比只运行 `LoginPage.test.tsx` 更适合作为最终结果，因为登录页面变化也可能影响其他组件测试和全局 Mock 配置。

#### 6.6 确认本地核心测试结果

上述检查全部完成后，本节结果可以汇总为：

```text
Backend Unit Tests
→ 业务规则和异常分支
→ 不依赖 Docker 或外部服务

Backend Integration Tests
→ 真实 API、JWT、EF Core 和 SQL Server
→ 核心链路之外的外部依赖统一使用 Fake
→ 需要 Docker 提供 Testcontainer

Frontend Lint
→ 检查静态代码、Hooks 和 Fast Refresh 规则
→ 当前保留一个 React Hook Form 兼容性 Warning

Frontend Vitest
→ 组件渲染、表单、登录页面和前端状态处理
→ 不启动真实后端
```

对应命令是：

```bash
# Backend Unit Tests
dotnet test --no-build \
  --filter 'FullyQualifiedName!~Integration'

# Backend Integration Tests
dotnet test --no-build \
  --filter 'FullyQualifiedName~Integration'

# Frontend
cd uucars-web
npm run lint
npm test -- --run
```

这些检查完成后，可以确认本地的独立业务模块、API 核心组合和前端组件仍然正确。但它们还没有在真实浏览器中同时运行前后端，因此下一步继续执行 Playwright E2E Tests。


---

### 7. 运行本地 E2E 测试

第 6 节已经完成后端单元测试、集成测试和前端组件测试。这些测试分别验证了各个部分，但还没有确认用户在真实浏览器中操作时，请求能否经过前端和 API 完成整条业务流程。

E2E 测试从用户能够接触到的页面开始，由真实浏览器执行输入、点击和页面跳转。操作产生的请求继续经过前端、API 和数据存储，最后再由页面结果确认整条流程是否成立。

五条核心用户流程已经编写在 `uucars-web/e2e/flows.spec.ts` 中，但目前还不具备完整执行条件。本节以这五条流程为载体，先从测试代码推导它们需要的数据库、API、前端和浏览器环境，再按依赖顺序启动各部分，最后由 Playwright 在 Chromium 中逐条验证。

#### 7.1 明确 E2E 运行依赖

当前项目使用 Playwright 执行 E2E 测试。Playwright 负责读取测试配置和测试文件，并在正式执行时控制 Chromium 完成页面操作。

先从前端项目确认测试入口：

```bash
cd uucars-web
npm run e2e -- --list
```

`package.json` 中的 `e2e` Script 对应：

```text
playwright test
```

`--list` 只读取 `playwright.config.ts` 并发现测试，不执行测试，也不启动 Chromium。当前可以识别出五条流程：

```text
1. 用户注册并看到邮箱验证提示
2. 卖家创建车辆并提交审核
3. Admin 审核车辆
4. 买家浏览车辆并下单
5. 卖家查看收到的订单
```

找到测试后，继续读取 `flows.spec.ts` 及其 API Helper，确认每条流程实际经过哪些部分：

```text
测试1：用户注册
→ 浏览器完成注册
→ API 写入用户和邮箱验证 Token
→ 业务代码安排邮箱验证任务

测试2：卖家发布车辆
→ API Helper 创建并验证卖家
→ 浏览器登录、创建车辆并提交审核

测试3：Admin 审核车辆
→ API Helper 准备待审核车辆
→ 浏览器登录 Admin 并完成审核

测试4：买家下单
→ API Helper 准备已发布车辆和买家
→ 浏览器完成购买

测试5：卖家查看订单
→ API Helper 准备卖家、车辆、买家和订单
→ 浏览器确认卖家页面能够显示订单
```

由这五条流程可以确定，E2E 的主要请求链是：

```text
Chromium
→ Vite Frontend
→ ASP.NET Core API

API 运行时需要
→ SQL Server
→ Redis
→ JWT Authentication
```

注册流程会调用 `IBackgroundJobService`，但验证目标只是注册结果，不包括 Hangfire 和 Resend。因此 E2E 环境保留接口调用，但不启动真实后台任务和邮件服务。五条流程没有使用 Google Login 或图片上传，所以不连接 Google 和 Cloudflare R2。SignalR Hub 随 API 一起启动，也不需要单独准备进程。

`playwright.config.ts` 没有配置 `webServer`，所以 Playwright 只负责启动 Chromium，不会替项目启动前端和 API。运行环境需要按依赖顺序准备：

```text
SQL Server / Redis
→ E2E API
→ Vite Frontend
→ Playwright
```

#### 7.2 准备独立的 E2E 数据空间

E2E API 仍然在本机运行，因此继续使用第 3 节准备的两个本地基础设施 Containers，不启动 Docker Compose 环境：

```bash
docker start uucars-sqlserver uucars-redis

docker ps \
  --filter name=uucars-sqlserver \
  --filter name=uucars-redis
```

E2E 可以复用 SQL Server 和 Redis 的运行进程，但不能复用日常 Development 数据：

```text
Development
→ SQL Server Database: UUcarsDB
→ Redis Logical Database: 0

E2E
→ SQL Server Database: UUcarsE2EDB
→ Redis Logical Database: 1
```

`UUcarsE2EDB` 会在 E2E API 第一次启动并执行 Migrations 时创建。确认两个 Containers 正在运行后，下一步为 API 建立独立的 E2E 配置。

#### 7.3 配置独立的 E2E API

Development API 会连接日常数据库并启动 Hangfire，不能直接供 E2E 使用。因此先在 `UUcars.API/Configurations/AppEnvironments.cs` 中增加独立环境名称：

```csharp
public static class AppEnvironments
{
    public const string Testing = "Testing";
    public const string E2E = "E2E";
}
```

再建立 `UUcars.API/appsettings.E2E.json`，保存可以提交的 E2E 公共配置：

```json
{
  "ConnectionStrings": {
    "Redis": "localhost:6379,defaultDatabase=1"
  },
  "Cors": {
    "AllowedOrigins": [
      "http://localhost:5173"
    ]
  }
}
```

`appsettings.E2E.json` 只保存可以提交的公共配置。SQL Server Password 和 JWT Secret 继续保存在本机 User Secrets 中，不写入仓库文件。

Development 和 E2E 使用同一个 API Project，因此可以共用已经存在的 `JwtSettings:Secret`。数据库则需要使用不同的配置 Key：

```text
ConnectionStrings:DefaultConnection
→ Development 使用 UUcarsDB

ConnectionStrings:E2EConnection
→ E2E 使用 UUcarsE2EDB

JwtSettings:Secret
→ Development 和 E2E 共用
```

在仓库根目录一次性保存 E2E 数据库连接：

```bash
dotnet user-secrets set \
  "ConnectionStrings:E2EConnection" \
  "Server=localhost,1433;Database=UUcarsE2EDB;User Id=sa;Password=YourStrongPassw0rd;TrustServerCertificate=True" \
  --project UUcars.API/UUcars.API.csproj
```

User Secrets 默认只在 Development 环境自动加载，因此 `Program.cs` 创建 Builder 后，让本地 E2E 环境显式读取同一份 User Secrets：

```csharp
var builder = WebApplication.CreateBuilder(args);

if (builder.Environment.IsEnvironment(AppEnvironments.E2E))
{
    builder.Configuration.AddUserSecrets<Program>();
}
```

然后根据当前环境选择数据库连接名称：

```csharp
var databaseConnectionName =
    builder.Environment.IsEnvironment(AppEnvironments.E2E)
        ? "E2EConnection"
        : "DefaultConnection";

var databaseConnectionString = builder.Configuration
    .GetConnectionString(databaseConnectionName);

if (string.IsNullOrWhiteSpace(databaseConnectionString))
{
    throw new InvalidOperationException(
        $"Connection string '{databaseConnectionName}' is not configured.");
}
```

这样 Development 继续连接 `UUcarsDB`，E2E 则连接 `UUcarsE2EDB`。两个环境使用相同的配置结构，但不会再通过启动命令临时覆盖同一个 `DefaultConnection`。

第一条用户注册流程最终会由 `UserService` 调用：

```text
IBackgroundJobService.EnqueueEmailVerification(...)
```

当前 E2E 流程只验证注册结果，不验证后台任务执行和邮件投递。因此新增 `E2EBackgroundJobService` 实现同一个接口，但不向外部系统提交任务：

```csharp
public class E2EBackgroundJobService : IBackgroundJobService
{
    public void EnqueueEmailVerification(string email, string token)
    {
    }

    public void EnqueuePasswordReset(string email, string token)
    {
    }

    public void RegisterRecurringJobs()
    {
    }
}
```

`IBackgroundJobService` 由 `AddHangfireServices` 扩展方法统一注册，因此在这里根据运行环境选择实现：

```csharp
public static class HangfireExtensions
{
    public static IServiceCollection AddHangfireServices(this IServiceCollection services, IConfiguration configuration,
        IWebHostEnvironment environment)
    {
        // Testing 环境由 Integration Test Factory 注册 FakeBackgroundJobService。
        if (environment.IsEnvironment(AppEnvironments.Testing))
            return services;

        // E2E 环境使用不提交真实任务的实现。
        if (environment.IsEnvironment(AppEnvironments.E2E))
        {
            services.AddScoped<IBackgroundJobService, E2EBackgroundJobService>();
            return services;
        }

        // ... 后面的配置
    }
}
```

这样既不注册 Hangfire Storage 和 Server，`UserService` 又仍然能够取得 `IBackgroundJobService`。

`Program.cs` 还需要同时停止周期任务登记和 Hangfire Dashboard：

```csharp
var backgroundJobsEnabled =
    !app.Environment.IsEnvironment(AppEnvironments.Testing) &&
    !app.Environment.IsEnvironment(AppEnvironments.E2E);

if (backgroundJobsEnabled)
    app.UseBackgroundJobs();

// Middleware 保持原有顺序

if (backgroundJobsEnabled)
{
    app.UseHangfireDashboard("/hangfire", new DashboardOptions
    {
        Authorization = app.Environment.IsDevelopment()
            ? new[] { new HangfireLocalDevAuthorizationFilter() }
            : new[] { new HangfireAdminAuthorizationFilter() }
    });
}
```

完成这些配置后，E2E API 会使用独立数据空间，同时避开当前流程不验证的真实后台任务。下一步编译并启动这个环境。

#### 7.4 编译并启动 E2E API

第 7.3 节已经准备好 E2E 的公共配置、本机敏感配置和启动分支。现在为这个环境建立固定的本地启动方式，避免每次运行时重新输入环境名称、监听地址和数据库连接字符串。

在 `UUcars.API/Properties/launchSettings.json` 的 `profiles` 中增加 `e2e` Profile：

```json
"e2e": {
  "commandName": "Project",
  "dotnetRunMessages": true,
  "launchBrowser": false,
  "applicationUrl": "http://localhost:5065",
  "environmentVariables": {
    "ASPNETCORE_ENVIRONMENT": "E2E"
  }
}
```

这个 Profile 只保存本地 E2E 的启动信息：

```text
ASPNETCORE_ENVIRONMENT=E2E
→ 加载 appsettings.E2E.json
→ 进入 AppEnvironments.E2E 对应的启动分支

applicationUrl=http://localhost:5065
→ 让 E2E API 固定监听 5065 端口
```

数据库连接和 JWT Secret 不放在 Launch Profile 中。API 启动后会从 User Secrets 读取 `ConnectionStrings:E2EConnection` 和 `JwtSettings:Secret`，再由 `Program.cs` 选择 E2E 数据库连接。

在仓库根目录编译 API：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore
```

启动命令使用 `--no-build`，因此必须先完成这次编译。Build 成功后，在第一个终端使用 `e2e` Profile 启动 API：

```bash
dotnet run --project UUcars.API/UUcars.API.csproj \
  --no-build \
  --launch-profile e2e
```

启动过程使用的配置来源为：

```text
launchSettings.json 的 e2e Profile
→ 环境名称和监听地址

appsettings.E2E.json
→ Redis Database 1 和前端 Origin

本机 User Secrets
→ UUcarsE2EDB 连接字符串和 JWT Secret
```

API 启动时会连接 `UUcarsE2EDB` 并执行现有 Migrations。

启动完成后，从另一个终端检查公开接口：

```bash
curl -i "http://localhost:5065/cars?page=1&pageSize=1"
```

这个请求能够返回响应，说明 API 已开始监听，并且数据库初始化已经完成。然后检查 E2E 环境没有挂载 Hangfire Dashboard：

```bash
curl -I http://localhost:5065/hangfire
```

`/hangfire` 应返回 404，API 日志中也不应出现 Hangfire Server、Worker、Heartbeat 或真实 Resend 请求。满足这些条件后，才能确认当前运行的是独立的 E2E API，再继续启动前端。

#### 7.5 启动前端并准备 Chromium

在第二个终端启动前端，并明确指向第 7.4 节启动的 E2E API：

```bash
cd uucars-web
VITE_API_BASE_URL=http://localhost:5065 npm run dev
```

`VITE_GOOGLE_CLIENT_ID` 继续由本机 `.env.local` 提供。看到 Vite 监听地址后检查前端入口：

```bash
curl -I http://localhost:5173
```

首次在本机运行 Playwright 时，还要安装对应的 Chromium：

```bash
npx playwright install chromium
```

至此，数据库、API、前端和 Chromium 已准备完成，可以从第一条用户流程开始验证。

#### 7.6 验证用户注册流程

先只运行第一条测试：

```bash
npm run e2e -- --grep "测试1：用户注册并收到验证提示"
```

这条测试经过：

```text
Chromium 打开 /register
→ 用户填写并提交表单
→ Frontend 调用 POST /auth/register
→ API 保存用户和邮箱验证 Token
→ E2EBackgroundJobService 接住后台任务调用
→ 页面显示检查邮箱提示
```

邮件投递被 E2E 实现隔离，但注册接口、数据库写入和页面反馈仍然使用真实应用代码。页面显示 `check your email` 后，第一条流程完成。

##### 配置 Playwright Web Servers

当前流程完整执行时，需要手动同时启动前后端服务器，并手动执行测试命令。目的是先分别观察 API、前端和 Playwright 的输出。确认完整链路可以工作后，后面的重复执行不需要继续手动维护三个进程。

Playwright 支持通过 `webServer` 启动多个应用进程。先建立 `uucars-web/e2e/config.ts`，集中保存 E2E 测试使用的两个公开地址：

```ts
export const E2E_API_BASE_URL = "http://localhost:5065";
export const E2E_FRONTEND_BASE_URL = "http://localhost:5173";
```

`playwright.config.ts`、`e2e/helpers/api.ts` 和 `e2e/flows.spec.ts` 都从这里读取 API 地址，避免相同地址分散在多个测试文件中。

然后在 `uucars-web/playwright.config.ts` 中导入地址并增加两个 `webServer`：

```ts
import {
  E2E_API_BASE_URL,
  E2E_FRONTEND_BASE_URL,
} from "./e2e/config";

// 其余配置

use: {
  baseURL: E2E_FRONTEND_BASE_URL,
  screenshot: "only-on-failure",
  trace: "on-first-retry",
},

webServer: [
  {
    name: "E2E API",
    cwd: "..",
    command:
      "dotnet run --project UUcars.API/UUcars.API.csproj --launch-profile e2e",
    url: `${E2E_API_BASE_URL}/cars?page=1&pageSize=1`,
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: {
      signal: "SIGINT",
      timeout: 5_000,
    },
  },
  {
    name: "Vite Frontend",
    command: "npm run dev -- --port 5173 --strictPort",
    url: E2E_FRONTEND_BASE_URL,
    env: {
      VITE_API_BASE_URL: E2E_API_BASE_URL,
    },
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: {
      signal: "SIGINT",
      timeout: 5_000,
    },
  },
],
```

`cwd: ".."` 让 API 命令从仓库根目录执行。API Server 通过第 7.4 节建立的 `e2e` Profile 取得环境名称和监听地址；两个 `url` 是就绪检查，API 和前端能够响应后，Playwright 才启动 Chromium。`reuseExistingServer: false` 防止测试误用已经运行的 Development Server。

完成配置后，先停止前面手动启动的 API 和 Vite，确保 `5065` 和 `5173` 端口空闲，先从仓库根目录重新编译 API：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore
```

然后只需在一个终端运行：

```bash
cd uucars-web
npm run e2e -- --grep "测试1：用户注册并收到验证提示"
```

Playwright 会依次启动 E2E API 和 Vite，等待二者可以访问，再执行浏览器测试；测试结束后自动关闭这两个进程。SQL Server 和 Redis Containers 仍然是整组 E2E 的数据基础设施，需要在运行测试前保持启动。

#### 7.7 验证卖家发布流程

第二条测试需要先准备已经验证邮箱的卖家。API Helper 按顺序调用：

```text
POST /auth/register
→ GET /auth/test-verification-token
→ GET /auth/verify-email
→ POST /auth/login
```

`test-verification-token` 只允许本地 Development 和 E2E 环境访问：

```csharp
if (!_environment.IsDevelopment() &&
    !_environment.IsEnvironment(AppEnvironments.E2E))
{
    return NotFound();
}
```

卖家登录后，测试会通过 `page.goto("/cars/new")` 重新加载页面。Access Token 只保存在 Zustand 内存中，因此浏览器需要通过 Refresh Token Cookie 调用 `/auth/refresh` 恢复登录状态。

E2E 使用本地 HTTP，Cookie 设置需要与 Development 使用相同的本地分支：

```csharp
/// <summary>
/// 把 RefreshToken 写入 HttpOnly Cookie
/// 登录成功和刷新 Token 时共用
/// </summary>
private void SetRefreshTokenCookie(string token, DateTime expiresAt)
{
    var cookieOptions = new CookieOptions
    {
       ...
    };

    // Development 和 E2E 都使用本地 HTTP，因此不能要求 Secure Cookie。
    if (_environment.IsDevelopment() ||
        _environment.IsEnvironment(AppEnvironments.E2E))
    {
        cookieOptions.SameSite = SameSiteMode.Strict;
        cookieOptions.Secure = false;
    }

    Response.Cookies.Append("refreshToken", token, cookieOptions);
}
```

重新编译并启动 E2E API 后，运行第二条测试：

```bash
npm run e2e -- --grep "测试2：卖家发布车辆并提交审核"
```

卖家完成登录、创建车辆和提交审核，并在车辆列表中看到 `Pending` 状态后，第二条流程完成。

#### 7.8 验证 Admin 审核流程

第二条流程结束在车辆待审核状态。第三条测试通过 API Helper 独立准备相同前提，再把验证重点推进到 Admin 审核。

Admin 登录后的真实路由是：

```text
/admin
→ /admin/dashboard

/admin/pending
→ 待审核车辆页面
```

因此测试先等待 Dashboard，再点击 `Pending Review`：

```ts
const loginPage = new LoginPage(page);
await loginPage.loginAndWait(
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  "/admin/dashboard",
);

await page
  .getByRole("link", { name: /pending review/i })
  .click();

await page.waitForURL("/admin/pending");
```

单独运行第三条测试：

```bash
npm run e2e -- --grep "测试3：Admin 审核车辆通过"
```

目标车辆出现在待审核列表中，并在点击 `Approve` 后消失，第三条流程完成。

#### 7.9 验证买家下单流程

第三条流程结束在车辆已发布状态。第四条测试独立准备卖家、已发布车辆和买家，再把验证重点推进到买家下单：

```text
Buyer 在 Browser 中登录
→ 打开车辆详情页
→ 点击 Buy now
→ 确认购买
→ 页面显示下单成功提示
```

单独运行：

```bash
npm run e2e -- --grep "测试4：买家浏览车辆并下单"
```

API Helper 只建立测试前提；浏览车辆、确认购买和创建订单仍然通过真实页面完成。页面显示下单成功提示后，第四条流程完成。

#### 7.10 验证卖家查看订单流程

第四条流程结束在订单已创建状态。第五条测试独立准备卖家、车辆、买家和订单，再确认卖家能否看到交易结果：

```text
Seller 在 Browser 中登录
→ 打开 /profile/sales
→ 页面加载销售订单
→ 显示目标车辆标题
```

单独运行：

```bash
npm run e2e -- --grep "测试5：卖家查看收到的订单"
```

目标车辆标题出现在销售订单页面后，第五条流程完成。

#### 7.11 完成 E2E 全量回归

五条流程单独验证后，还要确认它们在同一个 Suite 中串行执行时不会互相影响。重启 E2E API，清空当前进程中的限流计数，然后执行：

```bash
npm run e2e
```

当前配置使用：

```text
fullyParallel: false
workers: 1
retries: 0
```

五条测试按文件顺序运行，不会并行操作同一个 Admin 账号；请求数量也低于限流阈值，因此不需要关闭限流。

如果执行失败，依次检查 Playwright 终端、失败 Screenshot、HTML Report 和 API Serilog 输出。最终结果以 `npm run e2e` 的真实输出为准。

完整执行结束后，再确认：

```text
API 使用 E2E 环境
→ SQL Server 连接 UUcarsE2EDB
→ Redis 使用 Logical Database 1
→ 没有启动 Hangfire Server、Worker 和 Dashboard
→ 没有调用真实 Resend 邮件投递
```

测试结束后，在 API 和 Vite 终端分别按 `Ctrl+C`。SQL Server 和 Redis 可以继续供本地开发使用；不再需要时执行：

```bash
docker stop uucars-sqlserver uucars-redis
```

完成本节后，本地验证链形成连续过程：

```text
本地运行
→ Backend / Frontend Build
→ Unit / Integration / Component Tests
→ Browser E2E
```

下一节继续使用这份已经在本机验证过的源码构建 Docker Image。

### 8. 构建 Docker 镜像

第 7 节已经确认当前源码能够在本机完成真实用户流程。现在继续使用同一份源码，把后端 API 制作成 Docker Image。

当前生产架构由 Azure Static Web Apps 托管前端，因此不为 React 前端创建镜像。本节只构建后端 API 镜像。

Dockerfile 是 Docker 构建镜像时读取的指令文件。它本身不是镜像，也不会直接启动 API。三者的关系是：

```text
Dockerfile
→ docker build 按顺序执行其中的指令
→ 生成 Docker Image
→ 后续再由 Image 创建并启动 Container
```

Dockerfile 中的指令按从上到下的顺序执行。主要的指令包含：

- `FROM` 确定当前阶段使用的基础镜像
- `WORKDIR` 设置后续命令的工作目录
- `COPY` 把 Build Context 中的文件复制进镜像；Build Context 是 `docker build` 提交给 Docker Builder 的文件范围
- `RUN` 在构建阶段执行命令
- `EXPOSE` 声明镜像预期开放的容器端口
- `ENV` 设置应用运行时使用的环境变量
- `ENTRYPOINT` 则确定容器启动后运行的进程

当前 API 适合使用两阶段构建。第一阶段使用完整的 .NET SDK 恢复依赖并发布项目；第二阶段只保留 ASP.NET Runtime 和 Publish 产物。这样最终镜像不需要包含 SDK、项目源码和测试文件。

结合当前项目目录，Dockerfile 的目标结构是：

```dockerfile
# Build Stage：恢复依赖并生成 Publish 产物
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src

COPY UUcars.API/UUcars.API.csproj UUcars.API/
RUN dotnet restore UUcars.API/UUcars.API.csproj

COPY . .
RUN dotnet publish UUcars.API/UUcars.API.csproj \
    -c Release \
    -o /app/publish \
    --no-restore

# Final Stage：使用较小的 Runtime Image 运行 API
FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS final
WORKDIR /app

RUN mkdir -p /app/logs
COPY --from=build /app/publish .

EXPOSE 8080
ENV ASPNETCORE_HTTP_PORTS=8080
ENTRYPOINT ["dotnet", "UUcars.API.dll"]
```

其中，先复制 `.csproj` 并执行 Restore，再复制其余源码，可以在依赖没有变化时复用 Restore Layer。`COPY --from=build /app/publish .` 是两个阶段之间的连接点，它只把第一阶段生成的 Publish 产物复制到 Final Stage，不带入 SDK 和源码。

`RUN mkdir -p /app/logs` 为当前项目的 Serilog 文件日志准备容器内目录；`EXPOSE 8080` 声明镜像预期使用的容器端口，`ENV ASPNETCORE_HTTP_PORTS=8080` 才让 ASP.NET Core 在容器内监听 `8080`。

`COPY . .` 会读取仓库根目录中的 Build Context，因此还需要由 `.dockerignore` 排除前端、测试产物、本机配置和学习文档，避免无关文件进入构建过程。

有了这份结构基准，接下来先检查仓库中原有的 Dockerfile 是否仍与当前 API 一致，再根据检查结果完成修改和构建：

```text
已经通过本地验证的 API 源码
→ 检查现有 Dockerfile 是否仍与项目版本一致
→ 修正 Docker Build 使用的版本和输入文件
→ 构建 uucars-api:local
→ 检查镜像的 Runtime、启动入口和端口
```

本节只生成并检查镜像。数据库、Redis、运行环境配置和容器网络在第 9 节接入，因此这里不启动 API 服务。

#### 8.1 检查 Dockerfile 运行时版本

第 5 节构建后端时已经确认，当前 API 的目标框架是：

```xml
<TargetFramework>net10.0</TargetFramework>
```

Dockerfile 也必须使用能够构建和运行 `.NET 10` 应用的 Base Image。先在仓库根目录检查项目版本和 Dockerfile：

```bash
grep -nE "TargetFramework|^FROM|dotnet restore|dotnet publish|ENTRYPOINT" \
  UUcars.API/UUcars.API.csproj Dockerfile
```

检查结果会显示 API 已经以 `net10.0` 为目标框架，但 Build Stage 和 Final Stage 的 Base Image 仍然是 `9.0`：

```dockerfile
FROM mcr.microsoft.com/dotnet/sdk:9.0 AS build

# ...

FROM mcr.microsoft.com/dotnet/aspnet:9.0 AS final
```

这说明本机 Build 已经升级，但 Docker Build 仍停留在旧版本。确认问题后，下一步只修改 Dockerfile 和 Docker Build Context，不在这里执行镜像构建。

#### 8.2 更新 Docker 构建版本与输入

先修改仓库根目录的 `Dockerfile`。

Build Stage 负责生成 `net10.0` Publish 产物，因此把 Build Stage 的 Base Image 更新为：

```dockerfile
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
```

Final Stage 负责运行这个产物，也需要使用相同主版本：

```dockerfile
FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS final
```

Dockerfile 中原有的 Restore、Publish、`EXPOSE` 和 `ENTRYPOINT` 保持不变。修改后的关系是：

```text
SDK 10
→ 生成 net10.0 Publish 产物

ASP.NET Runtime 10
→ 运行该产物
```

接着修改仓库根目录的 `.dockerignore`。当前文件已经排除了 Git、测试项目、`bin`、`obj` 和日志，但还没有排除根目录 `.env`、前端项目和学习文档。

增加：

```dockerignore
# 本机环境配置
.env
.env.*

# 不参与 API Publish 的内容
uucars-web/
docs/
```

`Dockerfile` 后面会执行 `COPY . .`，`.dockerignore` 决定哪些文件能够进入 Docker Build Context。这里保留 API 源码和公共 `appsettings` 配置，排除本机敏感配置以及不参与 API Publish 的内容。

数据库密码、JWT Secret、Resend Key 和 R2 Credentials 不写入 Dockerfile，也不复制进镜像。它们将在后面启动容器时作为运行配置提供。

两个文件修改完成后，在终端执行静态检查：

```bash
grep -nE '^FROM' Dockerfile

grep -nE '^\.env|^uucars-web/|^docs/' .dockerignore
```

第一条命令应显示两个 `10.0` Base Image；第二条命令应显示刚增加的 Build Context 排除规则。确认修改正确后，再进入镜像构建。

```text
6:FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
33:FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS final
29:.env
30:.env.*
33:uucars-web/
34:docs/
```

#### 8.3 构建并检查 API 镜像

现在 Dockerfile 已经与 API 版本一致，Build Context 也只保留镜像需要的输入。先确认 Docker Engine 正在运行：

```bash
docker version
```

然后在仓库根目录执行镜像构建：

```bash
docker build --progress=plain -t uucars-api:local .
```

这条命令中：

```text
--progress=plain
→ 显示完整构建日志

-t uucars-api:local
→ 把生成的镜像命名为 uucars-api，Tag 设为 local

.
→ 使用仓库根目录作为 Docker Build Context
```

Docker 会按 Dockerfile 的顺序完成：

```text
读取经过 .dockerignore 过滤的 Build Context
→ 使用 SDK 10 Restore 和 Publish API
→ 把 Publish 产物复制到 ASP.NET Runtime 10
→ 生成 uucars-api:local
```

构建命令成功结束后，确认镜像已经存在：

```bash
docker image ls uucars-api:local
```

然后检查镜像保存的启动入口和容器内部端口：

```bash
docker image inspect uucars-api:local \
  --format 'Entrypoint={{json .Config.Entrypoint}} Ports={{json .Config.ExposedPorts}}'
```

结果应对应 Dockerfile 中的：

```text
Entrypoint=["dotnet","UUcars.API.dll"]
Ports={"8080/tcp":{}}
```

这里的 `8080` 仍然只是容器内部端口，还没有映射到开发电脑。

最后只启动镜像里的 `dotnet` 命令，确认 Final Stage 使用的是 `.NET 10` Runtime：

```bash
docker run --rm --entrypoint dotnet \
  uucars-api:local --list-runtimes
```

这条命令不会启动 `UUcars.API.dll`，因此不需要数据库、Redis 或 Secret。输出包含 `.NET 10` 的 `Microsoft.NETCore.App` 和 `Microsoft.AspNetCore.App` 后，本节完成。

此时已经得到版本一致的 `uucars-api:local` 镜像，并完成 Dockerfile 的独立验证。

后面的Compose 会重新构建 API，验证完成后可以删除该镜像：

```bash
docker image rm uucars-api:local
```

删除 `uucars-api:local` 不会影响 Dockerfile 或 Build Cache。Compose 使用同一份 Dockerfile 和当前源码重新构建 API，再接入 SQL Server、Redis、运行配置和端口映射。



### 9. 验证 Docker Compose 运行环境

第 8 节已经确认 Dockerfile 能够正确构建 API 镜像，但单个镜像还不能组成完整的后端运行环境。第 9 节继续使用这份 Dockerfile，由 Compose 构建 API，并把它与 SQL Server 和 Redis 一起启动。

Dockerfile 解决的是“如何构建一个镜像”，Docker Compose 解决的是“如何让多个镜像共同组成一套运行环境”：

```text
Dockerfile
→ 构建单个 Docker Image

docker-compose.yml
→ 描述运行时需要哪些 Services
→ 指定每个 Service 使用的 Image、配置、数据和依赖关系
→ 由 docker compose 创建并管理整组 Containers
```

Compose 使用声明式配置。`docker-compose.yml` 描述目标运行状态，`docker compose up` 再根据这份配置创建缺少的 Network、Volumes 和 Containers。它不会把三个程序合并成一个镜像，而是让每个 Service 保持独立进程，并通过 Compose Network 相互连接。

当前 API 启动时会读取数据库和 Redis 连接配置，立即执行 EF Core Migrations，并在 Production 环境注册 Hangfire；公开车辆请求随后还会通过 Redis 读取或建立缓存。因此，本项目的后端容器环境需要三个 Services：

```text
sqlserver
→ 使用 SQL Server Image
→ 保存业务数据和 Hangfire 数据

redis
→ 使用 Redis Image
→ 保存 API Cache

api
→ 使用仓库中的 Dockerfile 构建 API Image
→ 连接 sqlserver 和 redis
→ 只把 API 端口公开给开发电脑
```

Compose 会自动为这三个 Services 创建默认 Network。Service Name 同时成为 Network 内部的主机名，因此实际连接方向是：

```text
开发电脑 localhost:8080
→ api:8080

api
→ sqlserver:1433
→ redis:6379
```

在 API Container 中，`localhost` 只指向 API Container 自己，不能表示另外两个 Containers。只有开发电脑访问映射端口时才使用 `localhost:8080`。

`docker-compose.yml` 的根节点主要由 `services` 和 `volumes` 组成，各项配置共同服务于同一条运行链：

- `services` 定义需要运行的独立进程，Service Name 也是内部网络地址
- `image` 指定创建该 Container 使用的镜像；`build` 则要求 Compose 先重新构建镜像
- `environment` 在 Container 启动时提供运行配置，不会写回 Image
- `ports` 使用 `宿主机端口:容器端口`，只负责把需要外部访问的端口映射出来
- `volumes` 把数据保存在 Container 生命周期之外，重新创建 Container 后仍可复用
- `healthcheck` 判断 Service 是否已经能够接受连接，而不只是进程是否存在
- `depends_on` 根据依赖状态安排启动顺序；与 `service_healthy` 配合后才会等待 Healthcheck 通过

结合当前项目，目标 `docker-compose.yml` 应保持以下结构：

```text
services:
  sqlserver:
    → SQL Server Image
    → Environment、Volume、Healthcheck

  redis:
    → Redis Image
    → Volume、Healthcheck

  api:
    → Dockerfile Build
    → Port、Environment、Depends On

volumes:
  → SQL Server Data
  → Redis Data
```

API 由 Compose 根据现有 Dockerfile 构建。只有 API 向开发电脑公开端口，SQL Server 和 Redis 只在 Compose Network 内提供服务。具体配置在确认本地环境参数后再写入文件。

有了这份目标结构，后续按同一条运行链推进：

```text
检查现有 Compose 与目标结构的差异
→ 确认现有 .env 已提供运行变量
→ 让 Compose 根据 Dockerfile 构建 API
→ 等待 SQL Server 和 Redis 就绪
→ 启动 API 并完成 Migrations 与 Hangfire 初始化
→ 通过宿主机 8080 验证公开接口
```

本节只验证后端容器运行链。React 前端仍由本机 Vite 或 Azure Static Web Apps 提供，不加入 Compose；Resend、Cloudflare R2、Google Login 和 Application Insights 也不在这里进行功能验证。

#### 9.1 检查现有 Compose 结构

目标结构已经明确，先读取现有文件并检查 Compose 的解析结果，不启动任何 Container：

```bash
cat docker-compose.yml
docker compose config --quiet
docker compose config --services
docker compose config --images
```

修改前的文件能够通过语法检查，API 的 `build` 也已经指向第 8 节检查过的 Dockerfile。仍需调整的是 SQL Server 和 Redis 的访问范围：

```text
api 使用 build
→ 保留，由 Compose 根据当前代码构建 API Image

sqlserver 和 redis 映射 1433、6379 到宿主机
→ 容易与第 7 节使用的本地 Containers 占用相同端口
```

Compose 的结构问题已经明确。修改文件前，先确认当前 `.env` 能为目标结构提供所需变量，再完善三个 Services 的运行配置。

#### 9.2 核对 Compose 本地配置

第 7 节在开发电脑上直接运行 API，因此 .NET 可以从当前用户目录读取 User Secrets。第 9 节改为运行 API Container 后，执行 API 的已经是 Container 内部进程，它不能读取宿主机用户目录中的 User Secrets。

数据库密码和 JWT Secret 仍然不能写入 Dockerfile、Image 或可以提交的 `docker-compose.yml`。因此，Compose 使用根目录 `.env` 保存当前开发电脑的真实值，再在创建 Containers 时把这些值填入 Compose 配置。

这里存在两个连续步骤：

```text
仓库根目录 .env
→ 保存 Compose 变量

docker-compose.yml
→ 使用 ${变量名} 引用这些变量
→ Compose 创建 Container 前完成替换
```

Compose 不会把 `.env` 整个复制进 Image 或 Container，也不会自动把其中所有变量都传给应用。只有 `docker-compose.yml` 明确引用的值才会继续进入对应 Service。

当前目标模板中，两项配置的传递方向是：

```text
.env 的 DB_PASSWORD
→ sqlserver.environment.MSSQL_SA_PASSWORD
→ SQL Server 使用该密码启动

.env 的 DB_PASSWORD
→ api.environment.ConnectionStrings__DefaultConnection
→ API 使用同一密码连接 sqlserver

.env 的 JWT_SECRET
→ api.environment.JwtSettings__Secret
→ .NET 映射为 JwtSettings:Secret
```

因此，从仓库根目录运行 `docker compose` 时，不需要执行 `source .env`，也不需要把变量重新写在命令中。Compose 会自动读取同目录的 `.env`，再解析 `docker-compose.yml` 中的 `${DB_PASSWORD}` 和 `${JWT_SECRET}`。

理解配置传递过程后，再检查当前仓库是否已经具备这两个输入。

确认本地根目录下是否有 `.env` 文件，并包含：

```
DB_PASSWORD=YourStrongPassw0rd
JWT_SECRET=your-jwt-secret-key-at-least-32-characters
```

确认根目录下的 `.gitignore` 已添加 `.env`，保证 Git 会忽略其中的真实值。

#### 9.3 构建并启动 API 容器

环境参数确认后，保留 API 原有的 `build`，让 Compose 使用第 8 节检查过的 Dockerfile 构建当前代码。SQL Server 和 Redis 删除宿主机端口映射，只通过 Service Name 在 Compose Network 内接受 API 连接。

API 启动时会执行 EF Core Migrations，并在 Production 环境初始化 Hangfire，因此 SQL Server 和 Redis 继续保留 Healthchecks，API 通过 `depends_on` 等待两个依赖进入 `healthy`。数据库密码和 JWT Secret 则按第 9.2 节确认的路径从 `.env` 传入。

调整后的完整 `docker-compose.yml` 如下：

```yaml
services:
  # SQL Server 数据库容器
  sqlserver:
    image: mcr.microsoft.com/mssql/server:2022-latest
    environment:
      ACCEPT_EULA: "Y"
      MSSQL_SA_PASSWORD: "${DB_PASSWORD}"   # 从 .env 文件读取，不硬编码
      MSSQL_PID: Developer
    # 仅供 Compose 网络内的 API 访问，不映射到宿主机端口
    volumes:
      # 数据持久化：容器重启后数据不丢失
      - sqlserver_data:/var/opt/mssql
    healthcheck:
      # 等待 SQL Server 真正就绪再启动 API
      test:
        - CMD-SHELL
        - >-
          /opt/mssql-tools18/bin/sqlcmd
          -S localhost
          -U sa
          -P "$$MSSQL_SA_PASSWORD"
          -Q "SELECT 1"
          -C
      interval: 10s
      timeout: 5s
      retries: 5

  # Redis 缓存容器
  redis:
    image: redis:7-alpine
    # 仅供 Compose 网络内的 API 访问，不映射到宿主机端口
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5

  # API 容器
  api:
    build:
      context: .
      dockerfile: Dockerfile
    ports:
      - "8080:8080"
    environment:
      # 连接字符串：指向 sqlserver 容器（docker-compose 网络里用服务名访问）
      ConnectionStrings__DefaultConnection: "Server=sqlserver,1433;Database=UUcarsDB;User Id=sa;Password=${DB_PASSWORD};TrustServerCertificate=True"
      # Redis 连接字符串
      ConnectionStrings__Redis: "redis:6379"
      # JWT 配置
      JwtSettings__Secret: "${JWT_SECRET}"
      # 使用 Production 环境
      ASPNETCORE_ENVIRONMENT: Production
    depends_on:
      sqlserver:
        condition: service_healthy    # 等 SQL Server 健康检查通过再启动
      # 等 Redis 健康检查通过再启动 API
      redis:
        condition: service_healthy

# 数据卷：持久化数据库文件
volumes:
  sqlserver_data:
  redis_data:

```

Healthcheck 中的 `$$MSSQL_SA_PASSWORD` 会把一个 `$` 保留到 SQL Server Container 内，再读取已经传入的 `MSSQL_SA_PASSWORD`。

此时先让 Compose 解析最终配置：

```bash
docker compose config --quiet
docker compose config --services
docker compose config --images
```

应识别出：

```text
Services
→ sqlserver
→ redis
→ api

Images
→ mcr.microsoft.com/mssql/server:2022-latest
→ redis:7-alpine
→ uucars-api
```

`config --quiet` 检查配置能否被解析，`config --services` 确认三个 Services 没有遗漏，`config --images` 则显示 Compose 将为 API 使用的镜像名称。三项结果都符合预期后，才能在下一小节构建并启动这套后端容器环境。

#### 9.4 启动完整的后端容器链

配置解析通过后，从仓库根目录构建 API 并启动三个 Services：

```bash
docker compose up -d --build
```

Compose 会按以下顺序推进：

```text
根据 Dockerfile 构建当前 API Image
→ 创建默认 Network 和两个 Named Volumes
→ 启动 sqlserver 与 redis
→ 等待两个 Healthchecks 通过
→ 使用刚构建的 Image 创建 api Container
→ API 连接数据库并执行 Migrations
→ Hangfire 创建所需表并注册周期任务
→ API 开始监听 Container 端口 8080
```

启动命令返回后，先检查实际状态：

```bash
docker compose ps
docker compose logs --tail=100 sqlserver redis api
```

`sqlserver` 和 `redis` 应进入 `healthy`，`api` 应保持 `Up`。第一次使用空的 SQL Server Volume 时，API 日志中出现 EF Core Migrations 和 Hangfire SQL Objects 初始化属于正常启动过程；如果 API 退出，则根据同一段日志定位连接字符串、Password 或启动配置问题，不继续执行接口验证。

#### 9.5 验证容器响应并停止环境

Containers 都保持运行后，从开发电脑访问映射到 API Container 的公开接口：

```bash
curl -i "http://localhost:8080/cars?page=1&pageSize=1"
```

如果使用新的 SQL Server Volume，数据库中可以暂时没有车辆，但请求仍应返回 `HTTP 200` 和项目统一的 `ApiResponse` 结构。首次请求或缓存未命中时，调用链为：

```text
开发电脑 localhost:8080
→ api Container
→ Redis Cache
→ SQL Server Database
→ api Container 返回 HTTP Response
```

验证完成后停止本次环境：

```bash
docker compose down
```

`down` 会删除三个 Containers 和 Compose Network，但保留 `sqlserver_data`、`redis_data` 以及 Compose 构建的 API Image。下次执行 `docker compose up -d --build` 时，数据库和缓存数据仍然存在，API Image 则会根据当前代码重新构建。

只有需要彻底重置本地 Compose 数据时才执行：

```bash
docker compose down -v
```

`-v` 会同时删除两个 Named Volumes，其中的数据库和缓存数据无法通过下一次启动恢复。

本节完成后，第 8 节检查过的 Dockerfile 已经由 Compose 用于构建 API，并在完整的后端容器环境中完成基础响应验证。下一节沿用已经验证过的本地 Build、Tests 和 Docker 结果，把相同的检查顺序迁移到 GitHub Actions Runner。

---

### 10. 在 GitHub Actions 中建立完整 CI

第 5 至 9 节已经在开发电脑中依次验证了 Backend Build、Backend Tests、Frontend Checks、五条浏览器 E2E 流程和 Docker 运行链。现在需要继续跟踪同一个 Commit，确认它离开本地环境后，也能在一台全新的 GitHub Actions Runner 中得到相同结果。

GitHub Actions 会根据 `.github/workflows/*.yml` 创建 Workflow。一次 Workflow Run 可以包含多个 Jobs；每个 Job 使用独立 Runner，并按 `steps` 中的顺序执行。没有依赖关系的 Jobs 可以并行，`needs` 则表示后一个 Job 只能在前置 Jobs 成功后继续。

```yaml
name: Workflow Name

on:
  push:

jobs:
  first-job:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: first-command

  next-job:
    runs-on: ubuntu-latest
    needs: first-job
    steps:
      - run: next-command
```

其中，`on` 决定何时创建 Workflow Run，`jobs` 定义本次运行包含哪些独立工作，`steps` 是单个 Job 内部的执行顺序，`needs` 负责连接前后阶段。

本节的载体是当前功能分支上的同一个 Commit。它先分别通过 Backend 与 Frontend 检查，再进入需要完整运行环境的 E2E Job：

```text
功能分支 Push
→ CI Workflow
├── Backend Job
│   → .NET 10
│   → Restore、Build
│   → Unit + Integration Tests
│
├── Frontend Job
│   → Node.js 24
│   → npm ci
│   → ESLint、Vitest、Production Build
│
└── E2E Job 等待 Backend 与 Frontend
    → 启动临时 SQL Server 与 Redis
    → Playwright 启动 E2E API 与 Vite Frontend
    → Chromium 执行五条核心用户流程

三个 Jobs 全部成功
→ 当前 Commit 通过完整 CI
```

CI 到这里结束，不构建发布镜像，也不部署 Azure。第 11 节再让通过完整 CI 的 `main` Commit 生成部署产物并完成发布，这样测试失败的代码不能进入部署阶段。

#### 10.1 检查现有 CI Workflow

在修改 Workflow 之前，先把现有配置与前面已经验证过的项目要求进行对照。在仓库根目录执行：

```bash
grep -n "TargetFramework" \
  UUcars.API/UUcars.API.csproj \
  UUcars.Tests/UUcars.Tests.csproj

node -p "require('./uucars-web/package.json').engines.node"
```

项目文件当前运行时要求：

```text
UUcars.API
→ net10.0

UUcars.Tests
→ net10.0

uucars-web
→ Node.js 24.x
```

现有 `.github/workflows/ci.yml` 仍保留早期配置：

```yaml
- name: Setup .NET 9
  uses: actions/setup-dotnet@v4
  with:
    dotnet-version: "9.0.x"

- name: Run unit tests
  run: dotnet test --no-build --filter "FullyQualifiedName!~Integration"
```

详细的对照结果如下：

##### 后端构建与测试 Job

1. **构建环境**

   当前 API 和 Tests 都以 `net10.0` 为目标框架，但现有 Job 安装的是 `.NET 9`。Runner 的 SDK 版本需要更新为 `.NET 10`，才能重现当前后端构建。

2. **Unit Tests**

   现有 `dotnet test` 命令能够运行 Unit Tests，但 Job 名称和注释仍停留在早期的“只运行单元测试”阶段。修改后仍保留这些 Tests，并让 Job 名称反映它会验证完整后端。

3. **Integration Tests**

   现有 Filter 主动排除了 `UUcars.Tests.Integration`。这些 Tests 已经通过 Testcontainers 管理自己的临时 SQL Server，不需要在 Workflow 中另外声明固定数据库 Service。它们的启动过程是：

   ```text
   dotnet test
   → xUnit 发现 CoreFlowIntegrationTests
   → xUnit 根据 IntegrationCollection 的声明创建 ApiIntegrationTestFactory
   → Factory 通过 Testcontainers 启动临时 SQL Server
   → Test Host 使用 Testing 环境连接临时数据库
   → 测试完成后停止 Container
   ```

   `Testing` 环境不会读取开发电脑中的 User Secrets。`ApiIntegrationTestFactory` 会注入 Testcontainers Connection String，并把 Cache、Background Job、Google Token、Email 和 Storage 等外部依赖替换为 Fake。因此 Runner 只需要能够运行 Docker，不需要复制开发电脑的数据库密码、JWT Secret、Resend Key 或 R2 Credentials。

##### 前端构建与测试 Job

1. **运行时与检查范围**

   现有文件只在占位的 E2E Job 中安装 Node.js，并没有独立执行 ESLint、Vitest 和 Production Build。该 Job 使用的 Node.js 20 也低于 `uucars-web/package.json` 声明的 Node.js 24，因此需要新增独立的 Frontend 核心检查。

2. **Build 配置来源**

   全新 Runner 不会取得被 Git 忽略的 `uucars-web/.env.local`。当前 `uucars-web/.env.production` 已经提交 Production API 地址，但 `src/main.tsx` 还会读取 `VITE_GOOGLE_CLIENT_ID`。

   Google Client ID 是浏览器可以看到的公开标识，不是 Google Client Secret，因此可以补充到 `.env.production`，让 Runner 在 Production Build 时直接读取。

##### E2E 测试 Job

现有 E2E Job 依赖 `test` 和 `build-and-push`，并且只输出占位信息，没有执行 Playwright。第 7 节已经验证了五条本地流程，因此可以把相同的运行过程迁移到 Runner，在 Backend 与 Frontend 检查成功后执行，作为发布之前的最后一项 CI 检查。

因此，本节需要进行的最小修改已经明确：

```text
现有 test Job
→ 更新为 backend，使用 .NET 10
→ 执行全部 Backend Tests

新增 frontend Job
→ 使用 Node.js 24
→ 从 .env.production 读取公开配置
→ 重放本地 Frontend 核心检查

现有 e2e Job
→ 等待 Backend 与 Frontend 都成功
→ 重建第 7 节运行环境，执行五条流程

现有 build-and-push 与 deploy Jobs
→ 从 CI 移出，由第 11 节的 CD Workflow 承担
```

CI 负责验证 Commit，CD 使用通过 CI 的版本生成部署产物并发布。分开后，功能分支可以完成全部测试，部署只在满足发布条件时执行。

#### 10.2 更新 CI Workflow

##### 更新后端 Job

当前 `test` Job 已经包含 Checkout、Restore、Build 和 Test 四个阶段，因此不重新建立另一套后端流程。直接在原位置将 Job ID 改为 `backend`，更新显示名称和 SDK，并删除排除 Integration Tests 的 Filter。

修改完成后，Backend Job 为：

```yaml
  # =============================================
  # Job 1：构建后端并运行全部测试
  # 所有分支 push 都执行
  # =============================================
  backend:
    name: Backend Build & Tests
    runs-on: ubuntu-latest

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup .NET 10
        uses: actions/setup-dotnet@v4
        with:
          dotnet-version: "10.0.x"

      - name: Restore dependencies
        run: dotnet restore

      - name: Build
        run: dotnet build --no-restore

      - name: Run backend tests
        run: dotnet test --no-build
```

修改之后的验证顺序：Restore 先准备 NuGet Packages，Build 编译 API 与 Tests，最后的 Test 复用 Build 产物。Test 不再过滤掉集成测试，因此 xUnit 会同时运行 Unit Tests 和 Integration Tests；其中临时 SQL Server 仍由 `ApiIntegrationTestFactory` 通过 Testcontainers 启动，不需要在 Workflow 中重复声明数据库 Service。

##### 新增前端 Job

Backend Job 完成后，接着处理 Frontend。全新的 GitHub Runner 只能取得已经提交到仓库的文件，不能读取本机被 Git 忽略的 `uucars-web/.env.local`，因此 Production Build 使用的公开配置需要保存在已经被 Git 跟踪的 `uucars-web/.env.production`。

当前文件已经包含 Production API 地址。在其后补充 Google OAuth Client ID：

```env
VITE_API_BASE_URL=https://uucars-api.graycoast-b9103d3d.australiaeast.azurecontainerapps.io
VITE_GOOGLE_CLIENT_ID=1017312818794-93b9fkeegcnfbohbc9j68s7b073ensja.apps.googleusercontent.com
```

Google Client ID 会随 Vite Build 进入浏览器 Bundle，它是识别 OAuth Application 的公开标识，不是 Google Client Secret，因此可以保存在 `.env.production`。本地开发继续使用 `.env.local`；Runner 中没有该文件，Production Build 从已提交的 `.env.production` 读取这些值。

Production 配置来源明确后，在 `backend` 后增加同级的 `frontend`。这个 Job 从 `uucars-web` 目录依次重放已经在本地确认过的依赖安装、ESLint、Component Tests 和 Production Build。

新增后的 Frontend Job 为：

```yaml
  # =============================================
  # Job 2：运行前端核心检查
  # 所有分支 push 都执行
  # =============================================
  frontend:
    name: Frontend Build & Tests
    runs-on: ubuntu-latest

    defaults:
      run:
        working-directory: uucars-web

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"

      - name: Install dependencies
        run: npm ci

      - name: Run ESLint
        run: npm run lint

      - name: Run component tests
        run: npm test -- --run

      - name: Build production bundle
        run: npm run build
```

`working-directory` 让所有 `run` Commands 从 `uucars-web` 执行。`npm ci` 按 `package-lock.json` 安装依赖，Vitest 使用 `--run` 完成后退出，最后由 Vite 自动读取 `.env.production` 生成 Production Bundle。`vite.config.ts` 已经排除 `e2e/**`，所以这里不会提前执行 Playwright。

`frontend` 不依赖 `backend`，`backend` 也不依赖 `frontend`。GitHub Actions 可以同时运行两个 Job，分别验证后端与前端，任何一边失败都不会掩盖另一边的结果。

##### 从 CI 拆分发布流程

两项核心检查建立后，将 `build-and-push`、`deploy` 及其使用的顶层 `REGISTRY`、`IMAGE_NAME` 配置从 `ci.yml` 移出；对应发布过程在第 11 节编写到 `cd.yml`。同时先移除旧的占位 `e2e` Job，第 10.3 节再加入真实 E2E，避免它继续引用旧的 `test` 和 `build-and-push`。

文件顶部改为以下内容，随后保留前面完成的两个 Jobs：

```yaml
name: CI

on:
  push:
    branches: ["**"]
  pull_request:
    branches: [main, develop]

jobs:
```

当前功能分支的修改推送到远端后，打开 GitHub Actions 中对应的 CI Run，确认 Backend 与 Frontend 分别完成构建和测试。两项检查通过后，再在同一个 Workflow 中接入完整 E2E。

#### 10.3 在 E2E Job 中重建测试链路

Backend 与 Frontend 已经分别确认源码能够构建和测试，但这两项结果还没有证明浏览器能够经过前端和 API 完成整条业务流程。因此，同一个 Commit 接下来进入 E2E Job，重新建立第 7 节已经在本地验证过的运行链。

这条运行链由两个部分共同完成：

```text
GitHub Actions
→ 创建 SQL Server 与 Redis Service Containers

Playwright
→ 启动 E2E API
→ 启动 Vite Frontend
→ 启动 Chromium
→ 执行五条核心用户流程
```

E2E 只有在 Backend 与 Frontend 都成功后才有执行意义，因此先用 `needs` 建立依赖关系：

```yaml
  e2e:
    name: E2E Tests
    runs-on: ubuntu-latest
    needs: [backend, frontend]
```

##### 启动 SQL Server 与 Redis 服务

`playwright.config.ts` 只负责启动 API 和前端，不负责创建它们依赖的 SQL Server 与 Redis。E2E Job 因此先声明两个 Service Containers，并通过 Health Check 等待它们真正可以连接：

```yaml
    services:
      sqlserver:
        image: mcr.microsoft.com/mssql/server:2022-latest
        env:
          ACCEPT_EULA: "Y"
          MSSQL_SA_PASSWORD: "UUcars_CI_E2E_2026!"
          MSSQL_PID: Developer
        ports:
          - 1433:1433
        options: >-
          --health-cmd="/opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P 'UUcars_CI_E2E_2026!' -Q 'SELECT 1' -C"
          --health-interval=10s
          --health-timeout=5s
          --health-retries=10

      redis:
        image: redis:7-alpine
        ports:
          - 6379:6379
        options: >-
          --health-cmd="redis-cli ping"
          --health-interval=10s
          --health-timeout=5s
          --health-retries=10
```

E2E Job 直接运行在 Ubuntu Runner 上，所以两个 Container 需要把端口映射到 Runner；随后启动的 API 才能通过 `localhost:1433` 和 `localhost:6379` 连接它们。

这里的 SQL Server Password 只用于本次隔离 Runner 中的临时数据库。Job 结束后 Container 与数据都会被删除，因此它不是开发、测试或生产环境的真实 Secret。

##### 配置 E2E API 数据库连接

SQL Server 已经可以连接，但 API 还不知道本次 Job 应该使用哪个数据库。通过 Job 环境变量提供 `E2EConnection`，同时提供只用于本次测试生成和验证 Token 的 JWT Secret：

```yaml
    env:
      ConnectionStrings__E2EConnection: >-
        Server=localhost,1433;Database=UUcarsE2EDB;User Id=sa;Password=UUcars_CI_E2E_2026!;TrustServerCertificate=True
      JwtSettings__Secret: uucars-ci-e2e-signing-key-at-least-32-characters
      VITE_GOOGLE_CLIENT_ID: 1017312818794-93b9fkeegcnfbohbc9j68s7b073ensja.apps.googleusercontent.com
```

`ConnectionStrings__E2EConnection` 中的双下划线会由 .NET 配置系统映射为 `ConnectionStrings:E2EConnection`，与 `Program.cs` 在 E2E 环境选择的连接名称一致。Redis 地址已经保存在 `appsettings.E2E.json` 中，因此这里只需启动对应的 Redis Container，不再重复声明相同配置。

前端 E2E 使用 Vite Development Server，它不会读取 `.env.production`。`src/main.tsx` 又要求 `VITE_GOOGLE_CLIENT_ID` 非空，所以 Job 环境变量显式提供与 `.env.production` 相同的公开 Client ID。Playwright 启动 Vite 时会把该环境变量继续传给前端进程。

E2E Launch Profile 已经设置 `ASPNETCORE_ENVIRONMENT=E2E` 和 `http://localhost:5065`，Workflow 不需要重复声明。API 启动后会读取上面的 `E2EConnection`，对 `UUcarsE2EDB` 执行现有 Migrations，并写入测试登录所需的 Admin Seed Data。

##### 在独立 Runner 上执行 Playwright

E2E Job 使用自己的 Runner，不能复用 Backend 或 Frontend Jobs 中安装的运行时和依赖。因此，在数据库、缓存和配置都准备好以后，再安装 `.NET 10`、Node.js 24、前端依赖和 Chromium：

```yaml
    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup .NET 10
        uses: actions/setup-dotnet@v4
        with:
          dotnet-version: "10.0.x"

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: npm
          cache-dependency-path: uucars-web/package-lock.json

      - name: Restore API dependencies
        run: dotnet restore UUcars.API/UUcars.API.csproj

      - name: Install frontend dependencies
        working-directory: uucars-web
        run: npm ci

      - name: Install Chromium
        working-directory: uucars-web
        run: npx playwright install --with-deps chromium

      - name: Run E2E tests
        working-directory: uucars-web
        run: npm run e2e
```

`npm run e2e` 读取第 7 节已经验证的 `playwright.config.ts`。其中的第一个 `webServer` 使用 `e2e` Launch Profile 启动 API，并等待公开车辆接口可访问；第二个 `webServer` 再启动 Vite Frontend。两个地址都准备完成后，Chromium 才会串行执行 `flows.spec.ts` 中的五条流程。

因此，Workflow 只负责准备 Runner、SQL Server、Redis 和运行配置；API 与前端仍由 Playwright 使用本地验证过的命令启动，不另外维护第二套启动脚本。

##### 上传 Playwright 失败产物

如果任一流程失败，在 Job 结束前保存 HTML Report、截图和错误上下文：

```yaml
      - name: Upload Playwright artifacts
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: playwright-artifacts
          path: |
            uucars-web/playwright-report/
            uucars-web/test-results/
          if-no-files-found: ignore
          retention-days: 7
```

测试成功时不需要保留这些临时文件；测试失败时，可以从对应 Workflow Run 下载 `playwright-artifacts`，查看失败页面、请求上下文和测试报告。

完整的ci流程如下：

```yaml
name: CI

on:
  # 功能分支也执行完整 CI，问题在合并前即可被发现。
  push:
    branches: ["**"]
  pull_request:
    branches: [main, develop]

# CI 只需要读取仓库内容；镜像推送和 Azure 权限属于 CD。
permissions:
  contents: read

jobs:
  # =============================================
  # Job 1：构建后端并运行全部测试
  # 所有分支 push 都执行
  # =============================================
  # 后端先完成编译，再运行 Unit Tests 和 Integration Tests。
  # Integration Tests 使用 Testcontainers 自行创建临时 SQL Server。
  backend:
    name: Backend Build & Tests
    runs-on: ubuntu-latest

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup .NET 10
        uses: actions/setup-dotnet@v4
        with:
          dotnet-version: "10.0.x"

      - name: Restore dependencies
        run: dotnet restore

      - name: Build
        run: dotnet build --no-restore

      - name: Run backend tests
        run: dotnet test --no-build

  # =============================================
  # Job 2：运行前端核心检查
  # 所有分支 push 都执行
  # =============================================
  # 前端与后端并行执行，依次验证代码规范、组件行为和 Production Build。
  frontend:
    name: Frontend Build & Tests
    runs-on: ubuntu-latest

    defaults:
      run:
        working-directory: uucars-web

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"

      - name: Install dependencies
        run: npm ci

      - name: Run ESLint
        run: npm run lint

      - name: Run component tests
        run: npm test -- --run

      - name: Build production bundle
        run: npm run build

  # =============================================
  # Job 3：运行完整 E2E 测试
  # 只有后端和前端检查都通过后，才建立完整运行环境执行浏览器流程
  # =============================================
  e2e:
    name: E2E Tests
    runs-on: ubuntu-latest
    needs: [backend, frontend]

    # Playwright 负责启动 API 和 Vite；数据库与缓存由 Runner 提前创建。
    services:
      sqlserver:
        image: mcr.microsoft.com/mssql/server:2022-latest
        env:
          ACCEPT_EULA: "Y"
          # 仅用于本次临时 CI 数据库，不是任何真实环境的密码。
          MSSQL_SA_PASSWORD: "UUcars_CI_E2E_2026!"
          MSSQL_PID: Developer
        ports:
          - 1433:1433
        options: >-
          --health-cmd="/opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P 'UUcars_CI_E2E_2026!' -Q 'SELECT 1' -C"
          --health-interval=10s
          --health-timeout=5s
          --health-retries=10

      redis:
        image: redis:7-alpine
        ports:
          - 6379:6379
        options: >-
          --health-cmd="redis-cli ping"
          --health-interval=10s
          --health-timeout=5s
          --health-retries=10

    env:
      # E2E Launch Profile 设置 E2E 环境；该环境读取 E2EConnection。
      # 双下划线会由 .NET 配置系统映射为分层配置键。
      ConnectionStrings__E2EConnection: >-
        Server=localhost,1433;Database=UUcarsE2EDB;User Id=sa;Password=UUcars_CI_E2E_2026!;TrustServerCertificate=True
      JwtSettings__Secret: uucars-ci-e2e-signing-key-at-least-32-characters
      # Vite Dev Server 不读取 .env.production，因此由 Job 显式提供公开 Client ID。
      VITE_GOOGLE_CLIENT_ID: 1017312818794-93b9fkeegcnfbohbc9j68s7b073ensja.apps.googleusercontent.com

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      # E2E 使用独立 Runner，不能复用前两个 Jobs 已安装的运行时。
      - name: Setup .NET 10
        uses: actions/setup-dotnet@v4
        with:
          dotnet-version: "10.0.x"

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: npm
          cache-dependency-path: uucars-web/package-lock.json

      - name: Restore API dependencies
        run: dotnet restore UUcars.API/UUcars.API.csproj

      - name: Install frontend dependencies
        working-directory: uucars-web
        run: npm ci

      - name: Install Chromium
        working-directory: uucars-web
        run: npx playwright install --with-deps chromium

      # playwright.config.ts 会依次启动 E2E API、Vite Frontend 和 Chromium。
      - name: Run E2E tests
        working-directory: uucars-web
        run: npm run e2e

      # 成功时不保存临时文件；失败时保留报告、截图和错误上下文。
      - name: Upload Playwright artifacts
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: playwright-artifacts
          path: |
            uucars-web/playwright-report/
            uucars-web/test-results/
          if-no-files-found: ignore
          retention-days: 7

```

完成后，`ci.yml` 的执行关系为：

```text
backend ──┐
          ├──→ e2e
frontend ─┘
```

Backend 与 Frontend 先并行验证各自部分，E2E 再验证它们组合后的真实业务链。三个 Jobs 全部通过后，当前 Commit 才完成 CI，并可以作为后面 CD Workflow 的输入。

#### 10.4 验证完整 CI

`ci.yml` 在本地能够通过语法检查，只能证明文件结构有效，不能证明 GitHub Runner、Service Containers 和 Playwright 能够真正协作。GitHub Actions 只会处理已经推送到远端的 Commit，因此需要建立一个临时分支，承载本次 CI 配置并产生真实的 Workflow Run。

这个分支只用于验证，不直接更新 `main` 或 `develop`。验证成功后，再把已经通过 CI 的 Commit 合并回当前功能分支并删除临时分支。

##### 创建临时 CI 验证分支

先确认当前仍位于 `feature/v3-runtime-cicd`，再从这里创建临时分支：

```bash
git branch --show-current
git status --short

git switch -c feature/step73-ci-validation
```

只提交本节已经完成的 CI 配置和 Frontend Production 公开配置，不把测试报告或其他未完成修改混入验证 Commit：

```bash
git add .github/workflows/ci.yml uucars-web/.env.production
git commit -m "test: validate complete ci workflow"
git push -u origin feature/step73-ci-validation
```

当前 Workflow 对所有分支的 `push` 生效，因此不需要创建 Pull Request。推送完成后，进入：

```text
GitHub Repository
→ Actions
→ CI
→ feature/step73-ci-validation 对应的最新 Workflow Run
```

先核对页面显示的 Branch 和 Commit 与刚才推送的内容一致，再检查三个 Jobs。Backend 与 Frontend 应同时开始；只有二者都成功后，E2E 才会开始。

##### 核对后端 Job

进入 `Backend Build & Tests`，确认 Runner 实际安装 `.NET 10`，Build 同时编译 API 与 Tests，`dotnet test --no-build` 没有 Filter。Integration Tests 的日志中应出现 Testcontainers 启动和回收临时 SQL Server 的过程。

实际测试数量和结果以本次 Workflow 日志为准，不在运行前预设。只有完整 Test Command 成功结束，Backend Job 才算通过。

##### 核对前端 Job

进入 `Frontend Build & Tests`，确认 Node.js 为 `24.x`，随后 `npm ci`、ESLint、Vitest 和 Production Build 依次成功。Build 成功说明全新 Runner 能从已提交的 Production 配置生成前端产物，而不是依赖开发电脑中的 `.env.local`。

##### 核对 E2E 测试 Job

进入 `E2E Tests`，先确认 SQL Server 与 Redis Service Containers 通过 Health Check，再确认 Playwright 成功启动 E2E API 和 Vite Frontend。最终结果必须显示五条核心用户流程被真实执行，而不是输出占位信息或显示 Skipped。

如果 E2E 失败，先根据失败 Step 判断是 Service、API、Frontend 还是浏览器流程的问题，再下载 `playwright-artifacts` 查看报告和截图。修复后由同一个 CI 流程重新验证，不能把占位命令或跳过执行记录为成功。

三个 Jobs 全部显示 Success 后，当前 Commit 才完成完整 CI。此时还没有生成发布镜像，也没有连接 Azure；第 11 节将以这个通过 CI 的 Commit 为输入，建立独立 CD Workflow。

##### 合并验证结果并删除临时分支

验证成功后，切回原功能分支，并通过 Fast-forward Merge 保留刚才已经通过 CI 的 Commit：

```bash
git switch feature/v3-runtime-cicd
git merge --ff-only feature/step73-ci-validation
```

确认功能分支已经包含该 Commit 后，再删除远端和本地临时分支：

```bash
git log -1 --oneline
git push origin --delete feature/step73-ci-validation
git branch -d feature/step73-ci-validation
```

临时分支被删除不会删除 Workflow Run。GitHub Actions 中仍然保留本次运行记录，可以继续通过 Commit SHA、Job 日志和失败产物追溯本次验证。



---

### 11. 通过 GitHub Actions 发布到 Azure

第 10 节已经在 GitHub Runner 中验证了 Backend、Frontend 和完整 E2E。CI 成功只能证明代码通过检查，不能证明同一版本已正确部署到 Azure，也不能证明线上前后端能够协作。因此，本节把通过 CI 的提交转换为部署产物，并验证生产环境的实际响应。

CI 负责检查代码，CD 负责构建并部署通过检查的版本。本项目由 GitHub 生成 Frontend dist 和 Backend Image 两个产物：dist 直接上传到 Azure Static Web Apps，镜像推送到 GitHub Container Registry（GHCR），再由 Azure Container Apps 运行该版本。

完整发布链为：

```text
起点：功能分支的 Backend、Frontend 和完整 E2E 已通过 CI
→ 为发布到 main 建立合并门禁
→ 让 main 的成功 CI 将准确的 Commit SHA 交给 CD
→ 为该提交生成 Frontend dist 和 Backend Image
→ 配置 Azure 部署及部署后的自动冒烟检查
→ 通过 develop → main 的 PR 执行一次真实发布
→ 从公开地址验证部署结果
终点：同一提交的前后端完成部署，并通过生产冒烟检查
```

日常功能分支仍按现有方式合并到 `develop`，Push 后执行 CI；发布到 `main` 时使用 PR。

#### 11.1 建立 main 发布门禁

当前 CI 会在代码 Push 后执行检查，但此时提交已经进入目标分支。如果允许直接 Push 到 `main`，后续检查失败也无法阻止该提交成为生产发布来源。

因此，`main` 不再接收直接 Push，而是只接收本仓库 `develop` 发起的 PR。一次发布需要依次满足：

```text
develop 发起 PR
→ GitHub Actions 执行完整 CI
→ Ruleset 检查来源和测试结果
→ 全部通过后才允许合并到 main
```

PR 用来声明准备合并的代码，GitHub Actions 负责生成检查结果，Ruleset 负责根据这些结果阻止或允许合并。三者共同组成发布门禁；仅有成功或失败的 Workflow，并不能限制代码进入 `main`。

##### 限制发布 PR 来源

当前 `.github/workflows/ci.yml` 已经监听以 `main` 为目标的 PR，因此发布 PR 会执行现有的 Backend、Frontend 和 E2E。还需要增加一项来源检查，防止其他功能分支或外部 Fork 直接向 `main` 发起发布。

在 `jobs:` 下增加以下 Job，与现有 `backend`、`frontend`、`e2e` 平级，并保留原有 Job 1、Job 2、Job 3 及其注释：

```yaml
  # 发布来源检查：只约束目标为 main 的 PR。
  release-source:
    name: Validate Release Source
    if: github.event_name == 'pull_request' && github.base_ref == 'main'
    runs-on: ubuntu-latest

    steps:
      - name: Require develop from this repository
        env:
          SOURCE_BRANCH: ${{ github.head_ref }}
          SOURCE_REPOSITORY: ${{ github.event.pull_request.head.repo.full_name }}
          TARGET_REPOSITORY: ${{ github.repository }}
        run: |
          if [ "$SOURCE_BRANCH" != "develop" ] ||
             [ "$SOURCE_REPOSITORY" != "$TARGET_REPOSITORY" ]; then
            echo "::error::Release PRs must come from develop in this repository."
            exit 1
          fi
          echo "Release source verified."
```

这个 Job 只在 PR 的目标分支为 `main` 时运行，并同时检查：

```text
来源分支必须是 develop
来源仓库必须是当前 UUcars 仓库
```

两项条件共同成立，才能证明这次合并来自本项目的正式开发基线。普通 Push 和以 `develop` 为目标的 PR 不承担发布职责，因此不会执行这项检查。

PR 信息先写入环境变量，再由 Shell 比较，避免把 GitHub 事件中的分支或仓库名称直接拼接到脚本中。该检查只读取事件信息，不需要 Checkout，也不依赖其他测试 Job。

##### 配置 Required Checks

来源检查只能报告成功或失败，还需要 Ruleset 把检查结果变成 `main` 的合并条件。在 GitHub 仓库中打开 `Settings → Rules → Rulesets → New branch ruleset`，建立以下规则：

| 设置 | 本项目使用的值 |
| --- | --- |
| Ruleset name | `Protect main` |
| Enforcement status | `Active` |
| Target branches | 只包含 `main` |
| Bypass list | 留空 |
| Require a pull request before merging | 开启，Required approvals 为 `0` |
| Require status checks to pass | 开启 |
| Require branches to be up to date before merging | 开启 |
| Block force pushes / Restrict deletions | 开启 |
| Require linear history | 不开启 |

这是个人项目，没有必须等待其他成员审批，因此 Required approvals 保持 `0`；PR 在这里承担的是检查和发布门禁，而不是团队 Code Review 流程。

将以下四项 Job 名称设为必需检查：

```text
Validate Release Source
Backend Build & Tests
Frontend Build & Tests
E2E Tests
```

其中三个测试检查已经存在。`Validate Release Source` 首次运行后才会出现在 Ruleset 的检查列表中，因此可先保存另外三项检查；首次发布 PR 生成该记录后，再把它加入必需检查，然后合并。

`Require branches to be up to date before merging` 要求 PR 的来源分支包含目标分支的最新状态，避免 `develop` 在落后于 `main` 时直接发布。保存后重新打开 Ruleset，确认状态为 Active，并且 Target branches 只包含 `main`。日常功能分支仍然汇入 `develop`，这条规则只保护生产发布入口。[Ruleset 设置说明](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

##### 保留发布分支关系

发布记录需要显示 `develop` 在什么时间进入了 `main`。在 `Settings → General → Pull Requests` 中保留 `Allow merge commits`，发布时使用 `Create a merge commit`。

不要开启自动删除 Head Branch。发布 PR 的 Head Branch 是持续使用的 `develop`，合并完成后仍要作为下一轮开发的基线。

完成后，`main` 的入口应满足：

```text
只能通过 PR 合并
→ PR 只能来自本仓库的 develop
→ Backend、Frontend 和 E2E 必须全部通过
→ 来源检查必须通过
→ develop 必须包含 main 的最新状态
```

这一步只建立发布门禁，不执行生产部署。

#### 11.2 使用 main CI 结果触发 CD

发布 PR 合并后，`main` 会形成新的发布提交，并触发一次完整 CI。只有这次 CI 成功，提交才具备部署资格。

仓库中现有的 `.github/workflows/azure-static-web-apps-black-coast-04ba93800.yml` 会在 `main` Push 时直接部署前端，也会处理 PR 预览。它不等待 Backend、Frontend 和 E2E 全部通过，继续保留会让前端部署绕过统一的发布门禁。

因此，本项目只保留一条生产发布链：

```text
发布 PR 合并到 main
→ main 执行完整 CI
→ CI 成功后启动 CD
```

##### 禁用旧前端部署入口

在 GitHub 仓库的 `Actions` 中选择 `Azure Static Web Apps CI/CD`，通过菜单执行 `Disable workflow`。页面显示 Disabled 后，旧 Workflow 不会再接收新的触发事件；已经开始的运行不会因为停用而自动终止，需要单独确认其状态。

停用 Workflow 不会删除已经上线的 Static Web App。随后在编辑器中删除：

```text
.github/workflows/azure-static-web-apps-black-coast-04ba93800.yml
```

删除 Workflow 文件也不会删除 Repository Secret。保留它原先使用的 Deployment Token：

```text
AZURE_STATIC_WEB_APPS_API_TOKEN_BLACK_COAST_04BA93800
```

这样只移除旧的自动部署入口，不改变现有 Azure Static Web App，也不重新创建部署凭据。[停用 Workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)

##### 连接 CI 与 CD

独立的 CD Workflow 需要在 CI 完成后启动。`needs` 只能连接同一个 Workflow 内的 Jobs，因此这里使用 `workflow_run`，让 GitHub 在指定 Workflow 完成后创建新的 CD 运行。

`workflow_run` 使用默认分支中的 Workflow 定义。在 GitHub 仓库的 `Settings → General → Default branch` 中确认默认分支是 `main`。CD 文件进入 `main` 后，才会开始接收后续的 CI 完成事件。

新增 `.github/workflows/cd.yml`，先写入文件顶部的触发配置：

```yaml
name: CD

on:
  workflow_run:
    workflows: [CI]
    types: [completed]
    branches: [main]

permissions:
  contents: read

env:
  RELEASE_SHA: ${{ github.event.workflow_run.head_sha }}
```

`workflows: [CI]` 对应 `ci.yml` 顶部的 `name: CI`，不是 Workflow 文件名。`branches: [main]` 只接收 CI 在 `main` 上完成的事件，不把功能分支的 CI 当成发布许可。

`types: [completed]` 表示 CI 无论成功还是失败都会产生完成事件，因此发布 Job 仍必须检查本次 CI 的结论为 `success`。

`RELEASE_SHA` 保存刚完成 CI 的 `head_sha`。构建和部署都使用这个 SHA，而不是 CD 自己的 `github.sha`，也不在运行途中重新读取可能已经变化的 `main`。这样 CI 检查、部署产物和生产版本始终指向同一个提交。

完成后，仓库只保留新的 CD 入口。它等待 `main` 的 CI 完成事件，并携带该次 CI 对应的提交 SHA；旧 Static Web Apps Workflow 不再独立部署前端。[workflow_run 行为](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)

#### 11.3 为同一提交生成前后端部署产物

CD 接收 `main` 的 CI 完成事件并取得 `RELEASE_SHA`。前端 `dist` 和后端镜像分别由 `build-frontend` 与 `build-backend` 构建；两个 Job 都 Checkout 同一个 `RELEASE_SHA`，保证产物来自同一份已通过 CI 的代码。

两个构建 Job 互不依赖，可以并行运行：

```text
                 ┌→ build-frontend → Frontend Artifact
RELEASE_SHA ─────┤
                 └→ build-backend  → GHCR Image
```

##### 构建并保存前端 dist

在 `cd.yml` 的触发配置后增加 `jobs:` 和 `build-frontend`。这个 Job 先确认事件来自本仓库 `main` 的成功 Push，再 Checkout 对应的 `RELEASE_SHA`：

```yaml
jobs:
  # =============================================
  # Job 1：为通过 main CI 的提交生成前端部署产物
  # =============================================
  build-frontend:
    name: Build Frontend Artifact
    if: >-
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event == 'push' &&
      github.event.workflow_run.head_branch == 'main' &&
      github.event.workflow_run.head_repository.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 15

    permissions:
      contents: read

    steps:
      - name: Checkout verified commit
        uses: actions/checkout@v4
        with:
          ref: ${{ env.RELEASE_SHA }}
```

四个入口条件共同限定发布来源：

```text
CI 结论为 success
→ CI 由 Push 触发
→ CI 运行在 main
→ CI 来自当前仓库
```

任意条件不成立，`build-frontend` 都不会执行。这个 Job 只需要读取源码，因此仅授予 `contents: read`，不取得写入 GHCR 或访问 Azure 的权限。

前端 `package.json` 要求 Node.js 24，`npm run build` 会完成 TypeScript 编译和 Vite Production Build。构建继续读取已提交的 `uucars-web/.env.production`，使 API 地址和公开的 Google Client ID 与生产配置保持一致。

部署 Job 会运行在另一个 Runner，不能直接访问当前 Runner 的 `dist`。因此，前端构建完成后还要记录版本信息，再把整个 `dist` 上传为本次 CD Run 的 Artifact。

在 Checkout Step 后继续追加：

```yaml
      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"

      - name: Install frontend dependencies
        working-directory: uucars-web
        run: npm ci

      - name: Build frontend release
        working-directory: uucars-web
        run: npm run build

      - name: Record frontend release
        working-directory: uucars-web
        run: |
          node -e 'require("node:fs").writeFileSync("dist/release.json", JSON.stringify({ commit: process.env.RELEASE_SHA }))'
          test -s dist/index.html
          test -s dist/staticwebapp.config.json

      - name: Upload frontend artifact
        uses: actions/upload-artifact@v4
        with:
          name: frontend-${{ env.RELEASE_SHA }}
          path: uucars-web/dist/
          if-no-files-found: error
          retention-days: 7
```

`release.json` 只记录 `RELEASE_SHA`，不包含 Secret，也不需要加入前端源码。部署完成后读取这个文件，可以区分线上页面来自当前提交还是旧版本。

`test -s` 同时确认入口文件和 Static Web Apps 配置已经进入产物。`staticwebapp.config.json` 来自 `uucars-web/public/`，Vite 构建时会把它复制到 `dist`，用于保留前端路由回退配置。任一文件缺失都会在上传 Artifact 前终止构建。

Artifact 名称包含 `RELEASE_SHA`，部署 Job 可以准确下载本次运行生成的前端产物；`retention-days: 7` 只控制 GitHub 保存构建产物的时间，不影响已经部署的网站。

##### 构建并推送后端镜像

后端不需要等待前端构建完成。`build-backend` 独立 Checkout 同一个 `RELEASE_SHA`，再使用仓库根目录的现有 Dockerfile 构建镜像。Build Context 仍是仓库根目录，因此项目引用和 `.dockerignore` 继续按已经验证的结构工作。

镜像需要存放在 Azure 能够拉取的 Registry，因此这里使用 GHCR。GitHub Runner 通过本次运行的 `GITHUB_TOKEN` 推送，不需要手动创建镜像推送 Token。

在 `build-frontend` 后增加同级的 `build-backend` Job：

```yaml
  # =============================================
  # Job 2：为通过 main CI 的提交生成后端镜像
  # =============================================
  build-backend:
    name: Build Backend Image
    if: >-
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event == 'push' &&
      github.event.workflow_run.head_branch == 'main' &&
      github.event.workflow_run.head_repository.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 30

    permissions:
      contents: read
      packages: write

    outputs:
      image: ${{ steps.image.outputs.name }}
      digest: ${{ steps.publish.outputs.digest }}

    steps:
      - name: Checkout verified commit
        uses: actions/checkout@v4
        with:
          ref: ${{ env.RELEASE_SHA }}

      - name: Set image name
        id: image
        env:
          REPOSITORY_OWNER: ${{ github.repository_owner }}
        run: |
          owner_lower=$(printf '%s' "$REPOSITORY_OWNER" | tr '[:upper:]' '[:lower:]')
          echo "name=ghcr.io/$owner_lower/uucars-api" >> "$GITHUB_OUTPUT"

      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3

      - name: Log in to GHCR
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Build and push API image
        id: publish
        uses: docker/build-push-action@v6
        with:
          context: .
          file: ./Dockerfile
          platforms: linux/amd64
          push: true
          tags: ${{ steps.image.outputs.name }}:${{ env.RELEASE_SHA }}
          labels: |
            org.opencontainers.image.source=https://github.com/${{ github.repository }}
            org.opencontainers.image.revision=${{ env.RELEASE_SHA }}
```

`build-backend` 使用与前端相同的四项入口条件，但权限彼此独立。`contents: read` 用于 Checkout，`packages: write` 只用于向 GHCR 推送镜像；它不需要访问前端 Artifact。

Registry 路径必须使用小写，所以先转换 Owner 名称；当前项目对应 `ghcr.io/robert-j-wang/uucars-api`。完整 SHA 标签说明镜像来自哪个提交，Digest 则标识实际镜像内容。部署使用 `镜像名@Digest`，避免同名标签被重新构建后指向其他内容。[GHCR 权限与 Digest](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

如果已有同名 Package，在 GitHub 的 Package Settings 中确认当前仓库拥有 Actions 写权限；如果还不存在，这次 Push 会创建 Package。`GITHUB_TOKEN` 只用于当前 Workflow 向 GHCR 写入镜像，不保存为长期 Secret。

两个 Job 的最终关系应为：

```text
build-frontend
→ Checkout RELEASE_SHA
→ 构建 dist
→ 记录版本并上传 Artifact

build-backend
→ Checkout RELEASE_SHA
→ 构建并推送 RELEASE_SHA 标签镜像
→ 输出镜像名称和 Digest
```

检查 `build-backend.outputs.image` 对应 `id: image`，`build-backend.outputs.digest` 对应 `id: publish`。两个 Job 没有 `needs` 关系，可以并行运行；只有两个 Job 都成功，前端 Artifact 和后端镜像才共同构成本次发布产物。

#### 11.4 配置 Azure 部署与自动冒烟检查

`build-frontend` 和 `build-backend` 已经为同一个 `RELEASE_SHA` 生成前端 Artifact 与后端镜像。现在把这两份产物交给现有 Azure 资源，并从公网验证实际运行结果。

前端发送的业务请求依赖 API，因此部署按依赖方向推进：

```text
更新后端镜像
→ 上传同一提交的前端 Artifact
→ 验证 API、页面和发布版本
```

##### 建立生产部署 Job

后端部署需要知道现有 Container App 的资源组和应用名称。在 GitHub 仓库的 `Settings → Secrets and variables → Actions → Variables` 中增加：

| Repository Variable | 值 |
| --- | --- |
| `AZURE_RESOURCE_GROUP` | `uucars-rg` |
| `AZURE_CONTAINER_APP` | `uucars-api` |

这两个 Variable 只负责定位 Azure 中已有的 Container App，不包含密码，也不改变 Container App 内部的数据库、JWT、邮件或 Storage 配置。

> **变量作用域：** 这两个名称只保存在 **Repository variables**。`deploy` Job 没有声明 `environment: production`，所以 `${{ vars.AZURE_RESOURCE_GROUP }}` 和 `${{ vars.AZURE_CONTAINER_APP }}` 读取 Repository 作用域，并继续使用现有的 `main` Branch OIDC Subject。`production` Environment 不保留同名变量。

随后在 `build-backend` 后增加同级的 `deploy` Job。它同时等待两份产物，并使用同一个 Concurrency Group 串行修改生产环境：

```yaml
  # =============================================
  # Job 3：部署同一提交的前后端，并验证公开响应
  # =============================================
  deploy:
    name: Deploy Production
    needs:
      - build-frontend
      - build-backend
    runs-on: ubuntu-latest
    timeout-minutes: 30

    permissions:
      actions: read
      contents: read
      id-token: write

    concurrency:
      group: uucars-production
      cancel-in-progress: false

    env:
      RESOURCE_GROUP: ${{ vars.AZURE_RESOURCE_GROUP }}
      CONTAINER_APP: ${{ vars.AZURE_CONTAINER_APP }}
      RELEASE_IMAGE: ${{ needs.build-backend.outputs.image }}@${{ needs.build-backend.outputs.digest }}
```

`needs` 保证前端构建和后端构建都成功后才进入部署。`RELEASE_IMAGE` 使用后端 Job 输出的镜像名与 Digest，不依赖可能被覆盖的普通 Tag。

`concurrency` 保证同一时间只有一个生产部署运行；`cancel-in-progress: false` 不会在部署途中强制终止已有运行。每次 CD 都继续使用触发它的 `RELEASE_SHA`，前端 Artifact 和后端镜像不会混用其他提交。

##### 部署后端镜像

后端首先上线，因为新前端只能在对应 API 可用后对外提供服务。

上一版后端部署已经完成 Azure OIDC 配置：

```text
GitHub main Branch
→ 原有 Azure App Registration
→ Container Apps Contributor
→ uucars-api
```

当前 `deploy` Job 仍由 `main` 的 CI 成功事件触发，因此继续使用现有的 `main` Branch Federated Credential，不需要创建新的 App Registration 或 Federated Credential。

GitHub Repository Secrets 中已有的三个 ID 继续供 `azure/login` 使用：

```text
AZURE_CLIENT_ID
AZURE_TENANT_ID
AZURE_SUBSCRIPTION_ID
```

Repository Variables 说明要更新哪个 Container App，Repository Secrets 说明以哪个 Azure 身份登录。两者都直接读取已有配置，不需要在本节重新建立 Azure 权限。

在 `deploy` 中增加后端部署步骤：

```yaml
    steps:
      - name: Log in to Azure
        uses: azure/login@v2
        with:
          client-id: ${{ secrets.AZURE_CLIENT_ID }}
          tenant-id: ${{ secrets.AZURE_TENANT_ID }}
          subscription-id: ${{ secrets.AZURE_SUBSCRIPTION_ID }}

      - name: Deploy API image
        uses: azure/container-apps-deploy-action@v1
        with:
          resourceGroup: ${{ env.RESOURCE_GROUP }}
          containerAppName: ${{ env.CONTAINER_APP }}
          imageToDeploy: ${{ env.RELEASE_IMAGE }}

      - name: Read deployed API URL
        id: backend
        shell: bash
        run: |
          az extension add --name containerapp --upgrade --only-show-errors
          fqdn=$(az containerapp show \
            --resource-group "$RESOURCE_GROUP" \
            --name "$CONTAINER_APP" \
            --query properties.configuration.ingress.fqdn \
            --output tsv)
          test -n "$fqdn"
          echo "api_url=https://$fqdn" >> "$GITHUB_OUTPUT"
```

`azure/login` 使用已有 OIDC 身份登录，`azure/container-apps-deploy-action` 把 Container App 更新为本次 `RELEASE_IMAGE`。`RESOURCE_GROUP` 和 `CONTAINER_APP` 说明更新哪个 Azure 资源；`AZURE_CLIENT_ID`、`AZURE_TENANT_ID` 和 `AZURE_SUBSCRIPTION_ID` 说明 GitHub 登录哪个 Azure 身份和订阅。

官方 Deploy Action 会更新现有 Container App，不覆盖 Portal 中已经保存的数据库、JWT、Redis、邮件和 Storage 配置。[Container Apps Deploy Action](https://github.com/Azure/container-apps-deploy-action#container-app-name-and-resource-group-provided)

最后一个 Step 只读取部署后的公开 API 地址，交给本节末尾的冒烟检查。

##### 上传同一提交的前端 Artifact

后端镜像更新步骤完成后，再部署 `build-frontend` 生成的页面。Static Web Apps 使用自己的 Deployment Token 接收预构建的 `dist`，不使用后端的 Azure OIDC 身份。

在 Azure Portal 的 Static Web App 中打开 `Manage deployment token`，确认 Token 有效，并把它保存为 GitHub Repository Secret：

```text
AZURE_STATIC_WEB_APPS_API_TOKEN_BLACK_COAST_04BA93800
```

该 Secret 只用于上传这个 Static Web App，与后端使用的 Azure OIDC 身份无关。

在 `Read deployed API URL` 后，下载当前 CD Run 的前端 Artifact，核对其中的入口、路由配置和提交信息，再执行上传：

```yaml
      - name: Download frontend artifact
        uses: actions/download-artifact@v4
        with:
          name: frontend-${{ env.RELEASE_SHA }}
          path: frontend-dist

      - name: Check frontend artifact
        run: |
          test -s frontend-dist/index.html
          test -s frontend-dist/staticwebapp.config.json
          jq -e --arg commit "$RELEASE_SHA" \
            '.commit == $commit' frontend-dist/release.json

      - name: Deploy frontend
        id: frontend
        uses: Azure/static-web-apps-deploy@v1
        with:
          azure_static_web_apps_api_token: ${{ secrets.AZURE_STATIC_WEB_APPS_API_TOKEN_BLACK_COAST_04BA93800 }}
          action: upload
          app_location: frontend-dist
          api_location: ""
          output_location: ""
          skip_app_build: true
```

Artifact 名称中的 `RELEASE_SHA` 与构建时一致，`release.json` 再确认下载到的页面来自本次提交。`app_location` 直接指向预构建的 `dist`，因此使用 `skip_app_build: true`，并把 `output_location` 留空。API 已部署在 Container Apps，`api_location` 也保持为空。[上传预构建前端](https://learn.microsoft.com/en-us/azure/static-web-apps/build-configuration#skip-building-front-end-app)

`Azure/static-web-apps-deploy@v1` 会输出本次部署对应的 `static_web_app_url`，后面的验证直接读取这个输出，不重复写死前端地址。[Action 输出定义](https://github.com/Azure/static-web-apps-deploy/blob/v1/action.yml)

##### 验证本次生产发布

此时后端 Revision 和前端页面都已更新，但 Job 成功还必须以公网响应为准。本项目已有无需登录的车辆列表接口：

```text
GET /cars?page=1&pageSize=1
→ HTTP 200
→ success: true
→ data.items: 数组，可以为空
```

因此可以用它确认 API 已完成启动，不需要为了 CD 另外新增 Health Endpoint。前端同时检查首页入口和 `release.json`，确保访问到的不是旧页面。

在 `Deploy frontend` 后追加最后一个 Step：

```yaml
      - name: Smoke test production
        shell: bash
        env:
          API_URL: ${{ steps.backend.outputs.api_url }}
          FRONTEND_URL: ${{ steps.frontend.outputs.static_web_app_url }}
        run: |
          set -euo pipefail
          test -n "$API_URL"
          test -n "$FRONTEND_URL"

          api_response="$RUNNER_TEMP/smoke-cars.json"
          page_response="$RUNNER_TEMP/smoke-index.html"
          release_response="$RUNNER_TEMP/smoke-release.json"

          for attempt in $(seq 1 12); do
            if curl --fail --silent --show-error --connect-timeout 5 --max-time 15 \
                 "${API_URL%/}/cars?page=1&pageSize=1" -o "$api_response" &&
               jq -e '.success == true and (.data.items | type == "array")' \
                 "$api_response" >/dev/null &&
               curl --fail --silent --show-error --connect-timeout 5 --max-time 15 \
                 "${FRONTEND_URL%/}/" -o "$page_response" &&
               grep -q 'id="root"' "$page_response" &&
               curl --fail --silent --show-error --connect-timeout 5 --max-time 15 \
                 "${FRONTEND_URL%/}/release.json?commit=$RELEASE_SHA" \
                 -o "$release_response" &&
               jq -e --arg commit "$RELEASE_SHA" '.commit == $commit' \
                 "$release_response" >/dev/null; then
              echo "Production smoke checks passed for $RELEASE_SHA"
              exit 0
            fi

            echo "Waiting for production responses: $attempt/12"
            sleep 10
          done

          echo "::error::Production smoke checks failed."
          exit 1
```

`curl --fail` 会把 HTTP 错误转换为命令失败；后续内容检查继续确认 API 返回预期结构、前端入口存在，并且 `release.json` 对应当前 `RELEASE_SHA`。有限重试用于等待服务启动和部署传播，超过次数后 Job 直接失败，不使用 `continue-on-error` 隐藏结果。

最终 `deploy` Job 形成一条连续发布链：

```text
等待同一 RELEASE_SHA 的两份产物
→ 使用官方 Action 更新 API 镜像
→ 上传前端 Artifact
→ 从公网验证 API、页面和版本
```

后端与前端不是原子部署。如果前端上传或冒烟检查失败，Workflow 会保留准确的失败位置，但不会自动回滚已经就绪的后端 Revision；只有最后一个 Step 通过，当前 CD Run 才能视为完整发布。

#### 11.5 执行首次完整 CI/CD 发布

配置完成后，按以下路径执行首次真实发布：

```text
feature/v3-runtime-cicd
→ develop
→ develop 向 main 发起发布 PR
→ main CI
→ CD
```

##### 提交发布 Workflow

先确认当前位于 `feature/v3-runtime-cicd`：

```bash
git branch --show-current
git status --short
```

命令按代码块依次执行；每一块成功且结果符合预期后，再执行下一块。

只提交 `.github/workflows` 中已经完成的 CI/CD 修改，不包含仍在整理的笔记和其他本地文件：

```bash
git add -A -- .github/workflows
git status --short -- .github/workflows
```

暂存结果必须只有本节的三个 Workflow 变化：

```text
D  .github/workflows/azure-static-web-apps-black-coast-04ba93800.yml
A  .github/workflows/cd.yml
M  .github/workflows/ci.yml
```

确认状态正确后再提交；`commit` 失败时，`push` 不会继续：

```bash
git commit -m "ci: add gated production deployment" &&
git push origin feature/v3-runtime-cicd
```

功能分支 Push 只执行 CI。确认 `Backend Build & Tests`、`Frontend Build & Tests` 和 `E2E Tests` 全部通过；此时还不会部署生产环境。

##### 合并到 develop 并创建发布 PR

切换分支前，如果工作区仍有未提交的笔记或其他本地修改，先临时保存：

```bash
git stash push --include-untracked \
  -m "step73-pending-docs-and-local-work" &&
git rev-parse 'stash@{0}' &&
git status --short
```

记录 `git rev-parse` 输出的完整 Stash Commit SHA，后面用 `<STASH_COMMIT>` 表示。此时 `git status --short` 应无输出；如果仍有未提交文件，先停止并检查，不切换分支。

然后把最新 `main` 和功能分支依次汇入 `develop`。任一步失败，后续命令都不会继续：

```bash
git fetch origin &&
git switch develop &&
git pull --ff-only origin develop &&
git merge --no-ff origin/main -m "merge: sync main into develop" &&
git merge --no-ff feature/v3-runtime-cicd \
  -m "merge: add Step 73 deployment workflow" &&
git push origin develop
```

等待 `develop` 的 CI 通过，再在 GitHub 创建发布 PR：

```text
base: main
compare: develop
title: Release Step 73 CI/CD implementation
```

PR 会执行四项门禁检查：

```text
Validate Release Source      Success
Backend Build & Tests        Success
Frontend Build & Tests       Success
E2E Tests                    Success
```

如果 `Validate Release Source` 尚未出现在 Ruleset 的 Required Status Checks 中，等本次 PR 生成检查记录后把它补入，再返回 PR。四项检查全部通过后，使用 `Create a merge commit` 合并；不要删除长期使用的 `develop`，也暂时保留功能分支。

##### 验证 main 自动发布

PR 合并会触发 `main` 的 CI。确认三个测试 Job 全部通过后，CD 应自动开始，并按以下关系执行：

```text
Build Frontend Artifact ─┐
                         ├→ Deploy Production
Build Backend Image  ────┘
```

前两个 Job 为同一个 `RELEASE_SHA` 生成前端 Artifact 和后端镜像；`Deploy Production` 更新后端、上传前端，并执行生产冒烟检查。三个 Job 全部显示 Success，才说明当前代码已经走完完整 CI/CD 流程。

`develop → main` 的发布 PR #1 通过全部必需检查，并以 Merge Commit `f22fb84` 合并到 `main`。随后 `main` CI、两项构建 Job 和 `Deploy Production` 全部成功。

#### 11.6 验证生产环境与 Google 登录

CD 自动冒烟已经验证 API、前端首页和 `release.json`。再从浏览器确认完整用户路径：

- 页面能完成加载，不停留在空白页或全局错误页。
- 车辆查询请求发送到 `.env.production` 指定的生产 API，返回预期 JSON。
- 浏览器没有阻止跨域请求；列表显示真实数据，或正确显示没有车辆的状态。
- 直接访问并刷新 `/login` 等前端路由，仍能打开页面，确认 dist 中的 Static Web Apps 路由配置生效。
- Google 登录按钮正常加载，新 Google 账号可建立 UUcars 会话。
- 同一 Google 账号重复登录使用原有 User，不会生成重复用户。

##### 配置并验证 Google 生产登录

生产登录必须让浏览器与 API 使用同一个 Google OAuth Web Client ID：

| 配置位置 | 配置项 | 值 |
| --- | --- | --- |
| Google Auth Platform | Authorised JavaScript origins | `https://black-coast-04ba93800.7.azurestaticapps.net` |
| `uucars-web/.env.production` | `VITE_GOOGLE_CLIENT_ID` | Google OAuth Web Client ID |
| Azure Container Apps | `GoogleAuth__ClientId` | 同一个 Google OAuth Web Client ID |

`Authorised JavaScript origins` 只填写完整 Origin，不附加 `/login` 等路径。前端 Client ID 会进入浏览器 Bundle；后端使用同一个 Client ID 验证 Google ID Token 的 Audience。

在 Azure Cloud Shell 中写入 Container App 运行时变量：

```bash
az containerapp update \
  --name uucars-api \
  --resource-group uucars-rg \
  --set-env-vars "GoogleAuth__ClientId=<google-client-id>" \
  --output none
```

只查询变量名称，避免在终端或笔记中再次输出值：

```bash
az containerapp show \
  --name uucars-api \
  --resource-group uucars-rg \
  --query "properties.template.containers[0].env[?name=='GoogleAuth__ClientId'].name" \
  --output tsv
```

输出应为：

```text
GoogleAuth__ClientId
```

配置生效后，使用未列入 Google Auth Platform Test users 的新 Google 账号完成实际登录。Azure SQL `Users` 中出现一条新记录，其 `PasswordHash = NULL`、`EmailConfirmed = 1`；同一账号再次登录后没有新增重复 User。该结果符合 Google 对 Sign in with Google 及基础身份 Scope 的 Testing 例外，但不适用于其他敏感或受限 Scope。[Google Auth Platform Audience 规则](https://support.google.com/cloud/answer/15549945)

Azure Static Web Apps 的默认 HTTPS Origin 已加入当前 Web Client，因此本次登录不需要购买自定义域名。当前流程也不请求敏感或受限 Scope，不需要为这些 Scope 提交 OAuth 验证。[Google Web Client Origin 配置](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)

记录本次发布的最小证据：

| 记录项 | 来源 |
| --- | --- |
| 发布 PR 与 main Commit SHA | PR 合并记录 |
| main CI 与 CD Run | GitHub Actions |
| 后端 Image Digest | `Build Backend Image` 输出 |
| 前端 Commit | 线上 `release.json` |
| 生产验证结果 | 冒烟日志和浏览器检查 |
| Google 生产登录 | Authorised Origin、Container App 变量名、新用户记录与重复登录结果 |

##### 恢复首次发布后的工作区

发布成功后，把 `main` 的 Merge Commit 同步回 `develop`，再更新保留的功能分支：

```bash
git fetch origin

git switch main &&
git pull --ff-only origin main

git switch develop &&
git merge --ff-only main
git push origin develop

git switch feature/v3-runtime-cicd &&
git merge --ff-only develop
```

同步后 `main`、`develop` 和保留的功能分支都到达 `f22fb84`。先快进本地 `main`，再从本地 `main` 快进 `develop`，可以明确核对每个分支的位置，并避免为同一次发布创建冗余 Merge Commit。

如果第 11.5 节保存过 Stash，使用记录的准确 Commit SHA 恢复它：

```bash
git stash apply <STASH_COMMIT>
git status --short
```

`git stash apply` 不会删除 Stash 备份。如果恢复时出现冲突，应先停止并处理冲突。确认笔记和其他本地修改完整恢复后，保留当前功能分支，不在本节执行清理操作。

---

### 12. 完成文档与发布收尾

第 11 小节已经验证了从 `main` 到 Azure 的完整发布链路。本节不再引入新的架构或功能，只把工作区、文档、验证结果和长期分支整理到一致状态，为 Step 73 正式收尾。

#### 12.1 核查剩余变更并同步文档

先留在 `feature/v3-runtime-cicd`，确认首次生产发布后剩余的修改都属于 Step 73。这里重点检查 Workflow、环境变量示例、忽略规则和文档，不应再出现业务功能、数据库结构或真实 Secret 的改动。

```bash
git branch --show-current
git status -sb
```

确认：

- 当前位于 `feature/v3-runtime-cicd`。
- 修改仅属于 Step 73，没有混入业务功能或数据库变更。
- Workflow、环境变量示例和忽略规则与最终部署一致。
- Playwright 生成文件已移除并加入忽略规则。
- 仓库中没有真实 Secret。
- `docs/steps_v3.md`、`docs/v3_完整纲要.md`、`README.md` 和 `AGENTS.md` 已同步。

边界确认无误后，再对仓库最终状态执行一次完整验证。

#### 12.2 执行最终本地验证

本节虽然以文档和配置整理为主，但最终提交仍会影响 CI/CD，因此在提交前统一重跑后端、前端和 Compose 配置检查：

```bash
dotnet restore UUcars.sln
dotnet build UUcars.sln --no-restore
dotnet test UUcars.sln --no-build

cd uucars-web
npm ci
npm run lint
npm test -- --run
npm run build
cd ..

docker compose config --quiet
```

任一命令失败都应先修正再继续，避免把已知问题带入最终发布。

#### 12.3 提交收尾修改

确认剩余修改都属于 Step 73 后，使用一个收尾提交即可，不需要再按文档、配置和清理工作拆分多个提交。

```bash
git add -A
git diff --cached --check
git commit -m "chore: complete Step 73 delivery setup"
git push origin feature/v3-runtime-cicd
```

等待该分支的 Backend、Frontend 和 E2E Jobs 全部通过，再进入长期分支合并。

#### 12.4 发布最终收尾提交

将已验证的功能分支合并到 `develop`，随后沿用第 11 小节建立的发布门禁完成 `develop → main` PR：

```bash
git switch develop
git pull --ff-only origin develop
git merge --no-ff feature/v3-runtime-cicd -m "merge: complete Step 73"
git push origin develop
```

`develop` CI 通过后，创建 `develop → main` PR。Required Checks 全部通过后使用 Merge Commit 合并，并确认 `main` 的 CI/CD 成功。

生产环境最终检查：

- 页面、路由刷新和 API 请求正常。
- 密码登录和 Google 登录正常。
- Google 重复登录不会创建重复用户。
- SignalR 实时通知正常。
- 图片、邮件、Redis 和数据库基础功能正常。
- 线上版本对应本次发布提交。

#### 12.5 同步长期分支并清理

最终发布成功后，只需让 `develop` 快进到新的 `main`，再删除已经完成的功能分支。这样两个长期分支保持一致，也不会保留无用的临时工作。

```bash
git fetch origin
git merge --ff-only origin/main
git push origin develop
git branch -d feature/v3-runtime-cicd
git push origin --delete feature/v3-runtime-cicd
git status -sb
```

如果仍保留本步骤创建的临时 Stash，只在确认其中内容已经进入提交后删除；没有 Stash 就直接跳过。

### Step 73 完成状态

```text
✓ 后端、Docker 和 GitHub Actions 的 .NET 运行时版本已统一
✓ 本地配置来源与 API 启动流程已整理并验证
✓ 后端构建、单元测试和集成测试全部通过
✓ 前端 TypeScript、ESLint、组件测试和生产构建全部通过
✓ Playwright 核心业务流程在本地和 CI 中全部通过
✓ Docker 镜像能够构建，Compose 后端环境能够正常启动和响应
✓ GitHub Actions 的 Backend、Frontend 和 E2E Jobs 全部正常运行
✓ main 发布门禁、前后端同提交产物和 Azure 自动部署均已验证
✓ 生产环境页面、API、Google 登录、SignalR 及外部服务运行正常
✓ Step 73 配置和文档已同步，长期分支与临时工作已完成清理
```

## Step 74 · Bundle 优化与 Web Vitals

### Step 74 目标

Step 73 已经打通并验证了从源码检查到 Azure 生产部署的完整交付路径。不过，应用能够可靠发布，只说明构建产物可以到达生产环境；当用户真正打开网站时，浏览器需要下载多少资源、页面多快显示主要内容以及何时能够稳定交互，仍然需要单独验证。

Step 74 从交付终点继续向用户侧推进，以一条连续的访问路径作为分析载体：

```text
首次进入首页
→ 浏览车辆列表
→ 打开车辆详情
→ 按需进入其他功能页面
```

在这条路径中，浏览器需要取得并处理页面代码、样式、接口数据和图片等资源。资源的体积、加载时机和处理顺序共同决定用户何时看到内容、页面是否保持稳定，以及操作后能否及时获得反馈。因此，前端性能不能只根据源码结构或单个文件大小判断，也不能在测量前直接认定某一种资源就是瓶颈。

本步骤先在固定条件下记录 Production Build、浏览器加载过程和 Web Vitals Baseline，再沿同一条访问路径定位实际问题。只有测量结果能够说明收益时，才实施范围最小、原因明确的优化；完成修改后，再用相同条件重新测量，并通过现有测试确认功能和交互没有回退。

Step 74 不增加业务功能，不重建交付基础设施，也不为了追求单一性能分数引入额外架构。它的目标是在保留现有业务行为的前提下，形成一套可以复查的前端性能优化过程，并将验证后的改动沿 Step 73 建立的 CI/CD 路径发布到生产环境。



### 1. 准备功能分支

Step 74 需要比较同一项目在优化前后的表现，因此先固定开发基线，并把本步骤的测量、代码修改和验证记录放在独立功能分支中。这样后续出现差异时，可以明确判断它是否来自本步骤。

#### 1.1 检查 Step 73 完成状态

Step 74 会继续使用 Step 73 建立的 CI/CD 路径。创建新分支前，先确认 Step 73 的发布提交已经同步到两个长期分支，并且旧功能分支已经完成清理：

```bash
git fetch origin --prune
git status --short --branch
git log --oneline --decorate -n 8
git branch --list "feature/v3-runtime-cicd"
git branch --remotes --list "origin/feature/v3-runtime-cicd"
```

检查结果：

```text
main、develop、origin/main、origin/develop
→ f005a15 Merge pull request #2 from Robert-J-WANG/develop

Step 73 最终收尾合并
→ 612fb18 merge: complete Step 73

feature/v3-runtime-cicd
→ 本地和远端跟踪引用均已清理
```

`git fetch origin --prune` 更新远端跟踪引用，同时移除远端已经删除的分支引用。检查结果表明，Step 73 的发布 Merge Commit 已经同步回 `develop`，不会再从发布前的旧提交开始 Step 74。

Step 73 的 Required Checks、`main` CI、Azure CD、Production Smoke Test 和 `release.json` 已在上一步完成验证。结合当前 Git 状态，`f005a15` 可以作为 Step 74 的开发基线。

#### 1.2 创建并验证 Step 74 功能分支

确认工作区没有混入其他任务的修改后，从已经包含 Step 73 发布结果的 `develop` 创建功能分支：

```bash
git status --short --branch
git switch develop
git pull --ff-only origin develop
git switch -c feature/v3-frontend-performance
git push -u origin feature/v3-frontend-performance
```

`git pull --ff-only` 保证本地 `develop` 只接受快进更新，不在准备阶段产生额外 Merge Commit。`git push -u` 建立本地分支与远端同名分支的跟踪关系。

创建后检查分支起点和跟踪状态：

```bash
git status --short --branch
git branch --verbose --verbose
git log -1 --oneline --decorate
```

预期状态：

```text
feature/v3-frontend-performance
→ 跟踪 origin/feature/v3-frontend-performance
→ 基于 f005a15
```

### 2. 建立性能测量规则

优化前后的性能数据只有在测量对象、访问路径和测试条件一致时才具有可比性。记录 Baseline 前，先固定比较场景、控制条件和证据记录方式。

#### 2.1 固定比较场景

前后测量使用三个可以重复的访问场景：

```text
直接访问首页 /
→ 观察用户首次进入网站时需要加载的内容

直接访问车辆详情页 /cars/:id
→ 观察详情页作为入口时的代码、数据和图片加载

从首页进入同一车辆详情页
→ 观察客户端导航期间新增的页面资源和加载反馈
```

三个场景分别覆盖首页初始加载、详情页初始加载和站内导航，不能用其中一个场景的结果代替另外两个。Baseline 开始前选择一辆已发布且图片完整的车辆，优化前后始终使用同一个详情页 URL，避免车辆内容和图片数量变化干扰比较。其他页面不承担主要前后测量；只有 Bundle 或 Network 证据显示其影响初始加载时，才增加针对性检查。

#### 2.2 固定比较条件

测量对象是 Production Build。Vite Development Server 包含 HMR 和开发阶段的模块加载行为，不适合作为最终构建产物的性能依据。优化前后应分别重新构建各自源码，但使用相同的 Build、Preview 和浏览器测量方式。

前后测量保持以下条件一致：

- 同一台开发电脑；
- 同一 Chrome 版本和无扩展的测试 Profile；
- 相同 viewport、Lighthouse 设备模式和网络限制；
- 相同页面 URL、车辆数据和进入路径；
- 相同缓存状态。

直接访问场景使用禁用浏览器缓存后的重新加载。站内导航场景先打开首页，再清空 Network 记录并点击同一辆车。两次比较必须复现同一种进入方式，不能把详情页直接加载和首页跳转的数据放在一起比较。

首页和详情页各连续运行三次 Lighthouse Navigation 测量，保留三次原始结果，并分别计算 Performance、LCP、CLS 和 TBT 的中位数。页面内容未正常加载、API 请求失败或测试条件发生变化时，该次结果无效，恢复相同条件后重新测量。

#### 2.3 固定记录和解释方式

每次测量都沿同一条证据链记录：

```text
代码状态
→ HEAD Commit 和相关工作区修改

构建结果
→ 入口资源、页面 Chunk、文件体积和主要模块组成

页面访问
→ 请求资源、传输体积、加载顺序和关键图片

实验室结果
→ Performance、LCP、CLS、TBT、LCP 元素和主要诊断
```

这四组记录依次说明“测量的是哪份代码、生成了什么、浏览器实际加载了什么、页面最终表现如何”。代码状态和测试条件一致时，它们才能共同解释前后差异。

LCP 除了数值还要记录对应元素，才能判断变化来自 Hero、车辆图片还是其他首屏内容。CLS 只反映本次实验室加载期间观察到的布局移动；TBT 用来辅助判断加载阶段的主线程阻塞，不能当作真实用户 INP。Lighthouse Performance 分数只作为汇总参考，不代表生产用户的实际体验。



### 3. 记录优化前 Baseline

Baseline 要描述当前页面真实的加载状态，因此先保存构建产物，再查看模块组成，最后用同一份普通 Production Build 完成浏览器测量。路由导入和图片加载策略在整组记录完成前保持不变，确保各项 Baseline 结果来自同一份代码和相同的测量条件。

正式记录前先整理发布输入：删除没有代码引用的 `public/1.svg`，并通过 `prebuild` 调用一个不依赖第三方包的 Node.js 脚本，在每次 Production Build 前递归清理 `public` 下的 `.DS_Store`。这是因为 `.gitignore` 只能阻止 Git 跟踪文件，不能阻止 Vite 将 `public` 内容复制到 `dist`。使用 Node.js 24 重新构建后，发布目录中只保留预期文件；清理修改固定在 `1b4a8fa`，后续 Baseline 从该提交开始记录。

#### 3.1 保存当前 Production Build 结果

先记录源码状态并执行前端 Production Build：

```bash
git rev-parse --short HEAD
git status --short

cd uucars-web
VITE_API_BASE_URL=http://localhost:5065 npm run build
```

`VITE_API_BASE_URL` 在构建阶段写入前端产物。这里显式使用本地 API，避免本地测量连接到 `.env.production` 中的 Azure 地址。

Vite Build 输出提供资源文件名、原始大小和 gzip 大小。执行后填写第一组 Baseline 记录：

| Build Baseline | 实际结果 |
| --- | --- |
| HEAD Commit 与相关工作区修改 | `1b4a8fa`；前端源码无未提交修改 |
| Build 结果 | 成功；`prebuild` 正常执行，Vite `8.3.3` 共转换 `2703` 个模块 |
| 入口 JavaScript 名称、原始大小、gzip 大小 | `index-P-73-3G8.js`；`1,230.01 kB`；gzip `366.33 kB` |
| CSS 名称、原始大小、gzip 大小 | `index-CAmaLt_f.css`；`42.12 kB`；gzip `8.63 kB` |
| 主要图片和字体资源 | `hero-bg-CDjpd0E3.jpg`：`241.59 kB`；`seller-banner-DujkCyC4.jpg`：`405.03 kB`；本次构建未输出独立字体文件 |
| JavaScript Chunk 数量与大 Chunk 警告 | `1` 个 JavaScript Chunk；入口文件超过 minify 后 `500 kB` 的警告阈值 |

Build 耗时反映本机的构建速度，不代表浏览器加载性能，因此不纳入前后性能比较。

#### 3.2 核对 `dist` 的发布内容

Vite 输出只汇总主要资源，继续查看完整目录：

```bash
find dist -type f -print | sort
```

`dist` 应包含入口 HTML、构建生成的 JavaScript、CSS 和图片，以及从 `public` 复制的站点图标和 Azure Static Web Apps 配置。实际核对结果如下：

| 发布内容 | 实际结果 |
| --- | --- |
| 入口和构建资源 | `index.html`、`1` 个 JavaScript、`1` 个 CSS、`2` 张图片 |
| 公共静态文件 | `favicon.svg`、`staticwebapp.config.json` |
| 缺失或意外文件 | 无 |
| Bundle 分析报告 | 未生成 |

当前目录只包含应用运行和部署需要的文件，可以作为后续浏览器测量使用的普通 Production Artifact。Bundle 分析报告属于本地诊断文件，仅在显式启用分析构建时生成。

#### 3.3 接入按需启用的 Bundle 分析

构建日志能够说明每个文件有多大，但不能解释入口文件由哪些页面和依赖组成。这里使用 `rollup-plugin-visualizer` 补充模块级证据：该工具支持 Vite 与 Rolldown，要求 Node.js 22 或更高版本，符合当前 Vite 8 和 Node.js 24 环境。它只作为 dev dependency 参与构建分析，不进入浏览器运行时代码。

安装已经核对兼容性的版本：

```bash
npm install -D rollup-plugin-visualizer@7.1.1
```

安装后，在 `uucars-web/vite.config.ts` 中加入按环境变量启用的分析插件：

```ts
import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// 新增
import type { PluginOption } from "vite";
import { visualizer } from "rollup-plugin-visualizer";

import path from "node:path";

// 新增
const plugins: PluginOption[] = [react(), tailwindcss()];

if (process.env.ANALYZE_BUNDLE === "true") {
  plugins.push(
    visualizer({
      filename: "dist/bundle-report.html",
      template: "treemap",
      gzipSize: true,
      brotliSize: true,
      open: false,
    }) as PluginOption,
  );
}

export default defineConfig({
    // 使用新的plugins
  plugins,
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    globals: true,
    exclude: [...configDefaults.exclude, "e2e/**"],
  },
});
```

插件放在现有插件之后，只在 `ANALYZE_BUNDLE=true` 时运行。本阶段使用构建模块图比较模块组成和相对大小，并计算 gzip 和 Brotli 大小，不额外生成 Source Map。普通 `npm run build`、Frontend CI 和 CD Build 没有设置这个变量，因此不会生成报告。

#### 3.4 生成并阅读优化前 Bundle Report

执行一次分析构建：

```bash
ANALYZE_BUNDLE=true VITE_API_BASE_URL=http://localhost:5065 npm run build
```

用浏览器打开 `dist/bundle-report.html`。先从顶层 Chunk 确认构建边界，再展开入口文件，填写第二组 Baseline 记录：

| Bundle Baseline | 实际结果 |
| --- | --- |
| 顶层 Chunk 及其边界 | 只有 `assets/index-P-73-3G8.js` 一个顶层 JavaScript Chunk；应用代码和第三方依赖均位于该入口中，没有形成路由级边界 |
| 入口中的 Router、Layout 和主要共享组件 | `router.tsx`、`Layout.tsx`、`AuthInitializer`、`ProtectedRoute`、`AdminRoute`、`ErrorBoundary` 和 `NotificationBell` 均进入入口 Chunk |
| 进入初始入口的页面模块 | Router 静态导入的 `18` 个页面模块全部进入入口，包括认证、首页与详情、个人中心和 Admin 页面；访问首页前已经打包其他路由页面代码 |
| 随入口提前打包的页面专用依赖 | Admin Dashboard 使用的 Recharts 及 D3 相关模块、车辆表单使用的 dnd-kit、轮播使用的 Embla，以及表单使用的 React Hook Form 和 Zod 均随入口打包 |
| 占据主要体积的项目模块和第三方依赖 | 项目模块中较大的包括 `AdminDashboardPage.tsx`（约 `13.5 kB`）、`Layout.tsx`（约 `12.6 kB`）、`CarDetailPage.tsx`（约 `10.8 kB`）和 `RegisterPage.tsx`（约 `10.4 kB`）；第三方依赖中 Recharts（约 `568.1 kB`）、React DOM（约 `449.0 kB`）和 React Router（约 `207.3 kB`）占比最明显 |
| 已有独立 Chunk 及其来源 | 无独立 JavaScript Chunk；报告只显示入口 `index-P-73-3G8.js` |
| 重复模块证据 | 未发现跨 Chunk 重复模块；当前只有一个 JavaScript Chunk，报告中的每个模块均只映射到该入口 |

模块是否“较大”必须根据报告中的相对占比判断，不能只根据依赖名称推测。最终 Chunk 的文件大小和 gzip 大小以 Vite Build 输出为准；报告中的模块大小用于解释 Chunk 的组成，不能相加后当作最终文件体积。`bundle-report.html` 位于已经被 `.gitignore` 排除的 `dist` 中，只保留必要结论，不提交报告文件。

分析完成后重新运行不带分析变量的普通 Build。Vite 会清理并重建 `dist`，随后用于 Preview 的产物不会包含分析报告：

```bash
VITE_API_BASE_URL=http://localhost:5065 npm run build
```

#### 3.5 记录首页首次访问

使用两个终端启动本地 API，并预览第 3.4 节最后重新生成的普通 Production Build：

终端一在仓库根目录运行：

```bash
dotnet run --project UUcars.API --launch-profile http
```

终端二在 `uucars-web` 目录运行：

```bash
npm run preview -- --host localhost --port 5173 --strictPort
```

Preview 使用 `http://localhost:5173`，与当前 Development CORS 允许的 Origin 一致。浏览器使用固定的未登录测试 Profile，并在优化前后复用以下条件：

| 浏览器测量条件 | Baseline |
| --- | --- |
| Chrome 版本 | `155.0.8059.41` |
| viewport 宽度 × 高度 | `390 × 844` CSS px（Chrome DevTools `Responsive`） |
| Network Throttling | `Fast 4G`；启用 `Disable cache` |
| 固定车辆 ID 与详情页 URL | `7003`；`http://localhost:5173/cars/7003` |

在 DevTools Network 中清空记录后直接访问首页，完成一次冷加载记录：

```text
http://localhost:5173/
```

Network 记录用于核对入口资源、首页 API 和图片的加载顺序及传输大小。随后在相同条件下使用 Performance 面板的 Reload Recording 重新加载首页，记录 LCP 和 Layout Shift。Network 与 Performance 来自两次条件相同的加载，不把两个时间轴上的时间点合并比较。

实测结果如下：

| 首页 Baseline | 实际结果 |
| --- | --- |
| 页面总请求与传输量 | 18 个请求；传输 `2.4 MB`；资源量 `3.5 MB`；Finish `3.06 s`；DOMContentLoaded `829 ms`；Load `830 ms` |
| 初始下载的 JavaScript 文件及传输大小 | 应用入口 `index-P-73-3G8.js`：`364 kB`、`535 ms`；Google Identity Services `client`：`102 kB`、`795 ms`；合计 `466 kB` |
| 页面专用代码是否包含在初始下载中 | 是；初始加载只有一个应用 JavaScript Chunk，其他路由页面及其依赖仍包含在入口文件中 |
| 首页 API 的启动位置 | 入口脚本执行后出现两次相同的 `GET /cars?page=1&pageSize=6`；均返回 `200`，各传输 `2.9 kB`、耗时 `183 ms` 与 `189 ms` |
| Hero 与车辆图片的请求顺序 | Hero 和 Seller Banner 在页面初始化阶段请求；首页车辆 API 返回后开始请求 6 张车辆封面 |
| 初次加载的图片 | 共 8 张：Hero `242 kB`、Seller Banner `405 kB`，以及 6 张车辆封面 `214 kB`、`213 kB`、`234 kB`、`172 kB`、`207 kB`、`191 kB`；图片合计传输 `1,877 kB` |
| 首屏以下车辆图片是否立即下载 | 是；首次加载已经请求全部 6 张车辆封面，滚动到页面底部后没有新增图片请求 |
| LCP | `2.84 s`；LCP 元素为 `hero-bg-CDjpd0E3.jpg` |
| LCP 分解 | TTFB `7 ms`；资源加载延迟 `902 ms`；资源加载耗时 `1,885 ms`；元素渲染延迟 `43 ms` |
| Layout Shift | CLS `0.13`；最明显的偏移簇约发生在 `1.14 s`，DevTools 标出的主要来源为两项 Web Font |

这组数据表明，当前首页的主要加载成本来自图片和单一入口脚本。Hero 图片是本次记录的 LCP 元素，其资源加载延迟和下载耗时占据了大部分 LCP 时间；同时，首屏以下的车辆图片也在首次加载时全部请求。字体引起了可观察的布局偏移。重复的车辆列表请求和这些加载现象将在完成全部 Baseline 后统一分析，本节只保留优化前事实。

#### 3.6 记录车辆详情的两种进入方式

详情页使用第 3.5 节固定的车辆 `7003`。分别记录直接访问和从首页点击进入，才能区分完整冷加载与站内导航实际新增的成本。

```text
http://localhost:5173/cars/7003
```

直接访问时，在与首页相同的 viewport、`Fast 4G` 和 `Disable cache` 条件下清空 Network 记录后加载详情页，再使用 Performance Reload Recording 测量 LCP 和 CLS：

| 直接访问详情页 Baseline | 实际结果 |
| --- | --- |
| 请求总量与传输量 | 14 个请求；传输 `1.4 MB`；资源量 `2.5 MB`；Finish `2.21 s`；DOMContentLoaded `943 ms`；Load `944 ms` |
| 初始 JavaScript | 应用入口 `index-P-73-3G8.js`：`364 kB`、`540 ms`；Google Identity Services `client`：`102 kB`、`705 ms`；没有详情页专用 Chunk |
| 车辆详情 API | `GET /cars/7003`：`200`、`1.5 kB`、`168 ms` |
| 主图与缩略图请求 | 5 张车辆图片均在初始加载中请求：主图 `191 kB`，4 张缩略图对应图片为 `165 kB`、`188 kB`、`192 kB`、`87.3 kB` |
| LCP | `2.16 s`；LCP 元素为主图 `152f8b93-9257-438d-98df-0f48fb1205c1.jpg` |
| LCP 分解 | TTFB `7 ms`；资源加载延迟 `1,088 ms`；资源加载耗时 `1,012 ms`；元素渲染延迟 `49 ms` |
| Layout Shift | CLS `0.06`；最严重的偏移簇约发生在 `1.11 s`，DevTools 未能识别具体偏移来源 |

随后重新加载首页，等待首页完整加载后清空 Network 记录，再点击车辆 `7003`。这次记录只包含客户端导航后新增的请求：

| 从首页进入详情页 Baseline | 实际结果 |
| --- | --- |
| 新增请求与传输量 | 6 个请求；传输 `635 kB` |
| 新增 JavaScript 或 Chunk | 无；详情页代码仍在已加载的入口 Chunk 中 |
| 车辆详情 API | `GET /cars/7003`：`200`、`1.5 kB`、`179 ms` |
| 新增图片请求 | 4 张非封面车辆图片：`165 kB`、`188 kB`、`192 kB`、`87.3 kB`。主图已在首页车辆卡片中加载，因此没有再次请求 |
| 导航时的加载反馈 | 未观察到详情区域短暂空白 |
| 图廊布局稳定性 | 主图和缩略图出现后没有观察到明显跳动、撑开或错位 |

直接访问的 LCP 由车辆主图决定，且大部分时间位于资源发现前的等待和图片下载；站内导航则避免了重新下载应用入口和主图，但仍会请求详情所需的其余 4 张图片。直接访问中记录到的 CLS 与站内导航时图廊未出现明显跳动是两项不同证据，不能视为同一结论。

#### 3.7 记录优化前 Lighthouse

按照第 2.2 节的三轮测量规则，在 Chrome Lighthouse 中固定使用以下设置：

- Mode：Navigation；
- Device：Mobile；
- Category：Performance；
- 启用 `Clear storage`；
- Throttling：`Simulated throttling (default)`；报告显示为 Emulated Moto G Power 和 Slow 4G throttling。

`Clear storage` 是 Lighthouse 自己的首次访问控制，不能用 Network 面板的 `Disable cache` 代替。Lighthouse 的 Mobile 测试使用自己的模拟装置和视口；第 3.5、3.6 节手动 Network 与 Performance 记录使用的 `390 × 844` Device Toolbar 条件，不会改变 Lighthouse 测量窗口。

对首页 `/` 与详情页 `/cars/7003` 各执行三次 Navigation 测量。原始结果如下：

| 页面 | 轮次 | Performance | FCP（s） | LCP（s） | TBT（ms） | CLS | Speed Index（s） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `/` | 1 | 58 | 3.6 | 7.5 | 250 | 0.134 | 4.1 |
| `/` | 2 | 56 | 3.6 | 7.4 | 240 | 0.158 | 4.1 |
| `/` | 3 | 55 | 3.6 | 7.7 | 300 | 0.134 | 4.1 |
| `/cars/7003` | 1 | 62 | 3.6 | 11.0 | 210 | 0.071 | 3.6 |
| `/cars/7003` | 2 | 63 | 3.6 | 10.7 | 190 | 0.071 | 3.6 |
| `/cars/7003` | 3 | 63 | 3.6 | 11.0 | 190 | 0.071 | 3.7 |

三次结果按页面分别取中位数：

| 页面 | Performance 中位数 | FCP 中位数（s） | LCP 中位数（s） | TBT 中位数（ms） | CLS 中位数 | Speed Index 中位数（s） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `/` | 56 | 3.6 | 7.5 | 250 | 0.134 | 4.1 |
| `/cars/7003` | 63 | 3.6 | 11.0 | 190 | 0.071 | 3.6 |

Lighthouse 的主要诊断与前两节的资源记录相互印证：

| 页面 | 与资源记录对应的主要诊断 |
| --- | --- |
| `/` | Render-blocking requests 估算节省 `600 ms`；Improve image delivery 估算节省 `1,014 KiB`；Use efficient cache lifetimes 估算节省 `1,201 KiB`；Reduce unused JavaScript 估算节省 `325 KiB`；Minimize main-thread work `2.9 s`；8 个 long tasks；46 个非合成动画元素 |
| `/cars/7003` | Render-blocking requests 估算节省 `600 ms`；Use efficient cache lifetimes 估算节省 `804 KiB`；Improve image delivery 估算节省 `725 KiB`；Reduce unused JavaScript 估算节省 `327 KiB`；7 个 long tasks；CLS、LCP breakdown 与 3rd parties 审计通过 |

首页的 LCP 资源在第 3.5 节记录为 Hero 图片 `hero-bg-CDjpd0E3.jpg`；详情页的 LCP 资源在第 3.6 节记录为主图 `152f8b93-9257-438d-98df-0f48fb1205c1.jpg`。Lighthouse 的三次结果构成数值基线；单次分数波动、没有资源证据支持的笼统建议，以及无法在相同条件下复现的现象，不作为优化依据。



### 4. 确定实际性能问题

第 3 节已经从 Production Build、Bundle Report、Network、Performance 和 Lighthouse 五个角度记录了同一份优化前代码。本节只解释这些证据能够确认的问题，并区分已经成立的结论、尚需进一步判断的线索和没有证据支持的假设。具体修改方式仍需在进入相应实施阶段后选择，当前候选方案不是既定结果。

DevTools Performance 与 Lighthouse 使用不同的设备和网络条件，因此只在各自相同的方法内比较优化前后结果；LCP 元素继续以保存了资源证据的 Performance Recording 为准。

#### 4.1 分析初始代码边界

当前 `router.tsx` 静态导入全部 `18` 个页面模块。Vite 因此只生成一个 `1,230.01 kB`、gzip `366.33 kB` 的 JavaScript Chunk；浏览器在渲染首页路由前必须先下载包含这些模块的完整入口。Tree Shaking 可以移除未被引用的导出，但不能把已经被 Router 静态引用的完整页面自动变成按路由下载。

首页首次渲染所需职责与当前入口内容并不相同：

| 类别 | 首页首次访问是否需要 | 当前入口状态 |
| --- | --- | --- |
| React、React DOM、React Router、TanStack Query、Axios、Zustand、`AuthInitializer`、`ErrorBoundary` | 需要 | 它们负责应用启动、路由、请求缓存、认证恢复和错误反馈，属于共享运行职责 |
| `Layout`、首页、Hero、筛选、分页、车辆卡片和 Latest Carousel | 需要 | 这些模块直接组成匿名首页；Embla 由首页轮播使用 |
| 认证与账号恢复页面 | 首页不需要 | 登录、注册、邮箱验证和密码恢复页面均由 Router 静态导入；其中表单页面还会带入 React Hook Form、Zod 和 Google 登录组件 |
| 创建和编辑车辆页面 | 首页不需要 | 它们通过 `ImagePicker`、`ImageUploader` 间接带入 dnd-kit |
| Profile 及订单、收藏、车辆管理页面 | 首页不需要 | 这些页面只有登录后进入，但目前仍位于匿名首页的单一入口 Chunk |
| Admin 页面 | 首页不需要 | `AdminDashboardPage` 静态导入 Recharts；Bundle Report 中 Recharts 约 `568.1 kB`，是最明显的页面专用模块组 |

这个差异与 Lighthouse 的 unused JavaScript 诊断一致：首页估算可减少 `325 KiB`，详情页估算可减少 `327 KiB`。估算值不能直接当作最终可节省体积，但结合“单一 Chunk + 全部页面静态导入”的模块证据，可以确认当前入口承担了超出首次访问需要的页面代码。问题在于代码边界与用户访问路径不匹配，而不是 JavaScript 文件数量本身太少。

首页还存在一项与 Chunk 无关的重复工作。`HomePage` 和 `LatestCarousel` 都调用：

```text
GET /cars?page=1&pageSize=6
```

两个查询分别使用 `cars` 和 `cars-latest-carousel` Query Key，TanStack Query 会把它们视为不同数据，因此冷加载中实际发出了两次请求。两次响应各为 `2.9 kB`，传输体积不大，但在当前无筛选、第一页的首页场景中，请求参数和返回数据相同。这可以确认存在两次结果重合的数据读取；是否应该合并，还需要判断列表与轮播是否属于同一项数据职责。

#### 4.2 界定代码拆分范围

源码中的依赖路径进一步说明，最明确的页面专用负担来自 `AdminDashboardPage` 引入的 Recharts，以及创建、编辑车辆流程引入的 dnd-kit。Profile 和账号页面也不参与匿名首页渲染，但没有出现同等规模的专用依赖，因此不能仅凭“当前页面不使用”就把所有路由全部拆分。

Google Provider 还有独立的 Network 证据：匿名访问首页和详情页时都会下载约 `102 kB` 的 Google Identity Services `client`，而 Google 登录按钮只出现在 Login 和 Register。全局 Provider 因而使公开浏览路径承担了与当前页面无关的第三方脚本请求，调整范围必须同时保留 Google 登录和 Client ID 配置检查。

车辆详情页是公开核心路径，页面模块约 `10.8 kB`，也没有明显的大型专用依赖；SignalR 则缺少足以证明其属于主要体积来源的证据。当前范围因此聚焦 Admin、车辆表单和 Google 认证路径，不加入 `manualChunks`，也不逐个拆分其余页面。

#### 4.3 分析图片加载

首页和详情页的图片问题不是同一种加载路径，必须分别判断。

**首页。** Hero `hero-bg-CDjpd0E3.jpg` 是 Performance 记录中的 LCP 元素，传输 `242 kB`。其 LCP 分解中资源加载延迟为 `902 ms`、下载耗时为 `1,885 ms`，说明首屏主要内容同时受到图片发现时机和传输时间影响。由于同一次记录不能证明延迟主要来自哪一部分，本节只能确认 Hero 是需要优先调查的关键资源，不能直接断定某一种资源提示一定有效。

首页其余图片需要按是否在首屏可见分别处理。Seller Banner 在 `390 px` 宽度下由 CSS 隐藏，冷加载仍请求了这张 `405 kB` 图片；车辆轮播和列表位于 Hero 之后，冷加载也请求了全部 6 张封面，共计使图片传输达到 `1,877 kB`。滚动到底部后图片数量没有变化，证明当前没有在滚动时再按需请求图片，但“位于 Hero 之后”不等于所有车辆图片在每种视口下都位于首屏之外。

`SellerBanner`、`CarCard` 和 `CarCardHorizontal` 当前均未设置 `loading` 属性。轮播和列表复用相同封面 URL，浏览器没有重复传输同一文件，因此这里的问题不是同一张图片下载两遍，而是不可见或尚未需要的图片也在首次加载期间参与网络竞争。哪些图片在不同视口中属于首屏内容，仍需在修改前逐一确认。

**车辆详情。** 主图 `152f8b93-9257-438d-98df-0f48fb1205c1.jpg` 是详情页 LCP 元素。当前 `ImageGallery` 同时渲染主图和全部缩略图，因而直接访问时 5 张原始 R2 图片全部开始请求；主图 `191 kB` 之外的 4 张图片合计约 `632 kB`。Lighthouse 详情页的 LCP 中位数达到 `11.0 s`，并估算图片交付可减少 `725 KiB`。这些证据确认主图正在与未作为当前主图展示的其他原图竞争网络资源，但尚未说明应当采用哪一种请求顺序或缩略图实现。

现有证据没有把图片布局识别为主要 CLS 来源。`CarCard` 使用 `aspect-[4/3]`，`ImageGallery` 主图使用 `aspectRatio: "4 / 3"`，缩略图按钮固定为 `72 × 54`；实际站内导航也没有观察到图廊撑开或错位。稳定的现有图片容器属于修改时必须保留的行为，但不能据此声称所有 CLS 已经由图片尺寸解决。

与图片布局相比，Performance 将 Web Font 列为首页 CLS `0.13` 的偏移线索；详情页 CLS 为 `0.06`，Lighthouse 中位数为 `0.071`。`index.css` 确实在顶部通过远程 `@import` 加载 Google Fonts，但 Lighthouse 给出约 `600 ms` 的 Render-blocking requests 估算时，本次没有保存对应的具体资源清单，不能把全部时间直接归因于字体。字体目前只能作为待进一步验证的线索，不能列为已经确认的优化目标。

#### 4.4 确认优化范围

综合以上分析，当前已经确认两组需要修改的问题：初始入口包含与公开浏览无关的页面代码和 Google 脚本；首页与详情页的关键图片在首次加载期间与其他图片竞争网络资源。首页的两次车辆请求同样有运行记录支持，但是否属于应当消除的重复仍取决于列表和轮播的数据职责，需要在选择实现时再判断。

另一方面，现有证据不能证明车辆详情页代码、图片尺寸、SignalR 或字体是当前主要瓶颈。它们不能仅凭静态依赖、单次诊断或一般性能建议被加入修改范围。任何改动仍需限制在已经确认的问题内，并由实际构建、请求和性能结果判断是否有效。



### 5. 优化初始 JavaScript 加载

第 4 节确认了两类代码交付问题：匿名首页会取得尚未访问的业务页面代码，并且会加载只供登录和注册使用的 Google Client。同时，Network 中还出现了两次参数相同的第一页车辆请求。请求重复是需要分析的现象，但仅凭参数相同，还不能断定两个界面必须共用同一份查询状态。

本节先缩小初始 JavaScript 和第三方脚本的加载范围，再根据轮播图与车辆列表各自的职责判断是否应该合并查询。图片交付属于另一类问题，不在这里同时修改，避免不同类型的变化互相干扰。

#### 5.1 理解路由 Lazy Loading 如何工作

改动前，`router.tsx` 在文件顶部使用 Static Import：

```tsx
import AdminDashboardPage from "@/pages/AdminDashboardPage";
```

Static Import 会在模块加载时建立固定依赖。Vite 构建入口时会沿着这条关系继续收集页面及其依赖，因此即使用户只打开首页，`AdminDashboardPage` 使用的 Recharts 仍有机会进入初始代码。React Router 只能决定当前渲染哪个路由元素，不能撤销已经发生的导入。

Dynamic Import 把模块地址放进 `import()` 函数调用中：

```tsx
import("@/pages/AdminDashboardPage");
```

执行 `import()` 会返回一个 Promise，并在这时取得对应模块。Vite 和 Rolldown 会把这个位置视为代码拆分边界，使页面代码有机会离开初始入口。路由配置需要的是 React 组件而不是 Promise，因此还需要 `React.lazy()` 把异步模块转换成可渲染的组件。

`React.lazy()` 接收一个执行 Dynamic Import 的函数，并返回可以像普通组件一样使用的 Lazy Component：

```tsx
const AdminDashboardPage = lazy(
  () => import("@/pages/AdminDashboardPage"),
);
```

创建这个变量时不会立即取得页面模块。React 第一次尝试渲染 `<AdminDashboardPage />` 时，`lazy()` 才执行传入的函数；Promise 完成以前，组件还不能产生页面内容。Promise 成功后，`lazy()` 会把模块的 Default Export 作为页面组件，当前页面的导出方式符合这个要求。

这段等待不能直接留白。React 提供的 `Suspense` 可以为尚未完成渲染的 Lazy Component 显示临时内容：

```tsx
<Suspense fallback={<RouteLoading />}>
  <AdminDashboardPage />
</Suspense>
```

React 尝试渲染 `Suspense` 的子组件时，如果 Lazy Component 仍在等待模块，`Suspense` 就暂时显示 `fallback`；模块取得成功后，再用真正页面替换这段反馈。它在这里处理的是页面代码等待，不会自动处理普通 `useEffect`、任意 API 请求或加载失败。

React Router 的 `route.lazy` 也能延迟取得路由代码，但需要把页面导出适配成路由模块使用的 `Component`、`ErrorBoundary` 等配置。当前项目已经用 `element` 组织集中式路由树，并通过包装函数复用错误边界。`React.lazy()` 可以保留这些结构，因此本次选择它作为改动较小的方案。

Dynamic Import 只建立拆分机会，不保证每个页面最终对应一个独立 Chunk。Bundler 仍可能提取共享模块或合并较小模块，实际结果必须由新的 Bundle Report 确认。

#### 5.2 确定拆分边界与决策点

Lazy Loading 没有消除页面代码，只是把下载时机从应用启动移到首次访问对应页面。拆分过多会增加请求和维护边界，因此本次只处理已有证据支持的页面：

| 处理方式 | 页面或组件 | 原因 |
| --- | --- | --- |
| 改为 Lazy Component | `AdminPage`、`AdminDashboardPage`、`AdminPendingPage` | 只服务 Admin 路径，其中 Dashboard 使用 Recharts |
| 改为 Lazy Component | `CreateCarPage`、`EditCarPage` | 只服务车辆创建和编辑流程，并会使用 dnd-kit 相关代码 |
| 改为 Lazy Component | `LoginPage`、`RegisterPage`、`GoogleAuthLayout` | Google 登录只属于登录和注册路径 |
| 保持 Static Import | `HomePage`、`CarDetailPage`、`NotFoundPage` | 首页是当前初始入口；详情页是公开核心路径且没有明显的大型专用依赖；404 页面很小 |
| 保持 Static Import | Profile、邮箱验证和密码恢复页面 | 当前证据没有显示它们是主要体积来源，不为扩大拆分范围而增加改动 |
| 保持 Static Import | `Layout`、`ProtectedRoute`、`AdminRoute`、`AuthInitializer` | 它们负责共享布局、访问控制和启动时的认证恢复 |

这个边界直接针对 Recharts、dnd-kit 和 Google Client，不引入 `manualChunks`，也不为了增加 Chunk 数量而拆分所有页面。

#### 5.3 为路由模块补充等待反馈并复用现有错误边界

页面改成 Lazy Component 后，首次进入该路由时可能短暂等待模块。第 5.1 节中的 `Suspense` 需要一个实际的 `fallback` 组件来说明“页面代码仍在加载”；项目现有的 Error Boundary 只处理失败，不能代替正常等待状态。

##### 区分认证恢复与页面模块等待

`src/components/AuthInitializer.tsx` 是项目自己的启动组件，并在 `main.tsx` 中包裹整个 `RouterProvider`。Zustand 只把用户信息持久化到 Local Storage，Access Token 仍只保存在内存中，所以刷新页面后可能出现“有已登录用户信息，但内存中没有 Access Token”的状态。

应用启动时，`AuthInitializer` 调用 Store 的 `initialize()`。如果没有已保存的用户信息，它直接结束初始化；如果存在用户信息，它通过 HttpOnly Refresh Token Cookie 请求 `/auth/refresh`，重新取得 Access Token。结果确定以前，组件不会渲染 Router，而是显示全屏反馈。

原来的 `Loading...` 没有说明这段等待来自认证恢复，容易与页面代码加载混淆，因此改为：

```tsx
Restoring session...
```

这个调整不改变认证流程，只让文字与组件职责一致。认证初始化完成后，`AuthInitializer` 才渲染 Router；Lazy Component 的等待发生在 Router 内部，由另一套反馈处理。

##### 新增路由等待组件

新建 `src/components/RouteLoading.tsx`：

```tsx
export default function RouteLoading() {
  return (
    <div
      className="flex min-h-[40vh] items-center justify-center text-sm text-muted-foreground"
      role="status"
    >
      Loading page...
    </div>
  );
}
```

`RouteLoading` 是传给 `Suspense` 的普通 React 组件，只负责显示页面代码仍在加载。`min-h-[40vh]` 为提示保留一块稳定区域，`role="status"` 让辅助技术能够识别这项状态信息。

##### 组合等待边界与错误边界

改动前的 `withEB()` 只添加 Error Boundary。路由元素现在同时需要处理正常等待和加载失败，因此将它改为 `withRouteBoundary()`：

```tsx
import { Suspense, type ReactNode } from "react";
import RouteLoading from "@/components/RouteLoading";

const withRouteBoundary = (element: ReactNode) => (
  <ErrorBoundary>
    <Suspense fallback={<RouteLoading />}>{element}</Suspense>
  </ErrorBoundary>
);
```

Router 中原有的 `withEB(...)` 调用同步改为 `withRouteBoundary(...)`。当 Lazy Component 仍在等待模块时，内层 `Suspense` 显示 `RouteLoading`；如果 Dynamic Import 被拒绝或页面渲染抛错，外层 `ErrorBoundary` 显示现有错误界面。静态页面也继续使用同一个包装函数，但没有组件进入等待状态时，`Suspense` 会直接渲染原页面。

这些包装位于 `Layout` 的子路由元素上，因此切换业务页面时，被替换的是 `Outlet` 中的页面内容，导航栏和外层布局仍然保留。

仅加入 `Suspense` 不会改变当前页面的加载方式；页面改成 Lazy Component 后，`RouteLoading` 才可能出现。

#### 5.4 先拆分依赖明确的业务页面

等待与错误反馈就位后，开始把选定页面改成 Lazy Component。Lazy Component 最初如果直接声明在 `router.tsx`，会使路由配置文件同时承担组件定义职责，并触发项目的 `react-refresh/only-export-components` 检查。Fast Refresh 依赖稳定的组件模块边界，因此把这些声明集中到独立文件，而不是关闭规则。

新建 `src/routes/lazyRouteComponents.ts`：

```tsx
import { lazy } from "react";

export const CreateCarPage = lazy(() => import("@/pages/CreateCarPage"));
export const EditCarPage = lazy(() => import("@/pages/EditCarPage"));

export const AdminPage = lazy(() => import("@/pages/AdminPage"));
export const AdminDashboardPage = lazy(
  () => import("@/pages/AdminDashboardPage"),
);
export const AdminPendingPage = lazy(
  () => import("@/pages/AdminPendingPage"),
);
```

随后从 `router.tsx` 删除这些页面原来的 Static Import，改为从 `@/routes/lazyRouteComponents` 导入。`lazy()` 返回的变量仍是 React 组件，所以路由对象继续使用 `<AdminPage />`、`<CreateCarPage />` 等写法，现有 URL、`ProtectedRoute`、`AdminRoute` 和页面 Props 都不需要改变。

```tsx
import {
  AdminDashboardPage,
  AdminPage,
  AdminPendingPage,
  CreateCarPage,
  EditCarPage,
} from "@/routes/lazyRouteComponents";
```

这一步建立了 Dynamic Import 边界，使 Recharts 和 dnd-kit 有机会不再随首页入口加载；是否形成预期 Chunk 仍要以实际构建产物为准。

#### 5.5 将 Google Provider 限制到认证路由

仅把 `LoginPage` 和 `RegisterPage` 改成 Lazy Component 仍不能移除首页的 Google Client，因为 `GoogleOAuthProvider` 继续在 `main.tsx` 中随应用根节点渲染。这个 Provider 为内部组件提供 Google 登录所需的 Context，并在挂载时加载 Google Client；Google 按钮只属于登录和注册，因此 Provider 也要移入这两个路由共享的边界。

无路径父路由不增加 URL Segment，只为一组子路由提供共同的渲染结构。当 `/login` 或 `/register` 匹配时，React Router 会在父组件的 `Outlet` 位置渲染对应子页面。把 `Outlet` 放在 `GoogleOAuthProvider` 内部，两个页面就能共享 Google Context，其他路由则不会进入这个 Provider。

新增 `src/components/GoogleAuthLayout.tsx`：

```tsx
import { GoogleOAuthProvider } from "@react-oauth/google";
import { Outlet } from "react-router-dom";

export default function GoogleAuthLayout() {
  const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;

  if (!clientId) {
    throw new Error("VITE_GOOGLE_CLIENT_ID is not configured");
  }

  return (
    <GoogleOAuthProvider clientId={clientId}>
      <Outlet />
    </GoogleOAuthProvider>
  );
}
```

`GoogleAuthLayout` 本身也必须通过 `lazy()` 导入，否则它对 `@react-oauth/google` 的 Static Import 仍会从 `router.tsx` 进入初始依赖。将它与 `LoginPage`、`RegisterPage` 一起加入 `src/routes/lazyRouteComponents.ts`：

```tsx
export const GoogleAuthLayout = lazy(
  () => import("@/components/GoogleAuthLayout"),
);
export const LoginPage = lazy(() => import("@/pages/LoginPage"));
export const RegisterPage = lazy(() => import("@/pages/RegisterPage"));
```

然后在集中式 Router 中用一个无路径父路由包住两个认证页面：

```tsx
{
  element: withRouteBoundary(<GoogleAuthLayout />),
  children: [
    { path: "/login", element: withRouteBoundary(<LoginPage />) },
    { path: "/register", element: withRouteBoundary(<RegisterPage />) },
  ],
},
```

最后从 `main.tsx` 删除全局 Provider、对应 import 和启动阶段的 Client ID 检查，保留 `QueryClientProvider`、`AuthInitializer`、`RouterProvider` 与 `Toaster` 的原有层级。Client ID 检查已经移动到 `GoogleAuthLayout`：缺少配置时抛出的错误由认证父路由外层的 Error Boundary 处理，不会阻止公开页面启动。`VITE_GOOGLE_CLIENT_ID` 仍是浏览器可见的 OAuth Client ID，不是后端秘密。

验证邮箱和密码恢复页面不使用 Google 按钮，不进入这个父路由。Google Client 是否真正离开首页，仍由 Network 记录确认。

#### 5.6 保留轮播图与车辆列表的独立查询

`HomePage` 和 `LatestCarousel` 当前都会请求 `page: 1`、`pageSize: 6`，但它们解决的不是同一个界面问题。

`HomePage` 的查询服务于 `All Listings`：页码和筛选条件会进入 Query Key，查询结果还要驱动车辆总数、空状态和分页。它使用 Query Client 默认的 1 分钟 `staleTime`。`LatestCarousel` 则固定读取第一页车辆，只负责 `Latest Listings` 轮播，并单独使用 5 分钟 `staleTime`。

两次请求当前可能返回相同车辆，只是因为第一页大小、筛选和排序恰好一致。这种结果重合不等于职责相同。把列表结果通过 Props 传给轮播，会让轮播的数量、排序和新鲜度依赖列表；其中一方改变展示需求时，另一方也会被迫参与修改。

因此本节不修改 `HomePage` 和 `LatestCarousel` 的数据归属：

- `HomePage` 保留带分页和筛选条件的 `useQuery`；
- `LatestCarousel` 保留 `cars-latest-carousel` Query Key、固定数量和独立 `staleTime`；
- 首页仍可能出现两次车辆请求，这是职责隔离带来的明确取舍，不将其记录为已经消除的请求。

这个决定保留了两个组件独立变化的能力，也意味着本轮不能把车辆 XHR 减少作为优化成果。只有在业务语义明确要求两处共享同一数据集合时，才适合重新设计查询归属。

#### 5.7 验证代码拆分结果

代码中出现 `lazy()` 只能证明建立了 Dynamic Import，不能证明最终 Chunk 边界和浏览器请求符合预期。因此先生成优化后的 Bundle Report，再重新生成不含报告的普通 Production Build，并用同一份产物完成 Network 验证：

```bash
cd uucars-web
ANALYZE_BUNDLE=true VITE_API_BASE_URL=http://localhost:5065 npm run build
VITE_API_BASE_URL=http://localhost:5065 npm run build
npm run preview -- --host localhost --port 5173 --strictPort
```

两次 Build 均成功，共转换 `2706` 个模块。优化前只有一个 JavaScript Chunk；优化后，入口和共享代码之外已经形成认证、车辆表单和 Admin 路由的独立 Chunk：

| Build 对比 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | --- |
| 主入口文件 | `1,230.01 kB` | `537.46 kB` | 减少 `692.55 kB`，约 `56.3%` |
| 主入口 gzip | `366.33 kB` | `159.55 kB` | 减少 `206.78 kB`，约 `56.4%` |
| JavaScript 边界 | 所有页面位于一个入口 | 初始/共享 Chunk 加多个路由 Chunk | 页面代码具备按路由加载的边界 |

主入口文件的变化不能直接当作首页实际 JavaScript 降幅，因为首页还需要 `jsx-runtime` 和 `button` 两个共享 Chunk。实际请求必须以 Network 为准。

Bundle Report 显示：

- Recharts 及 D3 模块位于 `AdminDashboardPage` Chunk；该文件为 `393.52 kB`，gzip `112.84 kB`；
- dnd-kit 位于 `SortableImageItem` Chunk；该文件为 `47.05 kB`，gzip `15.49 kB`；
- `GoogleAuthLayout`、`LoginPage`、`RegisterPage` 和 Google 登录组件均形成认证路径使用的独立文件；
- 初始入口仍包含 React DOM、SignalR、Radix UI、TanStack Query 和保持 Static Import 的页面，没有发现 Recharts 或 dnd-kit 在主入口中重复出现。

主入口仍超过 Vite 默认的 `500 kB` 警告阈值，但这个警告只说明文件较大，不等于必须继续拆分。报告中其余 Profile 和账号页面没有带入与 Recharts、dnd-kit 相当的大型页面专用依赖，因此当前证据不支持扩大路由拆分范围，也不支持加入 `manualChunks`。

随后沿用 Baseline 的 `390 × 844`、Fast 4G、Disable cache 和无痕窗口条件检查普通 Production Preview。首页冷加载及客户端导航结果如下：

| 场景 | 实际请求 | 验证结果 |
| --- | --- | --- |
| 直接访问首页 | 初始请求 `3` 个 JavaScript：主入口 `159 kB`、`jsx-runtime` `34.2 kB`、`button` `41.1 kB`，合计约 `234 kB` | 未请求认证、车辆表单或 Admin Chunk，也未请求 Google Client |
| 首页车辆数据 | 两次 `GET /cars?page=1&pageSize=6`，均为 `2.9 kB`，耗时 `181 ms` 和 `178 ms` | 两次独立查询与 5.6 的职责决定一致，未把它们记录为已消除的请求 |
| 首页进入登录页 | 新增 `GoogleAuthLayout`、OAuth 模块、`LoginPage`、`GoogleSignInButton` 和 Google Client；共传输约 `108 kB` | `103 kB` 的 Google Client 到进入 `/login` 后才请求 |
| Seller 进入创建车辆页 | 新增 `CreateCarPage` 与 `SortableImageItem`；合计传输约 `17.5 kB` | dnd-kit 相关代码到进入 `/cars/new` 后才请求，没有提前加载 Admin Chunk |
| Admin 登录后进入 Dashboard | 新增 `AdminPage`、`AdminDashboardPage` 和共享图标；合计传输约 `114 kB` | Recharts 到进入 Admin Dashboard 后才请求 |
| Dashboard 进入 Pending Review | 只新增 `AdminPendingPage`，传输 `1.6 kB` | 已加载的 Admin 父页面和 Dashboard Chunk 没有重复请求 |

优化前首页会下载 `364 kB` 的应用入口和 `102 kB` 的 Google Client，初始 JavaScript 合计约 `466 kB`；本次记录中的首页初始 JavaScript约为 `234 kB`，减少约 `232 kB`，即约 `49.8%`。各目标 Chunk 均返回 `200`，对应页面正常显示。

这些结果同时满足两个条件：公开首页移除了已经确认的页面专用代码和 Google Client，目标功能又能在实际访问时取得所需 Chunk。因此保留当前拆分边界；Profile、其余账号页面、SignalR 和手动分包继续保持现状。

#### 5.8 回归路由功能

5.7 已经确认目标页面代码会在访问对应路由时才请求，但请求边界正确不等于页面行为一定正确。按需加载改变了页面代码的到达时间，因此还要确认 URL、权限判断、嵌套路由和原有交互没有因为等待过程而发生变化。

人工回归继续使用普通 Production Preview，并沿用第 2.2 节的浏览器条件。Production Preview 直接运行 Build 生成的文件，可以同时观察真实路由 Chunk、`RouteLoading` 和最终页面是否正常衔接。实际结果如下：

| 检查场景 | 实际结果 | 说明 |
| --- | --- | --- |
| 公开页面与认证页面 | 首页能够直接访问，Login 与 Register 页面可以正常切换 | 公开入口和认证路由保持可用 |
| Protected Route | 未登录直接访问 `/cars/new` 会跳转到 `/login`，且不会请求 `CreateCarPage` | 权限判断先于受保护页面渲染，无权限访问不会额外加载表单页面代码 |
| Profile 嵌套路由 | `/profile` 正常显示默认的 My Listings；进入 `/profile/favorites` 时只替换子路由内容 | Profile 外层布局和 `Outlet` 关系没有改变 |
| 车辆创建与编辑 | 创建页正常显示；编辑页能够回填车辆数据，并按需请求 `EditCarPage` 与 `SortableImageItem` | 表单页面和图片排序依赖仍能在需要时取得 |
| Admin Route 与刷新 | Dashboard 和 Pending Review 正常显示；刷新 `/admin/pending` 时短暂出现 `Loading page...`，随后恢复原 URL 和页面内容 | Admin 权限与嵌套路由正常，`RouteLoading` 在等待页面代码时提供反馈 |
| 404 | 直接访问不存在的 URL 会保留该地址并显示现有 Page Not Found 页面 | 通配路由没有被 Lazy Route 改动破坏 |

针对路由修改运行的 ESLint、Production Build、`15` 个组件测试和 `5` 条 Playwright E2E 均通过。结合 Bundle Report、Network 和人工回归，当前拆分能够按访问路径取得目标 Chunk，并且没有在已检查的 URL、权限、嵌套路由和核心流程中发现功能回归，因此保留本节采用的拆分范围。



### 6. 优化页面图片加载

第 4 节已经确认，首页冷加载会取得 Hero、Seller Banner 和 6 个不同 URL 的车辆封面，图片传输共 `1,877 kB`。轮播和 `All Listings` 当时取得相同车辆，所以两组 `<img>` 可以复用这 6 份资源，而不是分别传输 12 张图片；直接访问车辆详情时，主图与 4 张其余车辆图片也会同时请求。问题不在于页面不能显示图片，而在于当前所有图片都按默认方式开始加载，关键图片会与尚未需要的图片竞争网络资源。

本节只调整公开页面中现有图片的请求时机和相对优先级，不改变图片内容、车辆查询或上传流程。判断标准也不是“尽量多加 `lazy`”，而是先区分图片在当前页面中的职责：决定主要内容何时出现的图片应优先取得，暂时不可见的图片才适合推迟。

#### 6.1 优化首页关键内容

首页 Baseline 已经把 `hero-bg-CDjpd0E3.jpg` 识别为 LCP 元素。LCP 是页面首次加载期间最终成为最大可见内容的元素；浏览器越晚取得这张图片，用户越晚看到完整的首屏主要内容。因此 Hero 不能使用 `loading="lazy"`，否则浏览器可能主动推迟真正需要优先显示的资源。

`loading` 控制图片是否允许延迟请求，`fetchPriority` 则是在浏览器已经发现资源后，提示它应当如何安排相对优先级。两者解决的不是同一个问题：`fetchPriority="high"` 可以让 Hero 在与其他图片竞争时优先，但不能让浏览器在 React 创建 `<img>` 以前就发现它。

在 `src/components/HeroBanner.tsx` 中明确 Hero 的加载策略：

```tsx
<img
  src={heroBg}
  alt=""
  aria-hidden="true"
  loading="eager"
  fetchPriority="high"
  className="absolute inset-0 h-full w-full object-cover"
  style={{ objectPosition: "center center" }}
/>
```

`eager` 是普通 `<img>` 的默认行为，这里显式写出是为了让关键图片的职责可见；真正新增的调度提示是 `fetchPriority="high"`。本节只把首页 Hero 标记为高优先级，不能同时把轮播图或 Banner 也标成 `high`，否则多个“最高优先级”会重新互相竞争。

本次不在共享的 `index.html` 中加入 Hero Preload。这个 HTML 同时服务首页和其他前端路由，全局 Preload 会让直接访问登录页或车辆详情页的用户也下载首页 Hero。为了提前几百毫秒发现一张图片而让所有路由承担额外请求，不符合当前最小改动范围。Hero 的实际发现时间和优先级仍要通过 Network Waterfall 验证，不能仅凭 JSX 属性宣称 LCP 已经改善。

#### 6.2 分别处理首页轮播、车辆列表和 Seller Banner

公开车辆浏览流程包含首页轮播、首页列表、筛选或翻页后的列表以及 Seller Banner。它们所处的位置不同，不能共用一个笼统规则：

| 区域 | 在页面中的位置 | 本次加载策略 |
| --- | --- | --- |
| `LatestCarousel` | 紧接 Hero；手机最初显示 1 张，`sm` 以上显示 2 张 | 第 1、2 张立即加载，其余轮播图片允许延迟 |
| 首页的 `All Listings` | 位于 Hero、轮播和 Seller Banner 之后 | 所有车辆封面允许延迟 |
| 筛选或翻页后的车辆列表 | Hero、轮播和 Seller Banner 不再渲染，列表成为页面主要内容 | 前 3 张立即加载，其余车辆封面允许延迟 |
| Seller Banner | 位于轮播之后，并且图片在 `sm` 以下隐藏 | 允许延迟，并降低请求优先级 |

`LatestCarousel` 和 `All Listings` 是两个职责独立的功能。它们当前可能取得相同车辆，但这种结果重合不是数据约定；轮播图片怎样加载只取决于轮播布局，列表图片怎样加载只取决于列表在当前页面中的位置。即使两组车辆完全不同，上表中的判断仍然成立。

浏览器原生 `loading="lazy"` 表示图片可以延迟请求。当图片已经可见或距离视口较近时，浏览器仍可能提前请求，因此 `lazy` 是调度提示，不是保证图片在滚动后才下载的开关。`fetchPriority="low"` 解决另一个问题：如果一张允许延迟的图片仍被浏览器提前请求，它应当把网络优先级让给 Hero 等关键资源。本节只使用浏览器已有能力，不增加第三方 Lazy Loading 库。

##### 让卡片组件接收父组件的加载决定

`CarCardHorizontal` 只知道怎样显示一辆车，不知道自己是轮播中的第几张；`CarCard` 也不知道当前页面是否还显示 Hero。真正掌握这些位置信息的是调用它们的父组件，因此先增加一个 `imageLoading` Prop，再由 `LatestCarousel` 和 `HomePage` 分别传入自己的决定。

两个组件使用相同的 Prop 名称，只是因为它们都要把一个标准 `<img>` 属性传给封面图片，不代表轮播和列表共享查询、车辆数据或加载状态。

在 `src/components/CarCardHorizontal.tsx` 中完成三处修改。第一处是在 Props 中加入可选的 `imageLoading`：

```tsx
interface CarCardHorizontalProps {
  car: Car;
  imageLoading?: "eager" | "lazy";
}
```

第二处是替换组件函数签名。默认值使用 `eager`，所以没有传入这个 Prop 的调用位置仍保持立即加载；函数后面的 `return` 和其他逻辑保持原样：

```tsx
export default function CarCardHorizontal({
  car,
  imageLoading = "eager",
}: CarCardHorizontalProps) {
  // 其余函数体保持不变
}
```

第三处是在已有的车辆封面 `<img>` 中加入 `loading` 和 `fetchPriority`，其他属性保持不变：

```tsx
<img
  src={car.coverImageUrl}
  alt={car.title}
  loading={imageLoading}
  fetchPriority={imageLoading === "lazy" ? "low" : "auto"}
  className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
/>
```

`auto` 表示不覆盖浏览器的正常优先级判断；只有允许延迟的图片才显式使用 `low`。

`src/components/CarCard.tsx` 按相同顺序完成三处修改。先扩展现有 Props：

```tsx
interface CarCardProps {
  car: Car;
  highlightKeyword?: string;
  imageLoading?: "eager" | "lazy";
}
```

再替换函数签名，原有函数体保持不变：

```tsx
export default function CarCard({
  car,
  highlightKeyword,
  imageLoading = "eager",
}: CarCardProps) {
  // 其余函数体保持不变
}
```

最后在现有车辆封面 `<img>` 中加入相同的两个属性：

```tsx
<img
  src={car.coverImageUrl}
  alt={car.title}
  loading={imageLoading}
  fetchPriority={imageLoading === "lazy" ? "low" : "auto"}
  className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
/>
```

到这里，两个卡片组件只是具备了接收策略的能力。它们仍然默认立即加载，必须由各自的父组件传入 `lazy`，实际行为才会改变。

##### 为轮播图指定自己的加载策略

`LatestCarousel` 使用 `w-full sm:w-1/2`：手机最初显示 1 张，`sm` 以上最初显示 2 张。为避免宽屏中第二张可见卡片被延迟，前两张都使用 `eager`；第 3 张以后的图片才使用 `lazy`。

在 `src/components/LatestCarousel.tsx` 的轮播容器中，用下面的代码替换原来的 `data.items.map((car) => ...)`。这里的 `index` 从 `0` 开始，所以 `index < 2` 对应第 1、2 张：

```tsx
{data.items.map((car, index) => (
  <div key={car.id} className="flex-none pl-4 w-full sm:w-1/2">
    <CarCardHorizontal
      car={car}
      imageLoading={index < 2 ? "eager" : "lazy"}
    />
  </div>
))}
```

手机上第二张卡片虽然尚未显示，但会为了兼容现有两列布局提前加载。这里接受一张图片的有限提前请求，避免为了精确区分断点再增加媒体查询状态。这个索引判断只属于轮播内部，不依赖 `All Listings` 返回哪些车辆。

##### 为车辆列表指定自己的加载策略

同一个 `CarCard` 会出现在两种页面位置。`isHomepage` 为 `true` 时，列表位于三个首页区块之后，车辆封面都可以延迟；`isHomepage` 为 `false` 时，列表位于页面主要位置，需要让第一行及时显示。

当前网格最多使用 `xl:grid-cols-3`，所以第一行最多有 3 张卡片。在 `src/pages/HomePage.tsx` 的车辆卡片网格中，保留原有 `isLoading` 和 `CarCardSkeleton`，只把数据分支改成下面的写法：

```tsx
{isLoading
  ? Array.from({ length: PAGE_SIZE }).map((_, i) => (
      <CarCardSkeleton key={i} />
    ))
  : data?.items.map((car, index) => (
      <CarCard
        key={car.id}
        car={car}
        highlightKeyword={debouncedBrand || undefined}
        imageLoading={isHomepage || index >= 3 ? "lazy" : "eager"}
      />
    ))}
```

这里的条件可以分成两种情况理解：

```text
isHomepage === true
→ 所有列表图片使用 lazy

isHomepage === false
→ 索引 0、1、2 使用 eager
→ 从索引 3 开始使用 lazy
```

较窄屏幕的第一行只有一张或两张卡片，因此最多会多提前加载一两张图片。这个简单规则覆盖了现有最大列数，并避免把 viewport 判断加入列表业务逻辑。

##### 单独处理 Seller Banner

Seller Banner 不属于轮播或车辆列表，但它同样会在首页初始阶段参与图片请求。Baseline 已经确认，在 `390 px` 宽度下它的图片区域虽然被 `hidden sm:block` 隐藏，浏览器仍传输了这张 `405 kB` 图片。

在 `src/components/SellerBanner.tsx` 的现有 `<img>` 中加入 `loading` 和 `fetchPriority`：

```tsx
<img
  src={sellerImg}
  alt="Sell your car"
  loading="lazy"
  fetchPriority="low"
  className="h-full w-full object-cover"
  style={{ minHeight: "200px" }}
/>
```

修改后，三个区域仍然分别维护自己的数据和显示职责；新增的属性只改变图片的请求时机和相对优先级。轮播最初可见的图片和筛选列表首行仍然立即加载，当前页面暂时不需要的图片则允许浏览器延迟处理。由于 `lazy` 只是提示，具体减少了哪些初始请求仍要以实际 Network 记录为准。

#### 6.3 处理车辆详情图片

车辆详情 Baseline 已经确认，直接进入详情页时会同时请求 5 张原始 R2 图片，其中当前显示的大图是该页面的 LCP。原因来自 `ImageGallery` 的现有渲染结构：详情 API 返回图片数组后，大图区域使用 `images[activeIndex]` 显示当前图片，缩略图区域又通过 `images.map()` 渲染数组中的每一张图片。

假设数组包含 A、B、C、D、E，页面初次渲染时，大图区域显示 A，缩略图区域则显示 A 到 E。大图 A 和第一个缩略图虽然引用相同 URL，浏览器可以复用同一份资源，但 B 到 E 的地址也会立即出现在页面中，因此它们可能与作为 LCP 的 A 竞争网络资源。

本次不删除缩略图，也不改变切图逻辑，只明确两类图片的加载优先级：当前大图需要尽快显示，使用 `eager` 和 `high`；缩略图只是切换入口，使用 `lazy` 和 `low`，允许浏览器推迟暂时不需要的请求，并在请求已经开始时优先处理大图。

在 `src/components/ImageGallery.tsx` 中找到主图区域现有的 `<img>`，加入 `loading="eager"` 和 `fetchPriority="high"`：

```tsx
<img
  key={activeIndex}
  src={images[activeIndex].imageUrl}
  alt={`${title} - photo ${activeIndex + 1}`}
  loading="eager"
  fetchPriority="high"
  className="h-full w-full object-cover transition-opacity duration-300"
/>
```

这里的 `images[activeIndex].imageUrl` 是当前大图地址。`eager` 表示该元素出现后立即加载，`high` 表示浏览器发现它以后应优先安排这个请求。

然后在同一文件的 `images.map()` 中找到缩略图 `<img>`，加入 `loading="lazy"` 和 `fetchPriority="low"`：

```tsx
<img
  src={img.imageUrl}
  alt={`Thumbnail ${i + 1}`}
  loading="lazy"
  fetchPriority="low"
  className="h-full w-full object-cover"
/>
```

`lazy` 允许浏览器推迟距离视口较远的缩略图，`low` 则让已经开始的缩略图请求把相对优先级让给当前大图。这两个属性不会隐藏缩略图，也不会改变 `images` 数组或按钮的 `onClick`。

用户点击另一张缩略图时，现有 `setActiveIndex(i)` 会更新索引，大图的 `src` 随即切换为所选图片。大图上的 `eager` 和 `high` 仍然生效：如果该图片已经作为缩略图加载完成，浏览器可以复用缓存；如果尚未加载，则按当前大图的优先级处理。

详情图片地址只有在 `/cars/:id` 响应返回后才能确定，初始 `index.html` 并不知道应该预加载哪一个 URL，因此这里不增加固定的 Preload。完成修改后需要通过 Network 观察当前主图是否优先，并实际点击缩略图确认切换正常。`lazy` 只是浏览器调度提示，靠近视口的缩略图仍可能提前请求，所以不能只根据代码断言初始请求一定减少。

#### 6.4 保持图片区域布局稳定

`lazy` 允许图片稍后到达，但图片下载期间仍要为它保留显示空间。如果容器的高度必须等到图片出现后才能确定，后续内容就会被突然推开并产生 CLS。CLS 衡量的是加载过程中可见元素发生的意外位置变化，因此它与图片请求早晚是两个不同问题。

当前图片组件已经在资源到达前确定了显示空间：

- `CarCard` 和 `CarCardHorizontal` 的图片容器使用 `aspect-[4/3]`；
- `ImageGallery` 主图容器使用 `aspectRatio: "4 / 3"`；
- 缩略图按钮固定为 `72 × 54`；
- Hero 图片使用绝对定位，外层容器的高度由已有内容确定，不依赖图片撑开。

这些尺寸规则意味着图片即使延迟加载，周围布局也不需要等待图片尺寸才能确定，因此本节不新增布局代码，只保留现有容器样式。`CarImage` 目前只提供 `imageUrl`，没有原图的真实宽高；现有容器已经完成空间预留，没有必要猜测并填写 `<img>` 的 `width` 和 `height`。当前需要确认的是加载策略没有破坏这些尺寸规则，而不是在没有证据的情况下重构图片布局。

#### 6.5 保持其他图片流程不变

本节处理的是公开浏览页面中关键图片与非关键图片的请求竞争。创建和编辑车辆时使用的上传预览、拖拽排序与本地 `ObjectURL` 不参与这些页面的初始加载，因此修改它们不能解决当前问题，保持现状即可。

R2 图片转换、响应式图片 CDN、WebP/AVIF 自动转换和裁剪压缩流水线可以改变图片文件本身，但也会引入新的存储、转换或交付流程。当前改动只需要利用现有 `<img>` 属性调整请求时机和相对优先级，没有证据支持扩大到图片基础设施。

图片 URL、API Contract、车辆图片数量和 Gallery 交互同样保持不变。这样，页面请求行为发生变化时，可以判断它来自加载策略，而不是图片内容、接口数据或交互逻辑同时发生了改变。

#### 6.6 验证图片请求与交互

图片加载属性只向浏览器提供调度提示，代码中出现 `eager`、`lazy` 或 `fetchPriority` 并不能证明实际请求顺序符合预期。验证需要同时覆盖静态检查、Production Build、冷加载 Network、真实交互和 Performance Recording，分别回答“代码是否有效”“浏览器怎样请求”和“页面体验是否稳定”。

先在 `uucars-web` 目录执行静态检查和 Production Build：

```bash
cd uucars-web
npm run lint
VITE_API_BASE_URL=http://localhost:5065 npm run build
```

ESLint 以 `0 errors`、`1 warning` 完成，Production Build 成功转换 `2706` 个模块。已知的 React Hook Form Lint Warning 和主入口超过 `500 kB` 的 Vite Warning 都没有变化，也没有出现新的检查错误。

然后分别启动本地 API 和刚生成的 Production Preview。API 命令在仓库根目录执行，Preview 命令在 `uucars-web` 目录执行：

```bash
dotnet run --project UUcars.API --launch-profile http
```

```bash
npm run preview -- --host localhost --port 5173 --strictPort
```

API 正常运行在 `http://localhost:5065`，Preview 正常运行在 `http://localhost:5173`。浏览器继续使用 Baseline 的无痕窗口、`390 × 844`、Fast 4G 和 Disable cache 条件；Network 面板筛选 `Img` 并显示 `Priority` 列。Disable cache 用于观察真正的冷加载请求，不把已有缓存误当作本次加载策略的效果。

##### 首页与车辆列表的实际请求

首页冷加载共出现 7 个图片请求，传输约 `1,472 kB`。Hero 为 `242 kB`，Priority 显示 `High`；当前首屏轮播封面也被浏览器安排为 `High`，其余 5 张车辆图片显示为 `Low`。`390 px` 下隐藏的 `405 kB` Seller Banner 没有请求，相比 Baseline 确实移除了这项无效的移动端传输。

轮播和 `All Listings` 的独立查询当前返回了相同 6 辆车，因此两组 `<img>` 引用了相同的 6 个车辆图片 URL，浏览器可以复用同一份网络资源。Network 证明的是这 6 个不同 URL 都在首页初始阶段开始请求，不能把它们全部归属于轮播。代码中，轮播前两张使用 `eager + auto`，其余轮播图片和首页列表图片使用 `lazy + low`；Network 最终把当前首屏封面安排为 `High`，其余 5 个车辆资源安排为 `Low`。这个结果由显式加载属性与浏览器自己的可见性判断共同决定。原生 `loading="lazy"` 只是允许浏览器延迟，相关元素距离视口很近时，Chrome 仍可提前下载。滚动首页时没有新增车辆图片请求，因为 6 个不同 URL 都已完成加载；页面内容正常显示，没有图片造成的布局跳动。

为了验证车辆列表自己的策略，使用 `/?minPrice=0` 进入不渲染 Hero、轮播和 Seller Banner 的筛选结果。冷加载最初请求 4 张封面：第一张为 `High`，其余 3 张为 `Low`。代码明确立即加载前三张，但靠近视口的第 4 张 Lazy Image 仍被浏览器提前取得；继续向下滚动后又出现 2 个 `Low` 请求。没有图片的车辆继续显示原有占位布局。首行图片能够及时出现，后续图片按接近视口的过程取得，滚动期间没有明显跳动、持续空白或破图。

这些记录证明 Seller Banner 的移动端初始传输已经消失，关键图片获得了较高优先级；同时也说明浏览器在当前轮播距离下没有把所有 Lazy Image 推迟到滚动以后。因此本节的收益应描述为“减少无效 Banner 请求并降低非关键图片的竞争优先级”，不能描述为“首页只请求可见图片”。

##### 详情页与 Gallery 的实际行为

Disable cache 条件下直接访问 `/cars/7003` 时共请求 5 张车辆图片。当前主图约 `191 kB`，Priority 为 `High`；其余 4 张约 `165–192 kB`，均为 `Low`。缩略图靠近视口，因此浏览器仍然提前取得全部图片，但主图的请求优先级高于其余图片。主图容器在资源到达前保留 `4:3` 空间，页面滚动时没有明显布局跳动、持续空白或破图。

缩略图、左右箭头、计数器和选中边框均能正常工作；缩略图按钮也可以通过 `Tab` 聚焦，并用 `Enter` 或 `Space` 切换图片。强制 Disable cache 时，每次切换主图会短暂出现空白，并能看到相同 URL 的重复请求。`key={activeIndex}` 变化会卸载旧主图并创建新的 `<img>`，新元素等待图片资源期间会露出容器背景，这解释了短暂空白；Disable cache 则阻止浏览器在切回已经查看过的 URL 时复用缓存，这解释了相同 URL 的重复下载。

关闭 Disable cache、刷新并清空 Network 后重新操作 Gallery，5 张图片均从 Disk Cache 在约 `2–4 ms` 内取得，传输量为 `0 kB`；缩略图和箭头切换不再出现空白，仍无破图或布局变化。正常缓存条件代表用户重复查看已加载 Gallery 图片时的实际行为，因此本节不把强制无缓存下的瞬时空白判定为功能回归；但保留这项限制，避免把测试结果描述成所有网络条件下都完全无切换等待。

##### Performance Reload Recording

最后在相同视口和 Fast 4G 条件下，以 Disable cache 执行 Performance 的 Record and Reload。这里关注 LCP 和 CLS：LCP 反映首屏主要内容何时出现，CLS 反映加载过程中是否发生意外布局位移。

| 页面 | LCP | CLS | Trace 结论 |
| --- | ---: | ---: | --- |
| 首页 `/` | `1.47 s` | `0.16` | LCP 处于良好范围；Layout Shift Culprits 将 Web font 列为首要原因，没有把车辆图片或其容器列为主要原因 |
| 详情页 `/cars/7003` | `2.19 s` | `0.06` | LCP 和 CLS 均处于良好范围；LCP 资源是当前车辆主图，主图区域没有造成新的明显位移 |

首页 `CLS 0.16` 高于理想的 `0.10`，Trace 将首要原因定位为 Google Web Font 替换初始字体，没有把车辆图片或其容器列为主要原因。因此不能把这次位移直接归因于本节的 Lazy Image，也不能因为图片容器稳定就写成首页 CLS 已通过。字体加载属于独立问题，本节如实保留测量结果，不扩大图片优化范围。

详情页 LCP Breakdown 为：

| LCP 阶段 | 耗时 |
| --- | ---: |
| Time to first byte | `9 ms` |
| Resource load delay | `1,159 ms` |
| Resource load duration | `990 ms` |
| Element render delay | `36 ms` |

LCP Request Discovery 同时确认主图已应用 `fetchpriority=high`，并且没有使用 `loading=lazy`。它不能从初始 HTML 直接发现，因为主图 URL 必须等待 `/cars/7003` API 响应后才会进入 React 渲染；这解释了 `1,159 ms` 的 Resource Load Delay。图片下载本身又使用了 `990 ms`，而最终 Element Render Delay 只有 `36 ms`，因此详情页剩余的 LCP 时间主要来自数据返回后的资源发现和原图传输，不是 React 把已下载图片渲染得很慢。

综合静态检查、冷加载请求、滚动、Gallery 鼠标与键盘操作、正常缓存复测以及 Performance Trace，本节采用的图片优先级和空间预留没有造成已检查范围内的功能回归。验证也保留了两个边界：Native Lazy Loading 不保证轮播附近的图片一定延迟，首页字体替换仍会产生 `0.16` 的 CLS。结论只覆盖本次本地 Production Preview、Fast 4G 和指定页面，不把单次本地数据当作所有设备与网络环境的绝对性能值。

### 7. 对比优化前后证据并确定保留范围

本节按照第 2 节的规则整合前后证据，并分别判断各组修改应当保留、缩小还是撤销。

#### 7.1 补齐最终比较证据

第 3 节已经保存优化前的 Build、Bundle、Network、Performance 和 Lighthouse，第 5、6 节也记录了优化后的构建边界、首页冷加载、详情页直接访问及图片交互。最终比较还缺少优化后的站内导航 Network，以及首页和详情页各三轮 Lighthouse。

因此只补测这两组缺口；筛选列表和 Gallery 没有对应 Baseline，只用于确认功能、缓存和布局没有回归，不写成前后性能提升。

#### 7.2 对比 Production Build 与 Bundle Report

最终文件大小使用第 6.6 节图片调整完成后的普通 Production Build；模块归属使用第 5.7 节的优化后 Bundle Report。与第 3.1 节的 Baseline 对比如下：

| Build 项目 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | --- |
| Build 结果 | 成功；转换 `2703` 个模块 | 成功；转换 `2706` 个模块 | 保持成功，增加 `3` 个模块 |
| 主入口原始大小 | `1,230.01 kB` | `537.83 kB` | 减少 `692.18 kB`，约 `56.27%` |
| 主入口 gzip | `366.33 kB` | `159.67 kB` | 减少 `206.66 kB`，约 `56.41%` |
| 全部 JavaScript 原始大小 | `1,230.01 kB` | 约 `1,232.25 kB` | 增加约 `2.24 kB`，约 `0.18%` |
| 全部 JavaScript gzip | `366.33 kB` | 约 `374.19 kB` | 增加约 `7.86 kB`，约 `2.15%` |
| JavaScript Chunk 数量 | `1` | `15` | 形成入口、共享和路由 Chunk |
| CSS 原始大小 / gzip | `42.12 kB` / `8.63 kB` | `42.17 kB` / `8.65 kB` | 基本不变 |
| Hero / Seller Banner | `241.59 kB` / `405.03 kB` | `241.59 kB` / `405.03 kB` | 文件大小不变 |
| 大 Chunk 提示 | 主入口超过 `500 kB` | 主入口仍超过 `500 kB` | 已知 warning 保留，没有 Build error |

“全部 JavaScript”由 Vite 输出中已经四舍五入的各文件大小相加，因此只记录为约数。结果表明，本次修改没有删除大量代码：JavaScript 总体积基本不变，分开压缩后 gzip 合计还略有增加。实际变化是原来的单一入口被拆开，主入口减少约 `56%`，其余代码可以在对应路由需要时再取得。CSS 和两张本地静态图片没有发生实质变化，说明 Build 差异来自 JavaScript 边界，而不是样式或图片文件被替换。

Bundle Report 进一步说明了代码移动到哪里：

| Bundle 项目 | 优化前 | 优化后 |
| --- | --- | --- |
| 顶层边界 | `18` 个页面模块及第三方依赖全部位于单一入口 | 入口和共享代码之外形成认证、车辆表单与 Admin 路由 Chunk |
| Recharts 与 D3 | 随 Admin Dashboard 进入主入口 | 位于 `AdminDashboardPage` Chunk；`393.52 kB`，gzip `112.84 kB` |
| dnd-kit | 随创建和编辑车辆页面进入主入口 | 位于 `SortableImageItem` Chunk；`47.05 kB`，gzip `15.49 kB` |
| Google 登录相关代码 | Provider、认证页面和登录组件随入口加载 | `GoogleAuthLayout`、Login、Register 和 Google 登录组件形成认证路径文件 |
| 共享与保留的 Static Import | 所有共享代码和页面均在入口 | React DOM、SignalR、Radix UI、TanStack Query 及保留 Static Import 的页面仍在入口或共享 Chunk |
| 目标大型依赖重复 | 只有一个 JavaScript Chunk，不存在跨 Chunk 比较 | 主入口中未重复出现 Recharts 或 dnd-kit |

优化后的 `15` 个 JavaScript 文件中，部分路由文件只有约 `0.18–6.35 kB`。这些小文件分别对应共享图标、认证布局和具体页面，能够从现有路由边界解释；首页初始加载也只请求入口、`jsx-runtime` 和 `button` 三个 JavaScript 文件，没有同时请求全部路由 Chunk。因此当前没有证据表明这些小文件已经造成不合理碎片化。

主入口 `537.83 kB` 仍超过 Vite 默认阈值，但 Recharts 和 dnd-kit 已经移出，剩余页面没有显示出同等级的大型专用依赖。继续扩大 Lazy Route、加入 `manualChunks`，或只提高警告阈值都缺少新的证据支持。Bundle Report 也不用于判断循环依赖；这里的结论只覆盖模块位置、目标依赖重复和 Chunk 边界。

综合 Build 与 Bundle Report，当前拆分以约 `2.15%` 的总 gzip 增量换取约 `56%` 的主入口缩减，并把已经确认的页面专用依赖移出公开入口。这个代价可解释，也没有观察到需要继续拆分的异常边界，因此保留现有路由拆分和 Bundle 配置。

#### 7.3 对比首页 Network 与 Performance

首页使用第 3.5 节与第 5.7、6.6 节在相同视口、限速和缓存条件下保存的直接访问记录。Network 与 Performance 来自两次独立 Reload Recording，因此这里只分别比较同类指标，不合并两个时间轴。

| 首页项目 | 优化前 | 优化后 | 变化与边界 |
| --- | --- | --- | --- |
| 初始 JavaScript | 应用入口 `364 kB` 加 Google Client `102 kB`，合计约 `466 kB` | 主入口、`jsx-runtime` 和 `button` 合计约 `234 kB` | 减少约 `232 kB`，约 `49.8%` |
| 页面专用代码 | 认证、车辆表单和 Admin 页面均在单一入口内 | 首页未请求对应路由 Chunk | 页面专用代码移出首页初始请求 |
| Google Client | 首页初始化时请求 | 首页未请求；进入 `/login` 后才随认证路径取得 | 认证能力按实际访问加载 |
| 车辆 API | 两次 `GET /cars?page=1&pageSize=6` | 仍为两次相同请求 | 两个独立界面职责保留，不记作已消除请求 |
| 图片请求 | Hero、Seller Banner 和 6 张车辆封面，共 8 张、约 `1,877 kB` | Hero 和 6 张车辆封面，共 7 张、约 `1,472 kB` | 减少约 `405 kB`，即移动端未显示的 Seller Banner 请求 |
| 图片优先级 | 记录中没有区分关键与非关键车辆图片 | Hero 与当前轮播封面为 `High`，其余 5 张车辆图片为 `Low` | 关键图片优先，非关键图片降低竞争优先级 |
| 滚动后的图片请求 | 6 张车辆封面已全部请求，滚动后没有新增 | 6 个不同车辆 URL 也已在初始阶段请求，滚动后没有新增 | Native Lazy Loading 没有在这个距离下推迟车辆图片，不能写成“只加载可见图片” |
| 滚动体验 | 未记录图片造成的明显异常 | 内容正常，无明显跳动、持续空白或破图 | 图片布局与占位行为没有观察到回归 |

图片传输减少约 `21.6%`，来源是 `390 px` 视口下不再请求隐藏的 Seller Banner。车辆图片数量没有减少，因此这部分策略的作用是区分请求优先级，而不是减少车辆图片请求数。

Performance 对比如下：

| 首页 Performance | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| LCP | `2.84 s` | `1.47 s` | 减少 `1.37 s`，约 `48.2%` |
| LCP 元素 | Hero 图片 | Hero 图片 | 保持一致 |
| CLS | `0.13` | `0.16` | 增加 `0.03`，没有改善 |

LCP 的下降与入口缩小、Google Client 延后、Seller Banner 不再传输和 Hero 优先级调整同时发生，现有记录不能把收益归于某一个属性。CLS 没有改善，Trace 仍将 Google Web Font 列为首要偏移来源。

#### 7.4 对比详情页直接访问与站内导航

详情页继续使用固定车辆 `7003`，分别比较直接访问和从首页进入的站内导航。`CarDetailPage` 在优化后仍由 Router 静态导入，因此直接访问时使用与首页相同的公开入口，初始 JavaScript 也从约 `466 kB` 降至约 `234 kB`；这项入口变化已经在 7.3 解释，这里只比较详情页自己的数据与图片行为。

直接访问 `/cars/7003` 的结果如下：

| 详情页直接访问 | 优化前 | 优化后 | 变化与边界 |
| --- | --- | --- | --- |
| 页面专用 JavaScript | 没有独立 Chunk，代码位于单一入口 | 没有独立 Chunk，仍由公开入口提供 | 详情页本身没有新增路由请求边界 |
| 车辆详情 API | `1.5 kB`，`168 ms` | `1.5 kB`，约 `167 ms` | 基本不变 |
| 车辆图片 | 主图 `191 kB`；其余 4 张为 `165 kB`、`188 kB`、`192 kB`、`87.3 kB` | 图片数量和文件大小不变 | 没有通过更换图片文件减少传输量 |
| 图片 Priority | Baseline 未保存分级结果 | 主图为 `High`，其余 4 张为 `Low` | 主图与缩略图的请求职责更明确 |
| LCP | `2.16 s` | `2.19 s` | 增加 `0.03 s`，没有观察到改善 |
| LCP 元素 | 车辆主图 | 同一车辆主图 | 保持一致 |
| CLS | `0.06` | `0.06` | 保持不变 |

两次 LCP Breakdown 也接近：

| LCP 阶段 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| Time to first byte | `7 ms` | `9 ms` | `+2 ms` |
| Resource load delay | `1,088 ms` | `1,159 ms` | `+71 ms` |
| Resource load duration | `1,012 ms` | `990 ms` | `-22 ms` |
| Element render delay | `49 ms` | `36 ms` | `-13 ms` |

优化后的主图已经使用 `fetchpriority="high"` 且没有使用 `loading="lazy"`，但图片 URL 仍要等待详情 API 返回后才能由 React 创建，因此 Resource Load Delay 仍占 `1,159 ms`；原图下载又使用 `990 ms`。请求优先级更加明确没有在这次单次记录中转化为更低的详情页 LCP，不能把 `2.19 s` 描述成性能改善。

第 6.6 节记录的 Gallery 交互与缓存复测没有发现功能或布局回归，但这项结果不作为 LCP 改善证据。

站内导航使用未登录状态，先等待首页完整加载，再清空 Network 并从车辆卡片进入 `/cars/7003`。这样只保留导航后新增的资源，不混入首页入口、CSS 和字体：

| 首页进入详情页 | 优化前 | 优化后 | 变化与边界 |
| --- | --- | --- | --- |
| 新增请求与传输量 | `6` 个请求，`635 kB` | `6` 个请求，`635 kB` | 保持不变 |
| 新增 JavaScript | 无 | 无 | `CarDetailPage` 已包含在公开入口中 |
| 车辆详情 API | `GET /cars/7003`：`1.5 kB`、`179 ms` | `GET /cars/7003`：`1.5 kB`、`178 ms` | 基本不变 |
| 新增车辆图片 | 4 张非封面图片：`165 kB`、`188 kB`、`192 kB`、`87.3 kB` | 相同 4 张图片，均为 `Low` Priority | 主图已由首页加载，没有再次请求 |
| 其他请求 | 第 6 个请求的名称未单独记录 | `favicon.svg` 构成第 6 个请求 | 当前额外项与详情数据和图片策略无关 |
| 加载反馈 | 未观察到详情区域短暂空白 | 短暂显示 Loading 和空白，缩略图随后逐步出现 | 当前代码在详情查询期间显示 `Loading...`；没有新增路由 Chunk，不能把等待归因于代码拆分 |
| 布局稳定性 | 无明显跳动、撑开或错位 | 无明显布局跳动 | 空间预留继续有效 |

站内导航的请求数量、传输量、API 时间和图片文件均没有下降，说明这条路径没有获得可量化的网络传输收益。它也没有因为现有路由拆分增加 JavaScript 请求；图片调整只让 4 张非封面图片以较低优先级取得。综合直接访问和站内导航证据，详情页不能宣称 LCP 或传输量已经改善，但请求优先级、Gallery 交互和布局稳定性符合预期，同时保留了查询与图片到达期间可见的短暂等待这一限制。

#### 7.5 重新运行并对比 Lighthouse

使用与 Baseline 相同的 Navigation、Mobile、Performance、`Clear storage` 和 `Simulated throttling (default)` 设置，对首页 `/` 与详情页 `/cars/7003` 各运行三次。报告环境为 Lighthouse `13.4.1`、Chromium `155.0.0.0`、Emulated Moto G Power 和 Slow 4G throttling；六轮中页面、API 和图片均正常加载。

优化后的原始结果如下：

| 页面 | 轮次 | Performance | FCP（s） | LCP（s） | TBT（ms） | CLS | Speed Index（s） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `/` | 1 | 65 | 2.9 | 5.8 | 90 | 0.158 | 4.0 |
| `/` | 2 | 67 | 2.9 | 5.8 | 100 | 0.134 | 3.5 |
| `/` | 3 | 66 | 2.9 | 5.8 | 90 | 0.158 | 3.7 |
| `/cars/7003` | 1 | 69 | 2.9 | 7.3 | 70 | 0.071 | 3.1 |
| `/cars/7003` | 2 | 70 | 2.9 | 7.1 | 60 | 0.071 | 3.1 |
| `/cars/7003` | 3 | 70 | 2.9 | 7.0 | 60 | 0.071 | 3.1 |

三轮中位数与第 3.7 节的 Baseline 对比如下：

| 页面 | 指标 | 优化前中位数 | 优化后中位数 | 变化 |
| --- | --- | ---: | ---: | ---: |
| `/` | Performance | 56 | 66 | `+10` |
| `/` | FCP | `3.6 s` | `2.9 s` | `-0.7 s` |
| `/` | LCP | `7.5 s` | `5.8 s` | `-1.7 s` |
| `/` | TBT | `250 ms` | `90 ms` | `-160 ms` |
| `/` | CLS | `0.134` | `0.158` | `+0.024`，没有改善 |
| `/` | Speed Index | `4.1 s` | `3.7 s` | `-0.4 s` |
| `/cars/7003` | Performance | 63 | 70 | `+7` |
| `/cars/7003` | FCP | `3.6 s` | `2.9 s` | `-0.7 s` |
| `/cars/7003` | LCP | `11.0 s` | `7.1 s` | `-3.9 s` |
| `/cars/7003` | TBT | `190 ms` | `60 ms` | `-130 ms` |
| `/cars/7003` | CLS | `0.071` | `0.071` | 不变 |
| `/cars/7003` | Speed Index | `3.6 s` | `3.1 s` | `-0.5 s` |

代表性报告中的主要诊断变化为：

| 页面 | 诊断项目 | 优化前 | 优化后 | 结果 |
| --- | --- | ---: | ---: | --- |
| `/` | Reduce unused JavaScript | `325 KiB` | `118 KiB` | 估算减少 `207 KiB`，与路由和认证代码移出首页入口一致 |
| `/` | Minimize main-thread work | `2.9 s` | `2.3 s` | 减少 `0.6 s` |
| `/` | Render-blocking requests | `600 ms` | `300 ms` | 估算节省减少 `300 ms` |
| `/` | Improve image delivery | `1,014 KiB` | `899 KiB` | 仍有较大的原图交付空间 |
| `/` | Use efficient cache lifetimes | `1,201 KiB` | `1,015 KiB` | 仍有缓存寿命提示 |
| `/` | Long tasks / non-composited animations | `8` / `46` | `8` / `46` | 没有变化 |
| `/cars/7003` | Reduce unused JavaScript | `327 KiB` | `125 KiB` | 估算减少 `202 KiB`，与入口缩小一致 |
| `/cars/7003` | Render-blocking requests | `600 ms` | `300 ms` | 估算节省减少 `300 ms` |
| `/cars/7003` | Improve image delivery | `725 KiB` | `725 KiB` | 没有变化 |
| `/cars/7003` | Use efficient cache lifetimes | `804 KiB` | `804 KiB` | 没有变化 |
| `/cars/7003` | Long tasks | `7` | `9` | 增加 `2` 个，不能声称所有诊断均改善 |

Unused JavaScript 的下降与 Build、Bundle Report 和 Network 记录的入口缩小一致。首页的大部分加载指标改善，但 CLS 没有改善；详情页 Lighthouse LCP 中位数下降，也不能覆盖 Fast 4G Performance Recording 中 LCP 基本不变的结果，因为两种工具使用不同的模拟条件。

图片交付、缓存寿命、详情图发现延迟和 Long Task 波动仍然存在。当前修改没有压缩原图，也没有改变详情图必须等待 API 返回后才能发现的结构，因此这些提示继续作为未改善项保留。

#### 7.6 按改动组作出保留或调整决定

前面的对比已经保存具体数值，这里只记录每组修改的最终决定和边界：

| 改动组 | 最终决定 | 保留边界 |
| --- | --- | --- |
| Route Lazy Loading | 保留当前拆分范围 | 页面专用依赖已移出公开入口；主入口仍超过 `500 kB`，但不加入 `manualChunks`，也不提高阈值隐藏 Warning |
| Google Provider 路由范围 | 保留 | Google Client 只在认证路径取得；额外的一层 Layout 与实际职责一致 |
| 首页图片策略 | 保留当前窄范围策略 | 保留隐藏图片不请求、关键图片优先级和尺寸预留；不宣称只加载可见图片或 CLS 已改善 |
| Gallery 图片策略 | 保留当前简单实现 | 保留优先级、Lazy Loading 和空间预留；不增加 Preload、自定义加载器或更多预取逻辑 |

这些决定确认了初始 JavaScript 和首页加载的实际收益，同时保留主入口体积、原图交付、详情图发现延迟和首页 CLS 等未改善项，不把局部结果描述成所有页面和网络条件都全面变快。



### 8. 完成最终本地回归

第 7 节已经完成性能证据对比和修改保留决定。最后再运行现有静态检查、构建、组件测试和核心 E2E，确认这些优化没有破坏既有功能；这里不重复前面的性能数据。

#### 8.1 运行 ESLint 和 Production Build

最终前端代码完成后已经执行：

```bash
cd uucars-web
npm run lint
VITE_API_BASE_URL=http://localhost:5065 npm run build
```

ESLint 以 `0 errors` 完成，保留 `1 warning`：`CarForm.tsx:77:26` 的 `react-hooks/incompatible-library`。该提示来自 React Hook Form 的 `watch()` 无法安全 Memoise，React Compiler 会跳过该部分优化，不会导致 Lint 失败。

普通 Production Build 成功转换 `2706` 个模块，主入口为 `537.83 kB`，gzip 后为 `159.67 kB`。Vite 仍提示主 Chunk 超过 `500 kB`；这是第 7 节已经保留的限制，不通过提高阈值隐藏。此后没有运行时代码变化，因此没有重复运行相同的前端检查。

#### 8.2 运行现有组件测试

运行全部 Vitest 与 React Testing Library Tests：

```bash
npm test -- --run
```

Vitest `v4.1.11` 共运行 `5` 个测试文件和 `15` 个测试，全部通过，失败数为 `0`，总耗时 `3.04 s`。现有测试已经覆盖基础检查、`ProtectedRoute`、`GoogleSignInButton`、`CarCard` 和 `LoginPage`；本次没有增加用于锁定 Chunk 文件名或短暂加载时序的脆弱测试。

#### 8.3 运行五条 Playwright E2E

运行 E2E 前停止手动启动的 API，并确认 `uucars-sqlserver` 与 `uucars-redis` 容器正在运行。Playwright 随后自动启动测试 API、Vite Development Server 和 Chromium，并使用单个 Worker 执行现有 Suite：

```bash
npm run e2e
```

注册、Seller 创建车辆并提交审核、Admin 审核、Buyer 下单和 Seller 查看订单共 `5` 条流程全部通过，失败数为 `0`，耗时 `30.2 s`。这次结果确认 Lazy Route、Loading 状态、Protected Route、Admin Route 和核心业务导航没有产生功能回归。

该 Suite 使用 Vite Development Server，因此它验证浏览器功能与导航；Production Chunk 的组成仍由普通 Production Build 和第 7 节的构建证据负责。

#### 8.4 检查最终变更范围与临时文件

最后检查功能分支累计范围和当前工作区：

```bash
git status --short
git diff --name-status develop...HEAD
git diff --name-status
git diff --check develop...HEAD
git diff --check
```

分支累计修改集中在 Step 74 的前端加载、图片和构建配置，没有后端业务、数据库 Migration 或 API Contract 变化，也没有发现被纳入版本控制的分析报告、Playwright 输出或其他临时文件。

两个 `git diff --check` 均无输出，说明分支累计变更和当前工作区都没有空白字符错误。

结合前面的 ESLint、Production Build、组件测试、Playwright 和变更范围检查，最终代码通过了本步骤需要的本地回归。现有 ESLint Warning 和主 Chunk Warning 仍被明确保留，不会被误写为已经解决。



### 9. 通过现有 CI/CD 完成发布

本地验收完成后，Step 74 沿用 Step 73 已建立的 CI/CD 流程完成发布，不改变现有发布架构。

#### 9.1 推送功能分支并验证 CI

提交并推送最终修改，确认功能分支的完整 CI 通过：

- Backend；
- Frontend；
- E2E。

Step 74 虽然以前端修改为主，仍运行全部 Jobs，避免只验证单一应用层。

#### 9.2 合并到 `develop` 并创建发布 PR

功能分支 CI 通过后，使用现有 `merge --no-ff` 流程合并到 `develop`。推送并确认 `develop` 的 Backend、Frontend 和 E2E 全部通过，再创建发布 PR：

```text
develop → main
```

PR 必须通过以下 Required Checks：

- Validate Release Source；
- Backend；
- Frontend；
- E2E。

全部通过后使用 Create a merge commit，将已验证的 `develop` 提交发布到 `main`。

#### 9.3 验证生产部署与 Smoke Test

`main` CI 成功后，确认 CD 完成以下结果：

- 前端 Artifact 与后端 Image 使用同一个 Release SHA；
- Azure Container Apps 部署成功；
- Azure Static Web Apps 部署成功；
- Workflow 自动 Smoke Test 通过；
- `release.json` 对应本次发布提交。

随后执行与本次前端加载修改直接相关的非破坏性人工检查：

- 首页正常打开；
- 车辆详情正常打开；
- 登录页和至少一个 Lazy Route 可以正常导航及直接刷新；
- Console 没有 Chunk 加载错误；
- Network 显示对应页面 Chunk 按需加载。

人工检查优先使用公开页面或认证页面，不在生产环境运行会创建车辆、订单或修改审核状态的完整 E2E。

#### 9.4 同步分支并完成收尾

生产部署和 Smoke Test 成功后：

- 将 `main` 的发布 Merge Commit 同步回 `develop`；
- 确认本地和远程长期分支一致；
- 删除已经完成的 Step 74 功能分支。

功能分支只在发布、生产验证和长期分支同步均完成后删除。

#### 9.5 记录发布结果

| 发布边界 | 成功状态 |
| --- | --- |
| CI | 功能分支、`develop`、发布 PR 和 `main` 的要求检查全部通过 |
| CD | 前后端使用同一个 Release SHA，Azure Container Apps 与 Azure Static Web Apps 部署成功 |
| 生产验收 | Workflow 自动 Smoke Test 与人工前端检查通过，Lazy Route 导航、直接刷新和 Chunk 加载正常 |
| 分支收尾 | `main` 发布 Merge Commit 已同步回 `develop`，Step 74 功能分支已删除 |



### Step 74 完成状态

```text
性能优化与本地回归：完成
CI/CD 发布、生产验收与分支收尾：完成
Step 74：完成
```


## Step 75 · 生产就绪完善与 V3.3 最终发布

### 这一步做什么

Step 73 已建立真实 CI/CD 与生产发布路径，Step 74 已完成有测量依据的前端性能优化。Step 75 在此基础上完成 V3 的最后一次生产就绪检查、安全收尾和 `v3.3` 里程碑发布，不再扩展业务功能。

本步骤基于 Step 74 已发布的版本检查真实生产行为，并完成四项范围明确的完善：补全 Hangfire Dashboard 的 Admin 访问链路、让 API Container 以非 Root 用户运行、将生产敏感配置改为 Secret 引用，以及把 `Microsoft.ApplicationInsights.AspNetCore` 从 `2.22.0` 升级到 `2.23.0`。这些修改不扩展业务功能或改变部署架构。

最终发布继续使用现有 CI/CD、Release SHA、Image Digest 和 Production Smoke Test。只有同一发布提交通过必要的自动检查与非破坏性生产验收后，才能创建 `v3.3` Tag、同步长期分支并关闭 V3。

这一步的实施边界如下：

| 范围 | 技术选择与边界 |
| --- | --- |
| 生产状态 | 使用现有 Azure Container Apps、Application Insights 与 Hangfire 能力核对真实状态；只处理有证据的问题 |
| 后台任务管理 | 保留 Hangfire 内置 Dashboard，以现有 JWT 和 Admin 角色补全浏览器访问链路；不重写任务管理页面 |
| 容器安全 | 使用 .NET Runtime Image 已提供的非 Root 用户；不更换技术栈或引入新的容器编排工具 |
| Health Probe | 核对现有平台 Probe 与运行结果；没有故障证据时不新增自定义探针体系 |
| 配置与凭据 | 核对 Key、职责和保存位置；敏感值使用平台 Secret 引用，不读取、复制或记录真实值 |
| 发布 | 复用现有 CI/CD、Release SHA、Image Digest 与 Production Smoke Test；不另建发布流程 |

### 1. 切出功能分支

开始前检查当前提交、分支和现有 Tag：

```bash
git log -1 --oneline --decorate
git tag --sort=-version:refname
```

检查结果：

- `main`、`develop`、`origin/main` 和 `origin/develop` 均指向 Step 74 发布 Merge Commit `648afd6`；
- 当前最新 V3 Tag 是 `v3.2`，尚未创建 `v3.3`；
- 因此 `648afd6` 是 Step 75 的开发起点，不是最终 `v3.3` 发布提交

从上述基线建立收尾分支：

```bash
git switch -c feature/v3-production-readiness
```

### 2. 生产运行状态

UUcars 的生产 API 允许正在运行的容器实例（Replica）在空闲时从 1 个缩减为 0 个，此时云端没有 API 进程持续占用资源。下一个请求到达后，Container Apps 再启动新实例；这种按需恢复称为冷启动，整套空闲缩容机制称为 Scale-to-zero。一次真实访问会依次触发冷启动、API 初始化和后台 Worker 恢复；请求完成后，运行过程还应当在 Application Insights 中留下遥测记录。

#### 2.1 生产 API 冷启动

请求到达时，生产环境没有正在运行的 Replica。Azure Container Apps 根据承接 100% 流量的 Revision `uucars-api--0000011` 创建新实例。Revision 保存一次部署使用的镜像和运行配置，相当于“应该运行什么”；Replica 才是按照这份配置真正启动的容器。该 Revision 使用 Image Digest 指向镜像内容的唯一哈希值，因此启动的是发布时确定的镜像，而不是可能被重新指向其他内容的可变 Tag。

容器不会一启动就立即接收请求。何时接收流量由 Probe 控制：Startup Probe 给 .NET 启动和数据库 Migration 留出时间，Readiness Probe 在端口可用前阻止流量进入，Liveness Probe 则在运行期间判断进程是否需要重启。UUcars 现有的 TCP Probe 通过尝试连接 `8080` 端口判断 API 进程是否已经开始监听，它不会调用业务接口，也不会检查数据库内容。源码没有提供自定义 Health Endpoint，而现有 TCP Probe 已满足当前项目对进程可用性的判断，因此保持不变。

当前项目的实际结果是 Replica 从 0 恢复到 `Ready 1/1`，请求成功进入 API，重启次数仍为 0。这说明当前镜像、端口和冷启动配置可以共同工作。

#### 2.2 后台任务恢复

Hangfire 与 API 运行在同一个 Container 中，所以 Replica 缩容到 0 时，后台 Worker 也会暂停；它不是一个能够独立唤醒 Container App 的外部服务。新 Replica 启动后的恢复顺序是：API 连接 SQL Server 并完成 Migration，注册 `cleanup-expired-tokens`，Hangfire Server 再启动 5 个 Worker 处理 `default` Queue。

生产日志完整记录了这次恢复过程：Hangfire SQL 对象准备完成，Server 和 5 个 Worker 正常启动，Token 清理任务随后执行，并删除了 12 个过期或已撤销的 Refresh Token。这说明 Hangfire 的存储、调度和 Worker 都能够在 API 冷启动后恢复。

清理任务晚于计划时间运行不会让过期 Token 重新有效。

`RefreshTokenService` 在每次刷新时都会立即检查 `IsRevoked` 和 `ExpiresAt`；Hangfire 任务只负责删除已经失效的数据库记录。因此当前 Scale-to-zero 带来的调度延迟影响的是清理时间，不是认证正确性，现有配置符合这个个人项目的实际需要。

后台任务已经能够恢复，但管理入口呈现出不同结果。生产环境直接打开 `/hangfire` 返回 `401 Unauthorized`，只能证明匿名请求被拦截，不能证明 Admin 拥有可用的访问方式。Worker 是否执行和 Dashboard 是否能够登录是两条独立链路：前者已经由生产日志确认，后者仍缺少浏览器能够携带的认证凭据。

#### 2.3 Application Insights 版本修复

同一次访问已经唤醒 Replica，API 日志也确认应用在 Production 环境监听 `8080`，但 Application Insights 中没有形成对应的 Request。项目已经通过 `AddApplicationInsightsTelemetry` 启用 ASP.NET Core 遥测，并由 Serilog Sink 使用同一个 Connection String；因此问题不在于功能未启用，而在于当前使用的 `Microsoft.ApplicationInsights.AspNetCore` 版本。

生产版本使用的是 `Microsoft.ApplicationInsights.AspNetCore 2.22.0`。该版本在包含 Keyed Services 的新版依赖注入环境中存在 Telemetry Module 注册兼容问题，可能导致配置正确但遥测没有发送。`2.23.0` 修复了这项注册问题，因此项目把该依赖从 `2.22.0` 升级到 `2.23.0`：

```bash
dotnet add UUcars.API/UUcars.API.csproj package Microsoft.ApplicationInsights.AspNetCore --version 2.23.0
```

只进行升级版本，不改变现有 Connection String、Telemetry 注册方式或 Serilog 配置。

升级后，检查编译和测试结果：

```bash
dotnet build UUcars.API/UUcars.API.csproj --no-restore

dotnet test UUcars.Tests/UUcars.Tests.csproj --no-restore
```



### 3. 完善 Hangfire 管理入口

第 2 节已经通过生产日志确认 Hangfire Server、Worker 和 Recurring Job 都能在冷启动后恢复。`/hangfire` 返回 401 并不影响这些后台任务继续执行，但它暴露了另一项不完整之处：系统虽然配置了“只允许 Admin”，浏览器却没有把 Admin 身份交给 Dashboard 的正常途径。

#### 3.1 当前入口缺少浏览器认证

Hangfire Dashboard 是 Hangfire 包提供的服务端页面。它由 `Program.cs` 中的 `UseHangfireDashboard` 挂载在 API 请求管道里:

```c#
if (backgroundJobsEnabled)
        app.UseHangfireDashboard("/hangfire", new DashboardOptions
        {
            Authorization = app.Environment.IsDevelopment()
                ? new[] { new HangfireLocalDevAuthorizationFilter() }
                : new[] { new HangfireAdminAuthorizationFilter() }
        });

```

它不经过 `AdminController`，也不是 React Router 管理的前端页面。当前请求链路是：

```text
浏览器打开 API 域名 /hangfire
→ ASP.NET Core Authentication
→ HangfireAdminAuthorizationFilter
→ Hangfire 生成并返回 Dashboard HTML
```

`HangfireAdminAuthorizationFilter` 会检查 `HttpContext.User` 是否已经认证并具有 `Admin` 角色。这个判断本身没有问题，缺少的是在页面导航中建立 `HttpContext.User` 所需的 JWT。

React 调用普通 API 时，Axios 请求拦截器会从 `authStore` 读取 Access Token，并主动加入请求头：

```http
Authorization: Bearer <access-token>
```

在地址栏打开 Dashboard 时，请求由浏览器直接发往 API，不会执行 React 代码和 Axios 拦截器。浏览器会自动携带符合域名、路径和安全规则的 Cookie，却不会读取 React 内存中的 Token，也不会自行构造 `Authorization` Header。因此 JWT Bearer 认证找不到 Token，授权过滤器看到的仍是匿名用户。

现有 `refreshToken` Cookie 不能直接承担这项职责。Refresh Token 是数据库中可撤销、可轮换的长期凭据，只用于向 `/auth/refresh` 换取新的短期 Access Token；它本身不是包含用户和角色 Claims 的 JWT。让 Dashboard 直接使用 Refresh Token，会把“续签登录”和“访问管理页面”两种责任混在同一个凭据中。

#### 3.2 让现有 JWT 支持页面导航

UUcars 已经使用 JWT Bearer 验证身份和角色，不需要为一个管理页面再建立第二套登录体系。范围最小的做法是：登录和刷新成功后，除了把 Access Token 返回给 React，还把同一个短期 Token 写入专供 Dashboard 使用的 HttpOnly Cookie。

HttpOnly Cookie 由浏览器保存和发送，但前端 JavaScript 无法读取。它在这里不是新的用户会话，也不会替代响应 Body 中供 Axios 使用的 Token，只是为同一份 JWT 增加一种适合页面导航的传递方式：

```text
React API 请求
→ Axios 把 JWT 放入 Authorization Header

Hangfire 页面导航
→ 浏览器把同一 JWT 放入 Dashboard 专用 Cookie

两条路径
→ JWT Bearer 验证签名、有效期和 Claims
→ Admin 角色检查
```

Dashboard Cookie 需要遵守以下边界：

- `HttpOnly` 阻止前端脚本读取 Token；
- 生产环境使用 `Secure`，只允许通过 HTTPS 发送；
- `Path` 限制为 `/admin/hangfire`，普通 API 请求不会携带它；
- Cookie 只保存短期 Access Token，Token 到期后 JWT 验证仍会拒绝访问；
- `/auth/refresh` 签发新 Access Token 时覆盖旧值，`/auth/logout` 同时删除该 Cookie；
- 生产环境的前端与 API 位于不同站点，Cookie 的 `SameSite` 属性需要与现有跨站登录方式保持一致；这个属性决定浏览器是否会在跨站请求中携带 Cookie；
- Dashboard 自带的 Antiforgery 校验继续保护重试、删除等写操作：服务端先生成当前页面专用的校验值，修改状态的请求必须带回该值，从而阻止其他站点借用浏览器中的 Cookie 伪造操作。

认证配置、Controller 和 `Program.cs` 都需要使用相同的 Cookie 名称与 Dashboard 路径，因此先把这两个固定值集中起来，避免三个位置各自保存一份字符串。新增 `UUcars.API/Auth/Hangfire/HangfireDashboardAccess.cs`：

```csharp
namespace UUcars.API.Auth.Hangfire;

public class HangfireDashboardAccess
{
    public const string Path = "/admin/hangfire";
    public const string CookieName = "uucars-hangfire-access";
}
```

共享边界确定后，Dashboard Cookie 还要跟随现有认证生命周期创建、更新和删除。修改 `UUcars.API/Controllers/AuthController.cs`， 加入统一的 Cookie 配置与写入、删除方法。生产环境使用 `SameSite=None` 和 `Secure=true`，使 Static Web Apps 发起的跨站登录请求可以接收 Cookie；Development 和 E2E 使用本地 HTTP，因此沿用现有 Refresh Token Cookie 的本地规则：

```csharp
private CookieOptions CreateHangfireDashboardCookieOptions(
    DateTimeOffset? expiresAt = null)
{
    var options = new CookieOptions
    {
        HttpOnly = true,
        Secure = true,
        SameSite = SameSiteMode.None,
        Expires = expiresAt,
        Path = HangfireDashboardAccess.Path
    };

    if (_environment.IsDevelopment() ||
        _environment.IsEnvironment(AppEnvironments.E2E))
    {
        options.SameSite = SameSiteMode.Strict;
        options.Secure = false;
    }

    return options;
}

private void SetHangfireDashboardCookie(
    string accessToken,
    DateTime expiresAt)
{
    Response.Cookies.Append(
        HangfireDashboardAccess.CookieName,
        accessToken,
        CreateHangfireDashboardCookieOptions(expiresAt));
}

private void DeleteHangfireDashboardCookie()
{
    Response.Cookies.Delete(
        HangfireDashboardAccess.CookieName,
        CreateHangfireDashboardCookieOptions());
}
```

邮箱登录与 Google 登录最终都会进入 `CompleteLoginAsync`，所以只需要在这个共用方法中写入一次 Dashboard Cookie。插入位置放在 `SetRefreshTokenCookie` 之后、返回登录响应之前：

```csharp
private async Task<IActionResult> CompleteLoginAsync(
    LoginResponse result,
    string message,
    CancellationToken cancellationToken)
{
    var refreshToken =
        await _refreshTokenService.CreateRefreshTokenAsync(
            result.User.Id,
            cancellationToken);
    SetRefreshTokenCookie(
        refreshToken.Token,
        refreshToken.ExpiresAt);
    
    // 写入专供 Dashboard 使用的 HttpOnly Cookie
    SetHangfireDashboardCookie(
        result.Token,
        result.ExpiresAt);

    return Ok(
        ApiResponse<LoginResponse>.Ok(
            result,
            message));
}
```

刷新登录状态会签发新的 Access Token。`RefreshTokenService.RefreshAsync` 当前只返回 Token 字符串，没有单独返回它的到期时间，因此在 `Refresh` Action 中读取 JWT 已有的 `exp` 值，再覆盖 Dashboard Cookie：

```csharp
SetRefreshTokenCookie(newRefreshToken.Token, newRefreshToken.ExpiresAt);

var accessTokenExpiresAt = new JwtSecurityTokenHandler()
    .ReadJwtToken(newAccessToken)
    .ValidTo;

SetHangfireDashboardCookie(
    newAccessToken,
    accessTokenExpiresAt);
```

最后在 `Logout` Action 清除 `refreshToken` Cookie 后追加：

```csharp
DeleteHangfireDashboardCookie();
```

这样，邮箱登录和 Google 登录负责首次创建 Cookie，Token 刷新负责替换旧值，登出负责移除它；四条路径不会产生彼此不同的 Dashboard 登录状态。

Cookie 能够随登录状态更新后，JWT Bearer 还需要知道如何从中取得 Token。修改 `UUcars.API/Extensions/AuthExtensions.cs`，先加入：

```csharp
using UUcars.API.Auth.Hangfire;
```

随后替换现有 `OnMessageReceived` 中只处理 SignalR 的路径判断。SignalR 的 Query Token 处理仍然保留，但只在请求不属于 Dashboard 时才进入该分支：

```csharp
if (path.StartsWithSegments(HangfireDashboardAccess.Path) &&
    context.Request.Cookies.TryGetValue(
        HangfireDashboardAccess.CookieName,
        out var dashboardToken))
{
    context.Token = dashboardToken;
}
else if (!string.IsNullOrEmpty(accessToken) &&
         path.StartsWithSegments("/hubs"))
{
    context.Token = accessToken;
}
```

路径判断把 Cookie 认证限制在 Dashboard，不会使其他 API 开始接受 Cookie 中的 JWT。默认 API 认证方式仍是现有的 Bearer Header，SignalR 也继续使用已经建立的 Query Token 规则。

#### 3.3 统一后台入口

Dashboard 属于 API，因此新地址使用 API 域名下的 `/admin/hangfire`。这里的 `/admin` 表示它属于后台管理入口，并不意味着请求必须经过 `AdminController`。`Program.cs` 继续把请求交给 Hangfire 中间件，但开发和生产环境统一使用 `HangfireAdminAuthorizationFilter`。在 `UUcars.API/Program.cs` 中用共享路径替换原来的 `/hangfire` 注册，并移除按环境选择匿名过滤器的分支：

```csharp
if (backgroundJobsEnabled)
        app.UseHangfireDashboard(
            HangfireDashboardAccess.Path,
            new DashboardOptions
            {
                Authorization =
                [
                    new HangfireAdminAuthorizationFilter()
                ]
            });
```

开发环境不再由 `HangfireLocalDevAuthorizationFilter` 匿名放行。完成统一授权后，`UUcars.API/Auth/Hangfire/HangfireLocalDevAuthorizationFilter.cs` 已不再被引用，应删除该文件，避免以后误以为本地 Dashboard 仍允许匿名访问。这样本地和生产只有地址中的主机不同，访问规则保持一致：用户先登录 Admin，再进入 Dashboard。

```text
本地 API：      http://localhost:5065/admin/hangfire
生产 API：      https://<api-domain>/admin/hangfire
```

对前端页面来说，React Admin 页面只负责提供入口。`NavLink` 用于 React Router 内部路由，如果把 `/admin/hangfire` 交给它，生产请求会到达 Static Web Apps，而不是 Container Apps 中的 API。因此需要修改 `uucars-web/src/pages/AdminPage.tsx`，由 `VITE_API_BASE_URL` 组成完整后端地址，并使用普通链接打开 Hangfire 页面。

先在现有图标 import 中加入 `Activity`，并在 `tabs` 后面建立后端地址：

```tsx
import { Activity, ClipboardList, LayoutDashboard } from "lucide-react";

const hangfireUrl =
  `${import.meta.env.VITE_API_BASE_URL}/admin/hangfire`;
```

再把入口放在 `<nav>` 内、现有 `tabs.map(...)` 之后。它使用 `<a>` 而不是 `<NavLink>`，因为这是离开 React 应用、前往 API 域名的完整页面导航；样式沿用现有 Tab，但不显示 React Router 的选中状态：

```tsx
<a
  href={hangfireUrl}
  target="_blank"
  rel="noreferrer"
  className="flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium
             transition-colors duration-150"
  style={{
    color: "var(--color-text-secondary)",
    borderBottom: "2px solid transparent",
    marginBottom: "-1px",
  }}
>
  <Activity className="h-3.5 w-3.5" />
  Hangfire Jobs
</a>
```

完整访问链路由此变为：

```text
Admin 登录或恢复登录状态
→ API 写入 Dashboard 专用 HttpOnly Cookie
→ Admin 页面打开 API 域名 /admin/hangfire
→ 浏览器自动携带 Cookie
→ JWT Bearer 恢复用户 Claims
→ HangfireAdminAuthorizationFilter 检查 Admin 角色
→ Hangfire 返回 Dashboard
```

旧 `/hangfire` 不再挂载，避免同时保留两个含义相同的管理入口；只为开发环境匿名放行的过滤器也不再需要。

#### 3.4 验证访问边界

这项修改同时影响后端认证生命周期和前端 Admin 导航，验证需要覆盖凭据的创建、更新、清除和最终访问结果。

| 场景 | 应有结果 |
| --- | --- |
| 未登录直接访问 `/admin/hangfire` | 请求被拒绝，不能看到任务和 Server 信息 |
| 普通用户访问 `/admin/hangfire` | 角色检查失败，不能进入 Dashboard |
| Admin 登录后从管理页面进入 | Dashboard 页面及其 CSS、JavaScript 子请求正常加载 |
| Access Token 刷新后再次进入 | Dashboard Cookie 已被新 Token 覆盖，访问继续有效 |
| Admin 登出后再次进入 | Dashboard Cookie 已删除，请求被拒绝 |
| 访问旧 `/hangfire` | 不再匹配 Dashboard |

`Testing` 和 `E2E` 环境不会注册真实 Hangfire Server 与 Dashboard，因此这些访问边界在连接本地 SQL Server 的 Development 环境中通过浏览器逐项验证。

### 4. 让 API 以普通用户运行

第 3 节处理的是 Hangfire 管理页面如何取得 Admin 身份，同一轮生产核查还暴露了 Container 自身的运行权限。冷启动日志显示 ASP.NET Core 把运行时密钥写入 `/root/.aspnet/DataProtection-Keys`；结合当前 `Dockerfile` 没有指定运行用户，可以确认生产 API 进程使用的是 Root 身份。

Root 是 Linux 中权限最高的用户。Container 虽然限制了进程能够影响的主机范围，但其中的 Root 仍能修改应用目录和系统文件。UUcars 的 API 不需要这些权限，因此需要收紧 Container 内的运行身份。

#### 4.1 确认 API 需要的文件权限

当前根目录 `Dockerfile` 使用 `mcr.microsoft.com/dotnet/aspnet:10.0` 作为最终 Runtime Image。该 Image 已经内置普通用户 `app` 及其 Home 目录，所以不需要自行创建 Linux 用户。

需要确认的是：切换用户后，API 在运行期间会读取和写入哪些位置？

API 从 `/app` 读取发布后的 DLL 和配置；连接 SQL Server、Redis 以及执行 Hangfire Job 都通过网络完成；监听的 `8080` 也不是只有 Root 才能使用的低位端口。这些行为只需要读取应用文件，不要求 `/app` 归 `app` 所有。

真正需要写入的是 Serilog 文件。`LoggingExtensions` 使用相对路径 `logs/uucars-.log`，而 `Dockerfile` 的 `WORKDIR` 是 `/app`，所以日志最终写入 `/app/logs`。这个目录当前由 Root 在构建 Image 时创建；如果只加入 `USER app` 而不调整目录所有权，Serilog 可能因没有写权限而导致 API 启动失败或无法保存文件日志。

因此权限边界是：发布文件继续由 Root 持有并供 `app` 只读访问，只把 `/app/logs` 的所有权交给 `app`。ASP.NET Core 的用户级运行文件则写入 `app` 自己的 Home 目录。生产日志中的 Data Protection 路径会随运行用户改变，但 Container 重建后的密钥持久化属于另一项独立问题；当前没有相关功能故障证据，本次不增加额外密钥存储。

#### 4.2 修改 Dockerfile 的运行阶段

目标文件是仓库根目录的 `Dockerfile`，最终运行阶段只修改两处。

第一处是在创建日志目录后立即把目录所有权交给 `app`。把：

```dockerfile
RUN mkdir -p /app/logs
```

替换为：

```dockerfile
RUN mkdir -p /app/logs \
    && chown app:app /app/logs
```

第二处是在 `ENTRYPOINT` 前加入 `USER app`。`USER` 只影响它后面的 Container 运行命令，不会改变前面由 Root 完成的目录创建、文件复制和 Image 构建过程。修改后的完整 Runtime 阶段应为：

```dockerfile
FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS final
WORKDIR /app

# Serilog 需要在运行时写入这个目录。
RUN mkdir -p /app/logs \
    && chown app:app /app/logs

COPY --from=build /app/publish .

EXPOSE 8080
ENV ASPNETCORE_HTTP_PORTS=8080

# 从这里开始，API 进程使用普通用户运行。
USER app
ENTRYPOINT ["dotnet", "UUcars.API.dll"]
```

这里没有对整个 `/app` 执行 `chown`。`app` 可以读取 Root 复制进来的程序集，却不能在运行时改写这些文件；只有明确需要写入的日志目录获得了写权限。

#### 4.3 确认 Image 中的用户和目录

修改后先只构建 API Image，不启动数据库或应用。这样可以把“Image 是否正确设置用户”和“API 是否能够连接外部依赖”分开验证：

```bash
docker build -t uucars-api:step75 -f Dockerfile .

docker image inspect uucars-api:step75 \
  --format '{{.Config.User}}'

docker run --rm --entrypoint /bin/sh uucars-api:step75 \
  -c 'id && ls -ld /app /app/logs'
```

三项结果分别应当说明：Image 构建成功；默认用户是 `app`；运行用户的 UID 不是 Root 的 `0`。目录信息中 `/app` 可以继续归 Root 所有，但 `/app/logs` 必须归 `app` 所有。只要这层验证成立，API 按当前 Image 默认配置启动时就不会再使用 Root 身份。

#### 4.4 确认 API 仍能完整启动

权限正确并不等于应用一定可用。还需要通过现有 Compose 配置启动 SQL Server、Redis 和 API，确认普通用户能够完成 UUcars 的真实启动过程：

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail 100 api

curl -i "http://localhost:8080/cars?page=1&pageSize=1"

docker compose exec api /bin/sh \
  -c 'id && ls -l /app/logs'
```

`docker compose ps` 应显示 API 正在运行，日志中不应出现 `Permission denied`，并应继续出现 Migration、Hangfire Server 和端口监听的启动记录。公开车辆请求用于确认 API 能够处理流量；Container 内的 `id` 再次确认实际进程环境不是 Root，`/app/logs` 中出现日志文件则证明 Serilog 仍有写入权限。



### 5. 完善生产配置

第 4 节限制了 API 进程在 Container 内能够执行的操作，但进程启动时仍然需要取得数据库连接串、JWT 签名密钥和外部服务凭据。需要确保这些配置能够安全正确地进入系统。

#### 5.1 核对配置的保存位置

同一个项目中的配置会在不同阶段进入系统：

| 进入阶段 | UUcars 中的用途 | 保存位置 |
| --- | --- | --- |
| 前端 Build | API 地址、Google Client ID | `.env.production` |
| GitHub Actions 部署 | Azure 目标资源、部署身份 | Repository Variables、Repository Secrets |
| API Runtime | SQL、JWT、Redis、Resend、R2 | Container Apps 环境变量、Secret |

前端 Build 变量会写入浏览器下载的 JavaScript，因此 `VITE_API_BASE_URL` 和 `VITE_GOOGLE_CLIENT_ID` 都必须是可以公开的标识。GitHub Actions 中的资源组和 Container App 名称只用于定位部署目标，Azure 登录凭据和部署 Token 已保存在 Repository Secrets。

当前 Container App 的运行配置中：SQL 连接串、JWT Secret、Resend API Key、R2 Access Key 以及 Redis 连接串仍以 `Manual entry` 作为环境变量的直接值。它们确实没有进入 Git 或 Image，但 Container Apps 已经提供了专门的 Secret 存储，因此这些凭据不应继续作为普通环境变量值维护。

#### 5.2 使用 Secret 保存敏感值

ASP.NET Core 会把环境变量名称中的双下划线 `__` 转换成配置层级分隔符 `:`。例如，Container 中的 `ConnectionStrings__DefaultConnection` 会覆盖 `appsettings.json` 中的 `ConnectionStrings:DefaultConnection`。

Container Apps Secret 用于保存实际凭据；环境变量的 `secretRef` 则保存 Secret 名称。Container 启动时，平台先解析引用，再把 Secret 的实际值注入原来的环境变量。因此这次修改可以保持 C# 配置读取方式不变，也不需要重新构建 Image：

```text
ConnectionStrings__DefaultConnection
        │
        └── secretref:sql-connection
                    │
                    └── SQL 连接串的实际值
```

需要建立的对应关系为：

| API 环境变量 | Container Apps Secret |
| --- | --- |
| `ConnectionStrings__DefaultConnection` | `sql-connection` |
| `JwtSettings__Secret` | `jwt-secret` |
| `EmailSettings__ApiKey` | `resend-api-key` |
| `StorageSettings__AccessKeyId` | `r2-access-key-id` |
| `StorageSettings__SecretAccessKey` | `r2-secret-access-key` |
| `ConnectionStrings__Redis` | `redis-connection` |

Issuer、Audience、公开 URL、Bucket Name、Account ID 和 Client ID 不具备直接访问服务的能力，继续使用普通环境变量。

#### 5.3 更新 Container App 配置

先在 Azure Portal 的 Container App 中打开 **Secrets**，分别创建表格中的六个 Secret。Secret 的 Key 使用表格右列名称，Value 使用原环境变量中对应的实际值。

使用 Azure Cloud Shell 只更新这六个环境变量，避免同时改动 Image、CPU 和 Memory 等无关配置：

```bash
az containerapp update \
  --name uucars-api \
  --resource-group uucars-rg \
  --set-env-vars \
    "ConnectionStrings__DefaultConnection=secretref:sql-connection" \
    "JwtSettings__Secret=secretref:jwt-secret" \
    "EmailSettings__ApiKey=secretref:resend-api-key" \
    "StorageSettings__AccessKeyId=secretref:r2-access-key-id" \
    "StorageSettings__SecretAccessKey=secretref:r2-secret-access-key" \
    "ConnectionStrings__Redis=secretref:redis-connection" \
  --query "properties.latestRevisionName" \
  --output tsv
```

`secretref:` 告诉 Container Apps 这里填写的是 Secret 引用，而不是要直接交给 API 的文本。命令只改变列出的环境变量，输出的新 Revision 名称将为 `uucars-api--0000012`。

Revision 是 Container Apps 对某一组 Image 与运行配置生成的不可变版本。即使 Image 没有变化，环境变量的更新也会产生新 Revision，让 Azure 可以启动新 Replica 并切换 Traffic，而不覆盖原 Revision 的内容。

#### 5.4 确认新配置正常运行

先查询新 Revision 实际使用的 Image 和 Secret 引用，避免只根据 Portal 表单判断配置已经生效：

```bash
az containerapp revision show \
  --name uucars-api \
  --resource-group uucars-rg \
  --revision uucars-api--0000012 \
  --query "properties.template.containers[0].{Image:image,SecretRefs:env[?secretRef!=null].{Variable:name,Secret:secretRef}}" \
  --output jsonc
```

查询结果应显示六个环境变量都指向预期的 Secret。Azure Portal 中，`uucars-api--0000012` 获得 `100%` Traffic，Replica 为 `Ready 1/1`、`Running`，Restart 次数为 `0`；生产车辆查询继续返回 `success: true` 和分页数据。这次变更是在原生产版本上完善运行配置，没有重新构建或发布代码。

### 6. 完成检查并发布

#### 6.1 提交前检查

运行本地检查：

```bash
dotnet build
dotnet test

cd uucars-web
npm run lint
npm test -- --run
npm run build
```

后端必须完成编译并通过全部测试；前端必须通过 Lint、组件测试和 Production Build。检查工作区，确认提交中没有 Secret、构建产物或临时诊断文件：

```bash
cd ..
git status --short
```

#### 6.2 通过 CI/CD 发布

提交本步骤最后的 Application Insights 修复与文档同步：

```bash
git add .
git commit -m "feat: production config down"
git push -u origin feature/v3-production-readiness
```

确认功能分支的 Backend、Frontend 和 E2E 三个 CI Job 全部通过。使用 `--no-ff` 合并到 `develop`，推送并再次确认 `develop` CI 通过。

```bash
git switch develop
git pull --ff-only origin develop
git merge --no-ff feature/v3-production-readiness -m "merge: production readiness into develop"
git push origin develop
```

发布使用 `develop → main` Pull Request。PR 必须通过 Validate Release Source、Backend、Frontend 和 E2E，再使用 **Create a merge commit** 合并。`main` 的 CI 成功后，CD 会基于同一个 Release SHA 构建前端 Artifact 和后端 Image，并将 Image Digest 部署到 Azure Container Apps。

#### 6.3 生产验收

CD 中的 Production Smoke Test 必须确认公开车辆接口、前端入口和 `release.json` 正常。人工验收覆盖以下生产行为：

| 验收项 | 通过条件 |
| --- | --- |
| Hangfire Dashboard | 未登录和普通用户不能进入；Admin 登录后可以打开 `/admin/hangfire` |
| API Container | 进程使用 `app` 用户，`/app/logs` 可以生成 Serilog 日志 |
| Application Insights | 访问生产 `/cars` 后能够查询到对应的新 Request |
| 发布一致性 | 前端 `release.json`、后端 Image 和 CD Run 对应同一个 Release SHA |

生产验收不运行会创建车辆、订单或改变审核状态的完整 E2E。任何一项失败都保留当前 Revision 和日志进行定位，不创建 `v3.3` Tag。

#### 6.4 创建 V3.3 里程碑

全部生产验收通过后，在 `main` 的发布 Merge Commit 上创建并推送 Tag：

```bash
git switch main
git pull --ff-only origin main
git tag -a v3.3 -m "release: v3.3"
git push origin v3.3
```

将该发布提交快进同步回 `develop`。

```bash
git switch develop
git pull --ff-only origin develop
git merge --ff-only main
git push origin develop
```

确认本地与远程的 `main`、`develop` 都包含 `v3.3` 后，删除功能分支

```bash
git branch -d feature/v3-production-readiness
git push origin --delete feature/v3-production-readiness
```



### Step 75 完成状态

```text
生产运行状态：验证完成
Hangfire Dashboard 管理入口：生产验证完成
API Container 非 Root：生产验证完成
生产配置与 Secret Reference：验证完成
Application Insights 遥测：生产验证完成
CI/CD 与 v3.3 发布：完成
```


## 后续修复记录

### Fix 1 · 并发 Refresh Token 请求竞态条件（Refresh Token Rotation Race Condition）

#### 1. 创建修复分支

```bash
git checkout develop
git pull origin develop
git checkout -b fix/refresh-token-rotation-race-condition
git push -u origin fix/refresh-token-rotation-race-condition
```

#### 2. 问题描述

前端应用启动, 并成功登陆后，快速连续刷新登录后的页面，用户被自动登出。

具体来说：前端在应用启动时通过 `AuthInitializer` 组件调用 `authStore.initialize()`，检测到 localStorage 里有 `user` 数据后，向 `/auth/refresh` 发送请求，用 HttpOnly cookie 里的 refresh token 换取新的 access token，实现页面刷新后的静默重登录。

**当用户快速连续刷新页面时**，浏览器会在极短时间内启动多个页面实例，每个实例都独立执行 `initialize()`。由于 `isInitializing` 只是 Zustand 的 UI 渲染标志，无法阻止两个调用同时执行到 `axios.post` 那一行，结果是两个请求几乎同时发出，携带的是**同一个 refresh token**。

后端 `RefreshTokenService.RefreshAsync()` 实现了 token rotation：第一个请求到达后，旧 token 被标记为 `IsRevoked = true`，新 token 写入数据库。第二个请求随后到达，查到的 token 已经是 revoked 状态，触发安全机制 `RevokeAllByUserIdAsync()`，撤销该用户所有 token，返回 400。前端 `catch` 块执行 `clearAuth()`，用户被登出。

#### 3. 根本原因

`isInitializing` 是 Zustand state，只控制 UI 渲染，不是执行锁。两个并发的 `initialize()` 调用都能同时通过 `if (!user)` 检查并到达 `axios.post`，形成竞态。

#### 4. 解决方案

设置模块级 Promise 锁（In-flight Deduplication）

在 `authStore.ts` 模块级别（store 外部）声明一个 `initializePromise` 变量。`initialize()` 执行时先检查这个变量：

- 如果已有飞行中的 Promise，直接返回它，不发新请求
- 如果没有，创建 Promise 并赋值给 `initializePromise`，`finally` 里清空

这样无论多少个并发调用，实际只会发出一个 HTTP 请求，后续调用都等待并复用第一个请求的结果。这个模式叫做 **Request Coalescing（请求合并）** 或 **In-flight Deduplication（飞行中去重）**。

```c#
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { User } from "@/types";
import axios from "axios";

interface AuthState {
  ...
}

// fix： 定义模块级 Promise 锁
let initializePromise: Promise<void> | null = null;

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({

      ...

      initialize: async () => {
        const { user } = get();

        // localStorage里没有user信息 → 从未登录过，无需refresh
        if (!user) {
          set({ isInitializing: false });
          return;
        }

        // 有user信息 → 尝试用 refresh token (cookie) 换新的 access token

        if (initializePromise) {
          console.log(111);
          return initializePromise;
        }

        initializePromise = (async () => {
          try {
            const response = await axios.post(
              `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
              null,
              { withCredentials: true },
            );
            const newAccessToken = response.data.data.accessToken;
            set({ accessToken: newAccessToken, isInitializing: false });
          } catch {
            // refresh token也失效了 → 清除登录态
            set({ user: null, accessToken: null, isInitializing: false });
          } finally {
            initializePromise = null;
          }
        })();
        return initializePromise;
      },
    }),
    {
      name: "auth-storage", // localStorage 里的 key 名称
      ...
      }),
    },
  ),
);

```

#### 5. 测试并合并分支

用户登录成功后，在当前页面连续刷新，在 DevTools 的 Network 面板中观察到只发送一次 Refresh 请求。

合并回主分支

```bash
git add .
git commit -m "fix: prevent concurrent refresh token requests on initialize"
git push origin fix/refresh-token-rotation-race-condition

# 合并回 develop
git checkout develop
git merge --no-ff fix/refresh-token-rotation-race-condition \
  -m "merge: fix/refresh-token-rotation-race-condition into develop"
git push origin develop

# 删除功能分支
git branch -d fix/refresh-token-rotation-race-condition
git push origin --delete fix/refresh-token-rotation-race-condition
```



### Fix 2 · 生产环境 Refresh Token Cookie 跨域丢失

#### 1. 创建修复分支

```bash
git checkout develop
git pull origin develop
git checkout -b fix/cookie-samesite-production
git push -u origin fix/cookie-samesite-production
```

#### 2. 问题描述

部署到 Azure 后，用户登录成功，但浏览器里没有 `refreshToken` cookie。本地开发完全正常。导致生产环境任何页面刷新都会登出，因为 `initialize()` 调用 `/auth/refresh` 时没有 cookie 可以携带。

#### 3. 根本原因

本地开发时前端（`localhost:5173`）和后端（`localhost:5000`）同域，我们在SetRefreshTokenCookie里显式设置的`SameSite=Strict` 没有问题。

```c#
var cookieOptions = new CookieOptions
{
    HttpOnly = true,
    Secure = true,
    SameSite = SameSiteMode.Strict, // ← 显式设置
    Expires = expiresAt,
    Path = "/"
};
```

但是， 部署到 Azure 后，前端（`xxx.azurestaticapps.net`）和后端（`xxx.azurecontainerapps.io`）是不同域名，属于跨域。浏览器对 `SameSite=Strict` 的处理是：跨域请求时直接拒绝存储 cookie，`Set-Cookie` 响应头被静默忽略。

同理，`Logout` 里的 `Cookies.Delete` 也因为属性不匹配而删不掉 cookie。

**那么之前的版本为什么要设置 `SameSite = SameSiteMode.Strict`?**

`SameSite` 的本质目的是防御 **CSRF（跨站请求伪造）攻击**。

攻击场景：用户登录了网站，坏人的网站偷偷发一个请求到 API，浏览器会自动携带 cookie，服务器以为是合法用户操作。

- `Strict`：最严格，任何跨域请求都不带 cookie，CSRF 完全无法成立
- `Lax`：部分防护，导航跳转可以带，`fetch`/`XHR` 不带
- `None`：不防护，所有请求都带 cookie，但需要额外的 CSRF 防护手段

当前架构是**前后端分离 + 不同域名**，这本身就是跨域。前端发的每一个请求对浏览器来说都是"跨站"的，`Strict` 和 `Lax` 都会把自己的请求拦掉。

用了 `None` 之后 CSRF 防护就靠其他手段来补：

- 我们的 CORS 已经配了 `WithOrigins(allowedOrigins)`，只允许指定域名，不是 `*`
- `AllowCredentials()` 配合指定 Origin，浏览器会验证请求来源
- 这两个加在一起已经把 CSRF 的风险降到很低了

#### 4. 解决方案

跨域场景下 cookie 必须设置 `SameSite=None` + `Secure=true`。生产环境通过 `IsDevelopment()` 判断切换。

- 本地环境

    ```bash
    SameSite=None
    Secure=false
    ```

- 生产环境

    ```bash
    SameSite=None
    Secure=true
    ```

修改 `AuthController.cs` 里的 `SetRefreshTokenCookie` 方法：

```c#

private void SetRefreshTokenCookie(string token, DateTime expiresAt)
{
    var cookieOptions = new CookieOptions
    {
        HttpOnly = true,
        Secure = true,
        SameSite = SameSiteMode.None, //允许跨域， 防 CSRF 通过其他配置
        Expires = expiresAt,
        Path = "/"
    };

    ,,,
}
```

更新 `Logout`

```c#

[HttpPost("logout")]
[EnableRateLimiting(RateLimitPolicies.Write)]
public async Task<IActionResult> Logout(CancellationToken cancellationToken)
{
    ...

    // 清除 Cookie
    Response.Cookies.Delete("refreshToken", new CookieOptions
    {
        Path = "/", // 和 SetRefreshTokenCookie 里的 Path 保持一致，否则删不掉
        SameSite = SameSiteMode.None, // 必须和 Set-Cookie 时的属性一致才能删掉
        Secure = true
    });

    return Ok(ApiResponse<object>.Ok("Logged out successfully"));
}
```

#### 5. 测试并合并分支

部署到 Azure 后，登录成功，浏览器 Application → Cookies 里可以看到 `refreshToken`。刷新页面不再登出。Logout 后 cookie 被正确清除。

合并分支：

```bash
git add .
git commit -m "fix: use SameSite=None in production for cross-origin cookie"
git push origin fix/cookie-samesite-production

git checkout develop
git merge --no-ff fix/cookie-samesite-production \
  -m "merge: fix/cookie-samesite-production into develop"
git push origin develop

git branch -d fix/cookie-samesite-production
git push origin --delete fix/cookie-samesite-production

```

合并回main分支

```bash
git checkout main
git pull origin main
git merge --no-ff develop \
  -m "merge: fix/cookie-samesite-production into main"
git push origin main
git checkout develop
```



### Fix 3 · 图片上传组件体验优化

#### 1. 创建修复分支

```bash
git checkout develop
git pull origin develop
git checkout -b fix/ImageUploader-ux-improvements
git push -u origin fix/ImageUploader-ux-improvements
```

#### 2.  问题描述

图片上传组件的拖拽和删除各占一小块固定区域，操作不直观。`SortableImageItem` 中拖拽手柄是右下角一个独立小图标，而删除按钮是右上角另一个独立小图标，用户必须精确点在对应的小区域内才能触发操作。不如那种"整卡片可拖、悬浮才显示反馈、删除区域自动隔离"的模式直观。

同时，添加图片按钮 `Add Images`是网格下方独立按钮，不是网格内的方块, 这导致 **图片网格和`Add Images`按钮是视觉上分离的两段**。按钮是标准横向按钮，不是跟图片同尺寸、排在网格末尾的方块，这种设计和"添加照片"方块体验相比有差距。

#### 3. 根本原因

根本原因是：现有设计靠"手柄和删除按钮物理位置分开"来避免两者抢事件，这是可行但不够友好的规避方式；没有用到 dnd-kit `activationConstraint`（8px 位移阈值）本身已经具备的"单纯点击不触发拖拽"能力，也没有给删除按钮做事件隔离。

而对应添加图片功能按钮的设计， 三块内容（已上传图片、待上传预览、添加按钮）原本写成了三个独立的 `<div>`，天然不在同一个 flex 布局里，所以"添加"没法自然排进网格序列的最后一项。

#### 4. 解决方案

要实现整卡片可拖，删除按钮完全隔离拖拽感知，不再靠"手柄和删除按钮物理位置分开"这种规避方式，而是让整个卡片都能响应拖拽手势，删除按钮自己拦截事件、确保永远不会被误判成拖拽起点。

**优化 `SortableImageItem`组件：**

- `{...attributes} {...listeners}` 从手柄按钮挪到整个卡片
- 拖拽手柄整个去掉， 不再需要一个独立的小手柄，整张卡片本身就是拖拽触发区

```tsx
import type { CarImage } from "@/types";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

interface SortableImageItemProps {
  image: CarImage;
  onDelete: () => void;
  isDeleting: boolean;
}
/* -- 已上传图片：可拖拽排序的单个图片项 - */
function SortableImageItem({
  image,
  onDelete,
  isDeleting,
}: SortableImageItemProps) {
  // useSortable 把这个元素注册为可排序项
  // attributes/listeners 绑在整个卡片上（不再是独立手柄）：
  // 单纯点击（没有产生 8px 位移，见 ImageUploader 里的 activationConstraint）
  // 不会触发拖拽，配合删除按钮自己拦截事件（见下面），足以区分"点删除"和"开始拖拽"
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: image.id });

  return (
    <div
      ref={setNodeRef}
      className="relative"
      {...attributes}
      {...listeners}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
      <img
        src={image.imageUrl}
        alt="Car"
        className="h-24 w-24 rounded-lg object-cover"
      />

      {/* 删除按钮 */}
      <button
        onClick={onDelete}
        disabled={isDeleting}
        className="absolute -right-2 -top-2 flex h-5 w-5
                           items-center justify-center rounded-full
                           bg-red-500 text-xs text-white
                           hover:bg-red-600"
      >
        ×
      </button>
    </div>
  );
}

export default SortableImageItem;

```

**图片删除图标阻止冒泡**：

给删除按钮加 `onPointerDown={(e) => e.stopPropagation()}`，这样按下删除按钮的这个动作，根本不会冒泡到外层触发拖拽感知，不管按下去之后手指有没有轻微移动，都不会被误判成拖拽起点。同时删除按钮显式加了 `cursor-pointer`，覆盖父级 `cursor-grab` 的光标样式，鼠标移到删除图标上会正确切回普通指针

```tsx
function SortableImageItem({
  image,
  onDelete,
  isDeleting,
}: SortableImageItemProps) {
  ...

  return (
    <div
      ref={setNodeRef}
      className="relative"
      {...attributes}
      {...listeners}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
      ...

      {/* 删除按钮：onPointerDown 阻止冒泡，保证按下这个按钮永远不会被
          外层的拖拽感知捕获，不管按下后有没有轻微位移 */}
      <button
        onClick={onDelete}
        onPointerDown={(e) => {e.stopPropagation()}}
        disabled={isDeleting}
        className="absolute -right-2 -top-2 flex h-5 w-5
                           items-center justify-center rounded-full
                           bg-red-500 text-xs text-white
                           hover:bg-red-600 cursor-pointer"
      >
        ×
      </button>
    </div>
  );
}
```

**新增悬浮遮罩**:

 使用Tailwind 的 `group`/`group-hover`， 这样鼠标移入卡片时才显现半透明遮罩，提示"这里可以拖动"；`pointer-events-none` 保证这层遮罩不会挡住下面删除按钮的点击。

```tsx
function SortableImageItem({
  image,
  onDelete,
  isDeleting,
}: SortableImageItemProps) {
  ...
  return (
    <div
      ref={setNodeRef}
      className="group relative cursor-move active:cursor-grabbing"
      {...attributes}
      {...listeners}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
      <img
        src={image.imageUrl}
        alt="Car"
        className="h-24 w-24 rounded-lg object-cover"
      />

      {/* 悬浮遮罩：只在鼠标移入时显现，提示"这里可以拖动"；
          pointer-events-none 避免挡住下面删除按钮的点击 */}
      <div className="pointer-events-none absolute inset-0 rounded-lg bg-black/0 transition-colors group-hover:bg-black/20" />

      {/* 删除按钮 */}
      ...
    </div>
  );
}
```

**添加图片按钮 `Add Images`的布局优化：**

优化 `ImageUploader` 组件，把原来三个独立区块（已上传图片网格、待上传预览网格、按钮区块）合并成一个 `flex flex-wrap` 容器，让三个功能块在同一行横向依次显示。

```tsx
...

export default function ImageUploader({ carId, images }: ImageUploaderProps) {
  ...

  return (
    <div className="space-y-4">
      <h2 className="font-semibold">Images</h2>

      {/* 图片网格：已上传图片（可拖拽排序）+ 待上传预览 + 末尾的"添加"方块，统一放在同一行 */}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
      >
        <SortableContext
          items={localImages.map((img) => img.id)}
          strategy={rectSortingStrategy}
        >
          <div className="flex flex-wrap gap-3">

            {/* 已上传的图片列表：可拖拽排序 */}
            {localImages.map((image) => (
              <SortableImageItem
                key={image.id}
                image={image}
                onDelete={() => deleteMutation.mutate(image.id)}
                isDeleting={
                  deleteMutation.isPending &&
                  deleteMutation.variables === image.id
                }
              />
            ))}

            {/* 待上传文件：每一项独立显示上传中或失败重试，互不影响 */}
            {pendingFiles.map((pending) => (
              <div key={pending.id} className="relative">
                <img
                  src={pending.previewUrl}
                  alt="Preview"
                  className="h-24 w-24 rounded-lg object-cover"
                />

                ...
              </div>
            ))}

            {/* 选择新图片：上传图片按钮 */}
            <div className="space-y-3">
              ...
            </div>
          </div>
        </SortableContext>
      </DndContext>
    </div>
  );
}
```

`DndContext`/`SortableContext` 现在包住整个网格（不只是已上传图片那部分）。 这不影响拖拽逻辑，因为 dnd-kit 只会追踪调用了 `useSortable` 的元素，待上传预览和添加图片本身没有调用这个 Hook，混在同一个容器里不会被误判成可拖拽项。

**改造添加图片按钮：**

新增一个 `h-24 w-24` 虚线边框方块（`Plus` 图标 + "Add" 文字），用 `canAddMore` 控制显隐，作为整个 `.map()` 序列里的最后一项。

```tsx
...

export default function ImageUploader({ carId, images }: ImageUploaderProps) {
  ...

  // 已有图片 + 待上传数量是否已达上限，达到就不再显示"添加"方块
  const canAddMore = localImages.length + pendingFiles.length < MAX_IMAGES;

  return (
    <div className="space-y-4">
      <h2 className="font-semibold">Images</h2>

      {/* 图片网格：已上传图片（可拖拽排序）+ 待上传预览 + 末尾的"添加"方块，统一放在同一行 */}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
      >
        <SortableContext
          items={localImages.map((img) => img.id)}
          strategy={rectSortingStrategy}
        >
          <div className="flex flex-wrap gap-3">
            {/* 已上传的图片列表：可拖拽排序 */}

            ...

            {/* 待上传文件：每一项独立显示上传中或失败重试，互不影响 */}

            ...

            {/* 添加图片：跟图片同尺寸的方块，始终排在网格最后一个 */}
            {canAddMore && (
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="flex h-24 w-24 flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-gray-300 text-gray-400 transition-colors hover:border-gray-400 hover:text-gray-500"
              >
                <Plus className="h-5 w-5" />
                <span className="text-[10px]">Add</span>
              </button>
            )}
          </div>
        </SortableContext>
      </DndContext>

      {/* 隐藏的原生文件选择 input，multiple 允许一次选多个文件 */}
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        className="hidden"
        onChange={handleFileChange}
      />
      <p className="text-xs text-gray-500">
        JPEG, PNG or WebP · Max 5 MB per image · Up to {MAX_IMAGES} images total
      </p>
    </div>
  );
}

```

**调整图片区域的位置**：

现在的 `Edit Car`页面中，"文本表单 + Save Changes 按钮"在上面、"Images + Add Images 按钮"在下面，非常自然地会以为"是不是要先点 Save Changes，图片才会跟着车辆信息一起保存"。而实际上，`Save Changes` 只负责保存**文本字段**（Title/Brand/Model 这些），跟图片完全无关——图片是选中即上传、每张独立立刻持久化的，不需要点 `Save Changes` 才生效。

这个纯粹由布局顺序制造出来的误导需要优化一下：把 `Images` 区块整体挪到 `CarForm` 上面。

```tsx
export default function EditCarPage() {
  ...

  return (
    <div className="mx-auto max-w-2xl space-y-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Edit Car</h1>
        {/* 提交审核按钮 */}
        <Button
          onClick={() => submitMutation.mutate()}
          disabled={submitMutation.isPending}
        >
          {submitMutation.isPending ? "Submitting..." : "Submit for Review"}
        </Button>
      </div>

      {/* 图片上传 */}
      <ImageUploader carId={carId} images={car.images} />

      {/* 车辆信息表单，defaultValues 填入已有数据 */}
      ...
    </div>
  );
}

```

#### 5. 测试并合并分支

修改完成之后:

- 拖拽手柄移除，整个卡片能实现拖拽
- 添加图片按钮和图片卡片外形一致，并并列展示
- 车辆编辑页面的图片区域移到`CarForm`之前

合并分支

```bash
git add .
git commit -m "fix: improve ImageUploader UX"
git push origin fix/ImageUploader-ux-improvements

git checkout develop
git merge --no-ff fix/ImageUploader-ux-improvements \
  -m "merge: fix/ImageUploader-ux-improvements into develop"
git push origin develop

git branch -d fix/ImageUploader-ux-improvements
git push origin --delete fix/ImageUploader-ux-improvements
```



### Fix 4 · 车辆发布体验优化（图片预上传）

#### 1. 创建修复分支

```bash
git checkout develop
git pull origin develop
git checkout -b fix/add-images-when-create-car
git push -u origin fix/add-images-when-create-car
```

#### 2. 问题描述

创建车辆阶段无法预先选图片，当前流程：

CreateCarPage 只有 CarForm，用户填完信息点 Create Draft 后，carsApi.create 成功才跳转到 EditCarPage，图片必须等跳转过去之后才能添加。用户体验上应该允许"填资料的同时就能选好图片"，不需要先创建、再跳页面、再选图。

#### 3. 根本原因

CarImage 在数据库里通过 CarId 外键归属于一辆具体的车（AddImagesBatchAsync 第一步就是 _carRepository.GetByIdAsync(carId, ...)，车不存在直接 404）。这意味着图片必须挂在一个已存在的 carId 上，而 CreateCarPage 阶段车辆还没创建，天然不具备这个前提。

#### 4. 解决方案

不改后端任何接口，前端在 CreateCarPage 里让用户"先选图片、暂存在本地、不真正上传"，等 carsApi.create 真正成功拿到 car.id 之后，紧接着调用已有的 carsApi.uploadImagesBatch(car.id, files) 把暂存的文件批量传上去；如果图片上传失败，不影响创建结果，依然跳转 EditCarPage，让用户在编辑页重新添加。

**新增本地状态数组**：

`CreateCarPage` 现状完全没有跟图片相关的状态。要让用户"先选图片、暂存本地、提交时才真正上传"，需要一个新的本地状态数组，装"已选中但还没上传"的文件。 这里跟 ImageUploader 里的 PendingFile 不同——PendingFile 需要 status: "uploading" | "error"，是因为那边选完立即发请求；这里选完完全不发请求，只是本地暂存，所以不需要状态字段，只需要文件本身和预览地址：

```tsx
// 创建阶段本地暂存的图片：车辆还不存在，不能真正上传，
// 只在本地生成预览，等提交成功拿到 carId 才批量上传
interface LocalImage {
  id: string;
  file: File;
  previewUrl: string;
}

export default function CreateCarPage() {
 ...
}

```

对应组件内部新增状态：

```tsx
export default function CreateCarPage() {
  // 本地暂存的图片（车辆还不存在，不能真正上传）
  const [localImages, setLocalImages] = useState<LocalImage[]>([]);
  ...
}
```

如果我们有了本地暂存的图片数据，需要渲染这部分数据， 这部分数据渲染的功能，我们创建一个独立的组件`ImagePicker`, 并把数据和更新数据的操作传递过去, 这样根据本地不同的数据，就能渲染出不同的车辆图片。

```tsx
export default function CreateCarPage() {
  // 本地暂存的图片（车辆还不存在，不能真正上传）
  const [localImages, setLocalImages] = useState<LocalImage[]>([]);

  ...

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <h1 className="text-2xl font-bold">List Your Car</h1>

      {/* image selector */}
      <ImagePicker images={localImages} onChange={setLocalImages} />

      <CarForm
        onSubmit={handleSubmit}
        isSubmitting={createMutation.isPending}
        submitLabel="Create Draft"
      />
    </div>
  );
}
```

**创建图片本地选择器组件`ImagePicker`**

和`ImageUploader`不同，`ImagePicker`内部**完全不需要**任何网络请求:

- 没有 `carsApi` 导入
- 没有 `useMutation`
- 没有 `useQueryClient`

但需要选择、删除、拖拽这三件事，它们都只是纯数组操作。同时，`ImagePicker` 只负责"展示 + 触发变化"，不自己拥有状态，这是标准的**受控组件**模式，跟 `CarForm` 的 `onSubmit`/`defaultValues` 是同一个思路。

```tsx
interface ImagePickerProps {
  // 受控组件：状态由父组件持有，这里只负责展示和触发变化
  images: LocalImage[];
  onChange: (images: LocalImage[]) => void;
}

export default function ImagePicker({ images, onChange }: ImagePickerProps) {


  /* --- 选择 --- */
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    ...
    onChange(...);
  };
  /* --- 删除 --- */
  // 纯本地数组操作，没有对应的后端记录，不发请求
  const handleDelete = (id: string) => {
    ...
    onChange(...);
  };

  /* --- 拖拽 --- */
  // 拖拽结束：纯本地重排，没有已持久化的 SortOrder 需要同步给后端
  const handleDragEnd = (event: DragEndEvent) => {
    ...
    onChange(...);
  };

  const canAddMore = images.length < MAX_IMAGES;

  return (
    <div className="space-y-2">
      ...
    </div>
  );
}

```

完善选择+删除+拖拽逻辑，渲染数据（复用可拖拽卡`SortableImageItem`)

```tsx
import { useRef } from "react";
import { toast } from "sonner";
import { Plus } from "lucide-react";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable";
import SortableImageItem from "./SortableImageItem";
import type { LocalImage } from "@/pages/CreateCarPage";

const MAX_IMAGES = 10; // 与后端 AddImagesBatchAsync 的上限保持一致

interface ImagePickerProps {
  // 受控组件：状态由父组件持有，这里只负责展示和触发变化
  images: LocalImage[];
  onChange: (images: LocalImage[]) => void;
}

export default function ImagePicker({ images, onChange }: ImagePickerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
  );
  const canAddMore = images.length < MAX_IMAGES;

  /* --- 选择 --- */
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const fileArray = Array.from(files);

    // 数量上限：只在本地拦截，此时没有 carId，无法调后端校验
    if (images.length + fileArray.length > MAX_IMAGES) {
      toast.error(
        `A car can have at most ${MAX_IMAGES} images. ` +
          `Currently selected ${images.length}, ` +
          `you selected ${fileArray.length} more.`,
      );
      if (inputRef.current) inputRef.current.value = "";
      return;
    }

    const newImages: LocalImage[] = fileArray.map((file) => ({
      id: `local-${Date.now()}-${Math.random()}`,
      file,
      previewUrl: URL.createObjectURL(file),
    }));

    onChange([...images, ...newImages]);

    if (inputRef.current) inputRef.current.value = "";
  };
  /* --- 删除 --- */
  // 纯本地数组操作，没有对应的后端记录，不发请求
  const handleDelete = (id: string) => {
    const target = images.find((img) => img.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    onChange(images.filter((img) => img.id !== id));
  };

  /* --- 拖拽 --- */
  // 拖拽结束：纯本地重排，没有已持久化的 SortOrder 需要同步给后端
  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = images.findIndex((img) => img.id === active.id);
    const newIndex = images.findIndex((img) => img.id === over.id);

    onChange(arrayMove(images, oldIndex, newIndex));
  };

  return (
    <div className="space-y-2">
      <h2 className="font-semibold">Images</h2>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
      >
        <SortableContext
          items={images.map((img) => img.id)}
          strategy={rectSortingStrategy}
        >
          <div className="flex flex-wrap gap-3">
            {images.map((img) => (
              <SortableImageItem
                key={img.id}
                image={{ id: img.id, imageUrl: img.previewUrl }}
                onDelete={() => handleDelete(img.id)}
                isDeleting={false}
              />
            ))}

            {/* 添加图片：跟图片同尺寸的方块，始终排在最后一个 */}
            {canAddMore && (
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="flex h-24 w-24 flex-col items-center justify-center gap-1
                           rounded-lg border-2 border-dashed border-gray-300
                           text-gray-400 transition-colors
                           hover:border-gray-400 hover:text-gray-500"
              >
                <Plus className="h-5 w-5" />
                <span className="text-[10px]">Add</span>
              </button>
            )}
          </div>
        </SortableContext>
      </DndContext>

	  {/* 隐藏的原生文件选择 input，multiple 允许一次选多个文件 */}
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        className="hidden"
        onChange={handleFileChange}
      />
      <p className="text-xs text-gray-500">
        JPEG, PNG or WebP · Max 5 MB per image · Up to {MAX_IMAGES} images total
      </p>
    </div>
  );
}
```

注意：复用`SortableImageItem` 会有类型不匹配

`SortableImageItem` 现在的 prop 类型是 `image: CarImage`,而本地暂存的文件对象长得不一样(`id` 是字符串、字段叫 `previewUrl` 不是 `imageUrl`)。

需要把 `SortableImageItem` 依赖的类型**收窄成它真正需要的最小形状**——它其实只用到 `id` 和 `imageUrl` 两个字段,不需要整个 `CarImage`。这样两边都能类型安全地复用同一个展示组件。

```tsx
// 只依赖"展示 + 拖拽 + 删除"真正需要的字段，不绑定具体是
// 已持久化的 CarImage，还是本地文件生成的预览对象——
// CarImage 结构上天然满足这个形状，可以直接传入，不需要改 ImageUploader
export interface ImageLike {
  id: string | number;
  imageUrl: string;
}

interface SortableImageItemProps {
  image: ImageLike;
  onDelete: () => void;
  isDeleting: boolean;
}
/* -- 已上传图片：可拖拽排序的单个图片项 - */
function SortableImageItem() {
 ...
}
```

**重写表单提交逻辑**

之前的提交逻辑不包含上传图片的部分，使用`useMutation`合理，现在的提交动作是"创建车辆 → 上传图片 → 跳转"三步连续的流程，`useMutation` 的 `isPending` 只反映 `mutationFn` 本身（原来的 `carsApi.create`）有没有完成——`create` 请求一返回，`isPending` 立刻变回 `false`，哪怕紧接着的图片上传还没做完，按钮会提前恢复可点击状态，用户可能在图片还在传的时候又点一次提交。因此，我们选择**手写一个 `async` 函数配合自己的 `isSubmitting` 状态更直接**。

之前的逻辑：

```tsx
const createMutation = useMutation({
  mutationFn: (values: CarFormValues) => carsApi.create(values),
  onSuccess: (car) => {
    toast.success("Draft created!");
    navigate(`/cars/${car.id}/edit`);
  },
  onError: (error) => {
    toast.error(error.message);
  },
});

const handleSubmit = async (values: CarFormValues) => {
  createMutation.mutate(values);
};
```

修改提交逻辑

```tsx
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { carsApi } from "@/api";
import CarForm from "@/components/CarForm";
import type { CarFormValues } from "@/components/CarForm";
import { useState } from "react";
import ImagePicker from "@/components/ImagePicker";

// 车辆创建前本地暂存的图片：还没有 carId，不会真正上传，
// 只在本地生成预览、支持删除和拖拽排序；真正的上传由父组件
// 在拿到 carId 之后调用 carsApi.uploadImagesBatch 完成
export interface LocalImage {
  id: string;
  file: File;
  previewUrl: string;
}

export default function CreateCarPage() {
  const navigate = useNavigate();

  // 本地暂存的图片：车辆还不存在，选择、删除、排序都只发生在本地，
  // 全部逻辑交给 ImageSelector，这里只持有状态，提交时读出来用
  const [localImages, setLocalImages] = useState<LocalImage[]>([]);
  // 提交状态：涵盖"创建车辆 + 上传图片"整个过程，不只是创建这一步
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (values: CarFormValues) => {
    setIsSubmitting(true);
    try {
      // 第一步：创建车辆，拿到真实的 carId
      const car = await carsApi.create(values);
      toast.success("Draft created!");

      // 第二步：如果用户选过图片，用刚拿到的 carId 批量上传
      if (localImages.length > 0) {
        try {
          await carsApi.uploadImagesBatch(
            car.id,
            localImages.map((img) => img.file),
          );
        } catch {
          // 图片上传失败不影响车辆已创建这个事实，只提示用户去编辑页补传
          toast.error(
            "Draft created, but images failed to upload. You can add them on the next page.",
          );
        }
      }

      // 第三步：跳转编辑页（车辆一定已存在，图片传没传成功都可以在这里补）
      navigate(`/cars/${car.id}/edit`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to create draft.",
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <h1 className="text-2xl font-bold">List Your Car</h1>

      <ImagePicker images={localImages} onChange={setLocalImages} />

      <CarForm
        onSubmit={handleSubmit}
        isSubmitting={isSubmitting}
        submitLabel="Create Draft"
      />
    </div>
  );
}

```

#### 5. 测试并合并分支

修改之后，创建车辆草稿时，能批量上传图片（预览+拖拽排序+删除）

合并分支

```tsx
git add .
git commit -m "fix: improve car listing UX, add images"
git push origin fix/add-images-when-create-car

git checkout develop
git merge --no-ff fix/add-images-when-create-car \
  -m "merge: fix/add-images-when-create-car into develop"
git push origin develop

git branch -d fix/add-images-when-create-car
git push origin --delete fix/add-images-when-create-car
```



## Step 76 · 界面统一、评价功能与列表排序

### 这一步做什么

`v3.3` 发布后的修复都只针对单个缺陷。这一步改为整体检查已发布的界面：在桌面和手机宽度下逐页查看线上页面，并对照前端源码和现有 API。检查发现三类问题。

第一类是视觉规格分散。颜色、圆角、阴影这类反复使用的视觉取值，可以集中定义成变量，组件只引用变量名，这种集中定义的取值称为 Design Token。`index.css` 已经用 CSS 变量定义了这些 Token，但 Tailwind v4 只会为在 `@theme` 中注册过的变量生成 `bg-surface` 这类类名。由于没有注册，组件只能写成 `bg-[var(--color-surface)]` 或内联 `style` 来引用 Token，前端共有 220 处内联样式；同一用途的圆角、字号和页面宽度也各有多种写法。

第二类是车辆卡片各写各的。首页、My Listings、Saved Cars、My Purchases 和 My Sales 各自实现卡片，图片、价格样式、状态标签和对齐方式都不一致。My Listings 和 Saved Cars 的接口已经返回封面图，界面却没有显示。

第三类是买家流程的缺口。后端已经提供评价和卖家评分接口，但前端没有任何页面使用它们；公开车辆列表也不支持排序。

此外还有几处一眼就能看到的问题：手机端首页标题显示为 “Car**in** New Zealand”，车辆详情页向买家显示内部审核状态 `Published`，API 冷启动期间首页只显示骨架屏，没有任何说明。

这一步的实施边界如下：

| 范围 | 技术选择与边界 |
| --- | --- |
| 可见问题 | 只修正检查中确认的问题，不顺带修改无关页面 |
| 视觉规格 | 用 `@theme` 注册现有 Token，配色保持不变；不引入新的 UI 组件库 |
| 车辆与订单展示 | 车辆共用一个 `CarCard`，各页面只通过属性传入自己的状态标签和操作按钮；订单共用一个列表行组件 `OrderRow` |
| 评价 | 使用现有评价接口；评价资格仍由 API 校验 |
| 后端 | 订单响应增加封面图和是否已评价；公开列表只接受预先列出的排序选项；不修改数据库表结构 |
| 发布 | 复用现有 CI/CD 与生产验收流程，发布 `v3.4` |

车身类型、变速箱、燃料和所在地区等新车辆属性需要修改数据库和发布表单，不属于这一步。

### 1. 切出功能分支

开始前检查当前提交和现有 Tag：

```bash
git log -1 --oneline --decorate
git tag --sort=-version:refname
```

检查结果：

- `main`、`develop`、`origin/main` 和 `origin/develop` 都指向 `4047036`，`v3.3` 之后的修复已经全部发布；
- 最新 Tag 仍是 `v3.3`。

因此 `4047036` 是 Step 76 的开发起点。从同步后的 `develop` 建立功能分支：

```bash
git switch develop
git pull --ff-only
git switch -c feature/v3-ui-upgrade
```

### 2. 修正已确认的可见问题

检查记录的可见问题中，有四处只是写法或配置上的遗漏，直接在原组件中修正。

#### 2.1 手机端标题缺少空格

手机宽度下，首页标题显示为 “Find Your Perfect Car**in** New Zealand”。标题在 JSX 中分两行书写，中间的 `<br>` 只在 `sm` 及以上宽度显示。JSX 会删除跨行文本首尾的空白，桌面端依靠 `<br>` 换行看不出问题；手机端 `<br>` 被隐藏，两段文字就连在一起。

在 “Car” 后面写一个空格表达式即可，字符串形式的空格不会被删除：

```tsx
Find Your Perfect Car{" "}
<br className="hidden sm:block" />
```

#### 2.2 只让卖家和 Admin 看到车辆状态

详情页标题旁始终显示 Draft、Published 这类审核状态。买家能打开的车辆都已经发布，这个标签对他们没有意义。详情页已有 `isOwner` 和 `isAdmin`，只在其中之一成立时显示状态：

```tsx
const canSeeStatus = isOwner || isAdmin;
```

#### 2.3 卖车横幅只描述已有的流程

原文案中的 “reach thousands of buyers” 是无法证明的数字，“No waiting” 与实际流程相反：车辆提交后要经过 Admin 审核才会公开。新文案只描述已经实现的流程，即免费发布、可以随时保存草稿、审核通过后公开。标题改为 “Selling your car? List it on UUcars.”，两个亮点改为 “Free to list” 和 “Reviewed before publishing”。

#### 2.4 让弹窗和下拉菜单的动画生效

shadcn/ui 生成的弹窗和下拉菜单，用 `data-open:animate-in`、`data-closed:fade-out-0` 这类类名实现进出动画，但打开时界面直接出现，没有动画。冒号前的 `data-open:` 是 Tailwind 的变体，表示“满足这个条件时才应用后面的样式”；冒号后是具体的动画类。两部分都没有生效：

- `animate-in`、`fade-in-0` 等动画类来自 `tw-animate-css`。依赖已经安装，但 `index.css` 没有引入，构建结果中没有这些规则；
- Tailwind v4 默认把 `data-open:` 理解为“元素带有 `data-open` 属性”，而组件底层的 Radix UI 在打开和关闭时设置的是 `data-state="open"` 和 `data-state="closed"`，选择器匹配不上。

在 `index.css` 中引入依赖，并用 `@custom-variant` 让这两个变体匹配 `data-state`，其中 `&` 代表使用变体的元素本身：

```css
@import "tw-animate-css";

@custom-variant data-open (&[data-state="open"]);
@custom-variant data-closed (&[data-state="closed"]);
```

修改后打开用户菜单，菜单应用了 `tw-animate-css` 的 `enter` 进场动画。

### 3. 冷启动期间先显示页面

检查中记录的冷启动问题，在登录过的浏览器上更严重：生产 API 从 0 个 Replica 启动的这段时间里，整个页面是空白的，只有一行 “Restoring session...”。

#### 3.1 会话恢复阻塞了整个页面

原因在 `AuthInitializer`。应用启动时，它请求 `/auth/refresh` 恢复登录状态；恢复期间 `isInitializing` 为 `true`，它不渲染 `children`（整棵路由树），只显示加载占位。`initialize()` 只在 `localStorage` 中有用户信息时才发请求，所以只有登录过的用户需要等 API 冷启动结束。

页面布局、Hero 和静态资源都不依赖服务器，真正需要登录结果的只有三处：

| 位置 | 原因 |
| --- | --- |
| `ProtectedRoute`、`AdminRoute` | 恢复完成前 Access Token 为 `null`，会把已登录用户误判为未登录并跳到登录页 |
| 导航栏右侧 | 先显示 “Sign in”，恢复后又变成头像，会闪一下 |
| 车辆详情 | 卖家和 Admin 查看未发布的车辆需要 Token；不带 Token 的请求返回 404 并被 TanStack Query 缓存，Token 到达后也不会重新请求 |

#### 3.2 只在依赖登录结果的地方等待

`AuthInitializer` 只负责调用 `initialize()`，直接渲染 `children`。上面三处各自读取 `isInitializing`：路由守卫在恢复期间显示等待状态；导航栏右侧显示一个和头像同样大小的占位；车辆详情用 TanStack Query 的 `enabled` 推迟请求，`enabled` 为 `false` 时查询不会执行：

```tsx
useQuery({
  queryKey: ["car", carId],
  queryFn: () => carsApi.getById(carId),
  enabled: !isNaN(carId) && !isInitializing,
});

// 查询被推迟时 isLoading 也是 false，需要同时判断 isInitializing，
// 否则恢复期间会误显示 "Car not found"
if (isInitializing || isLoading) return <LoadingState />;
```

#### 3.3 统一的等待提示

等待状态由新增的 `LoadingState` 组件统一显示：先显示 “Loading...”，挂载 5 秒后仍在等待，就换成 “This is taking longer than usual. Please wait…”。计时器在 `useEffect` 中创建，组件卸载时由清理函数清除：

```tsx
useEffect(() => {
  const timer = window.setTimeout(() => setIsSlow(true), 5000);
  return () => window.clearTimeout(timer);
}, []);
```

首页列表已经有骨架屏，前几秒不需要重复提示，因此使用 `<LoadingState delayed />`：前 5 秒不渲染，等待变长后才出现说明。

#### 3.4 验证结果

`ProtectedRoute` 新增“恢复期间显示等待状态、不跳转登录页”的用例，测试全部通过。在本地模拟 API 延迟时，页面布局在等待期间正常显示，超过 5 秒后出现说明文字。

### 4. 把设计 Token 接入 Tailwind 主题

检查结论中的第一类问题是视觉规格分散：Token 写在 `:root` 中，只是普通的 CSS 变量，组件只能通过内联 `style` 或 `bg-[var(--color-surface)]` 这样的任意值类名使用它们。这一部分只改变 Token 的接入方式，外观保持不变。

#### 4.1 在 `@theme` 中注册 Token

Tailwind v4 会根据 `@theme` 中变量名的前缀生成工具类：`--color-surface` 生成 `bg-surface`、`text-surface` 等，`--radius-lg` 生成 `rounded-lg`，`--shadow-card` 生成 `shadow-card`，`--font-display` 生成 `font-display`。把 Token 从 `:root` 移到 `@theme` 中，组件就能直接使用这些类名：

```css
@theme static {
  --font-sans: "DM Sans", system-ui, sans-serif;
  --font-display: "DM Serif Display", Georgia, serif;
  --color-primary: #1c1c1e;
  --color-surface: #ffffff;
  --radius-lg: 14px;
  ...
}
```

圆角变量与 Tailwind 默认主题中的变量同名，会覆盖默认值。`static` 让所有变量都输出到 `:root`，包括没有被类名用到的变量，因为全局样式和图表配置仍然直接用 `var()` 读取它们。shadcn/ui 初始化时留下的另一套 HSL 变量（`--background`、`--primary` 等）已经不再使用，一并删除。

#### 4.2 用主题类名替换内联样式

组件中的内联样式和任意值类名改写为主题类名，以导航栏为例：

```tsx
// 改写前
<header
  className="sticky top-0 z-50 border-b"
  style={{ backgroundColor: "var(--color-surface)", boxShadow: "var(--shadow-sm)" }}
>

// 改写后
<header className="sticky top-0 z-50 border-b bg-surface shadow-sm">
```

不属于项目 Token 的调色板颜色也换成 Token，例如危险按钮的 `hover:bg-red-700` 改为 `hover:bg-danger/90`，即 `danger` 颜色加 90% 不透明度。未被引用的 Geist 字体依赖随之删除。

#### 4.3 让元素基础样式退到 `@layer base`

Tailwind v4 的工具类位于 CSS 层 `@layer utilities` 中，而写在任何层之外的样式，优先级高于所有层中的样式。`index.css` 中的 `a { color: inherit; }`、`h1` 字体等元素样式原本写在层外，会覆盖链接上的 `text-accent` 和标题上的字体类名。把它们移入 `@layer base` 后，由于 `base` 层排在 `utilities` 层之前，工具类就能覆盖它们。

#### 4.4 约定标题字号和页面宽度

标题只保留三档，用 `@utility` 定义成类名：`page-title`（页面 h1）、`section-title`（区块 h2）和 `card-title`（卡片 h3）。`@utility` 定义的类名和 Tailwind 自带的工具类一样位于 `utilities` 层，可以加 `sm:` 等前缀：

```css
@utility page-title {
  font-family: var(--font-display);
  font-size: var(--text-2xl);
  line-height: var(--text-2xl--line-height);
  font-weight: 400;
  color: var(--color-text-primary);
}
```

页面宽度只保留两种：浏览类页面使用 `Layout` 中的 `max-w-7xl`，发布和编辑车辆的表单页面收窄到 `max-w-3xl`。

#### 4.5 验证结果

组件源码中的内联 `style` 从 220 处减少到 1 处，`[var(--...)]` 任意值类名从 85 处减少到 2 处。剩下的内联样式是拖拽排序时实时计算的 `transform`，无法写成固定类名；剩下的任意值类名在导航链接的样式函数中。Lint、Build 和前端测试均通过。

### 5. 统一格式与基础部件

检查结论中的第二类问题是车辆卡片各写各的。卡片中重复的还有三样更小的部分：价格、里程和日期的格式，状态标签，以及封面图。这一节把它们各自收拢为一份实现。

#### 5.1 用 `Intl` 固定新西兰格式

价格和里程在 16 处直接调用 `toLocaleString()`。不传地区参数时，结果取决于访问者浏览器的语言设置，`$` 也是手动拼接的。JavaScript 内置的 `Intl` 可以按指定地区格式化：`NumberFormat` 处理数字和货币，`DateTimeFormat` 处理日期，`RelativeTimeFormat` 生成 “3 days ago” 这样的相对时间。新增的 `lib/format.ts` 固定使用 `"en-NZ"`：

```ts
// 格式化器在模块中创建一次，之后重复使用
const priceFormatter = new Intl.NumberFormat("en-NZ", {
  style: "currency",
  currency: "NZD",
  maximumFractionDigits: 0,
});

// 18000 → "$18,000"
export function formatPrice(value: number): string {
  return priceFormatter.format(value);
}
```

同一文件还提供 `formatMileage`（`110,000 km`）、`formatDate`（`12 Dec 2026`）和 `formatRelativeTime`。`formatRelativeTime` 按距今的远近选择天、月或年为单位，并接收一个可选的 `now` 参数：测试时传入固定时间，结果就不会随运行日期变化。组件中的 `toLocaleString()` 全部改为调用这些函数。

#### 5.2 一个状态标签覆盖车辆和订单

My Listings、My Purchases 和 My Sales 各有一张状态对照表；详情页只区分 `Published` 和其他两种颜色，并直接显示后端的原始值 `PendingReview`。车辆状态和订单状态的取值互不重复，可以放进同一张表，由 `StatusBadge` 显示：

```tsx
// 进行中 = warning，成功 = success，结束或无效 = 灰色
const STATUS_STYLES: Record<CarStatus | OrderStatus, { label: string; className: string }> = {
  Draft: { label: "Draft", className: "bg-primary-light text-text-secondary" },
  PendingReview: { label: "Pending", className: "bg-warning-light text-warning" },
  Published: { label: "Published", className: "bg-success-light text-success" },
  ...
  Completed: { label: "Completed", className: "bg-success-light text-success" },
  Cancelled: { label: "Cancelled", className: "bg-border text-text-secondary" },
};
```

`Record<K, V>` 要求 `K` 中的每个值都有对应的键，漏掉任何一种状态都会在编译时报错。

#### 5.3 封面图和无图占位

车辆卡片、首页横版卡片和 My Listings 卡片各自判断“有图显示 `<img>`，无图显示占位”，收藏页则没有封面图。`CarThumbnail` 统一处理这一判断：它接收 `src`、`alt` 和 `loading`，尺寸和宽高比由使用方通过 `className` 传入，因此同一个组件既能用于卡片大图，也能用于小缩略图。图片默认懒加载，首屏图片可以传入 `loading="eager"`。

#### 5.4 验证结果

组件中不带参数的 `toLocaleString()` 从 16 处减少到 0 处。`format.test.ts` 覆盖四个格式函数，`StatusBadge.test.tsx` 覆盖 `PendingReview` 显示为 `Pending` 以及订单状态共用组件，测试全部通过。

### 6. 统一车辆卡片

有了共享的格式函数、`StatusBadge` 和 `CarThumbnail`，就可以把列表中的车辆卡片合并成一个组件。首页列表使用 `CarCard`，My Listings 使用另一个 `ListingCard`，收藏页则在页面中手写卡片。三处的区别其实只在于：卡片上要不要显示状态、底部要不要放操作按钮，以及整张卡片能不能点进详情页。

#### 6.1 用插槽属性区分各页面的差异

`CarCard` 的主体固定为封面图、品牌、年份、标题、价格、里程和发布时间，各页面的差异通过三个可选属性传入：

| 属性 | 作用 | 使用场景 |
| --- | --- | --- |
| `badge` | 显示在图片左上角的内容 | My Listings 的审核状态，收藏页中已经不在售的车辆状态 |
| `actions` | 显示在卡片底部的内容 | My Listings 草稿的 Edit、Submit 和删除按钮，收藏页的 Remove 按钮 |
| `linkToDetail` | 整张卡片是否链接到详情页，默认为 `true` | 收藏的车辆已经不在售时传 `false`，因为非卖家打开不在售车辆的详情页只会得到 “Car not found” |

`badge` 和 `actions` 的类型是 `ReactNode`，页面可以传入任意 JSX，这种“组件留出位置、由使用方决定填入什么”的属性通常称为插槽。这样卡片不需要知道 My Listings 或收藏页的业务规则，规则留在页面中。

卡片的链接只包住主体，操作区放在链接外面：

```tsx
<article className={cn("... rounded-lg border border-border bg-surface shadow-card", linkToDetail && "group card-hover")}>
  {linkToDetail ? (
    <Link to={`/cars/${car.id}`} className="block flex-1">{body}</Link>
  ) : (
    <div className="flex-1">{body}</div>
  )}

  {actions && <div className="border-t border-border px-4 py-3">{actions}</div>}
</article>
```

按钮嵌在 `<a>` 里既不是合法的 HTML，点击时也会同时触发页面跳转。悬停效果 `group card-hover` 只在卡片可点击时加上，没有链接的卡片不会给出“可以点”的提示。

My Listings 的用法如下，只有草稿才传入操作按钮：

```tsx
<CarCard
  car={car}
  badge={<StatusBadge status={car.status} />}
  actions={car.status === "Draft" && ( /* Edit、Submit、Delete */ )}
/>
```

`ListingCard` 和收藏页的手写卡片随之删除。

#### 6.2 统一卡片网格

三个页面和它们的骨架屏原来各写一套网格，间距有 `gap-4`、`gap-6` 和 `gap-8` 三种。My Listings 的骨架屏和真实内容使用不同的间距，加载完成时布局会跳动一次。新增的 `CarGrid` 只负责网格布局，列表和骨架屏都放在其中：

```tsx
export default function CarGrid({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto grid w-full max-w-3xl grid-cols-1 justify-items-center gap-6 sm:grid-cols-2 xl:max-w-none xl:grid-cols-3">
      {children}
    </div>
  );
}
```

#### 6.3 详情页的卖家操作与草稿规则一致

API 只允许编辑和提交草稿：`CarService` 在更新和提交审核时都会检查车辆是否为 `Draft`。详情页却对卖家始终显示 “Edit Listing”，已发布的车辆点进去只会看到“当前状态不能编辑”的提示；草稿的 “Submit for Review” 按钮也没有绑定点击事件。

详情页改为用 `canEditDraft` 判断，只对草稿显示这两个按钮，并为提交审核绑定请求：

```tsx
const canEditDraft = isOwner && car.status === "Draft";
```

提交成功后，失效 `["car", carId]` 和 `["my-listings"]` 两个查询，详情页和 My Listings 中的状态都会刷新为 Pending。操作区没有任何按钮时整块不显示，已发布车辆的卖家和 Admin 不会看到一块空的操作区。

#### 6.4 验证结果

`CarCard` 的测试增加了插槽用例：传入的 `badge` 会显示在卡片中，`actions` 中的按钮不在链接内；`linkToDetail` 为 `false` 时卡片中没有链接。`CarCard` 的 6 个用例全部通过。

### 7. 统一订单行

My Purchases 和 My Sales 是同一种数据的两个视角，但各自写了一份订单行：只有标题、状态、价格和交易对方的文字，没有车辆图片，也看不出下单时间。统一订单行之前，需要先让订单接口返回车辆封面图。

#### 7.1 订单响应增加封面图和评价标记

订单列表查询的投影本来就会读取每辆车排序第一的图片，只是在映射为 `OrderResponse` 时没有带出去。`OrderResponse` 增加两个字段：

```csharp
// 车辆封面图（排序第一的图片），车辆没有图片时为 null
public string? CarCoverImageUrl { get; set; }

// 这笔订单是否已有评价；能否评价仍由 ReviewService 校验
public bool HasReview { get; set; }
```

`CarCoverImageUrl` 直接在映射时取已加载的第一张图片。`HasReview` 需要查询 `Reviews` 表，而 `Order` 实体没有指向 `Review` 的导航属性。如果在映射每笔订单时分别查询一次，一页 10 笔订单就要额外发出 10 条 SQL，这种“列表查询 1 次，再为每一项各查 1 次”的情况称为 N+1 查询。

因此在 Repository 中增加一个批量方法，一次查出这一页订单中哪些已经有评价：

```csharp
public async Task<HashSet<int>> GetReviewedOrderIdsAsync(
    List<int> orderIds,
    CancellationToken cancellationToken = default)
{
    var reviewedIds = await _context.Reviews
        .AsNoTracking()
        .Where(r => orderIds.Contains(r.OrderId))
        .Select(r => r.OrderId)
        .ToListAsync(cancellationToken);

    return reviewedIds.ToHashSet();
}
```

`orderIds.Contains(...)` 会被 EF Core 翻译成 SQL 的 `WHERE OrderId IN (...)`。返回 `HashSet<int>` 是为了让映射时判断“这笔订单在不在集合中”的速度不随集合大小变化。`OrderService` 的买家和卖家订单列表都先调用这个方法，再逐条映射：

```csharp
var reviewedOrderIds = await _orderRepository.GetReviewedOrderIdsAsync(
    orders.Select(o => o.Id).ToList(), cancellationToken);

return orders
    .Select(o => MapToResponse(o, reviewedOrderIds.Contains(o.Id)))
    .ToList();
```

这两个字段只在响应中新增，原有字段不变，数据库表结构也不变。

#### 7.2 买家和卖家共用 `OrderRow`

两个页面的订单行只在一处不同：买家要看卖家是谁，卖家要看买家是谁。`OrderRow` 用 `perspective` 属性区分这一点，操作按钮仍由页面通过 `actions` 传入：

```tsx
interface OrderRowProps {
  order: Order;
  perspective: "buyer" | "seller";
  actions?: ReactNode;
}
```

订单行左侧是 `CarThumbnail` 显示的封面图，中间是车辆标题、`StatusBadge` 和交易对方，右侧是价格、下单日期和操作按钮。订单行不链接到车辆详情页：下单后车辆变为 Sold，详情页只对卖家和 Admin 开放，买家点进去只会得到 “Car not found”。

同一文件还提供 `OrderRowSkeleton`，缩略图和左右两栏的位置与 `OrderRow` 一致，数据到达时布局不会跳动。My Purchases 和 My Sales 原来各自的订单行和状态对照表随之删除。

#### 7.3 验证结果

`OrderServiceTests` 增加了买家订单列表的用例：两笔订单都返回排序第一的封面图，只有已有评价的那一笔 `HasReview` 为 `true`。`OrderRow` 的测试检查封面图、价格、状态和下单日期的显示，两种视角分别显示卖家和买家，以及订单行不包含链接。后端 `OrderServiceTests` 和前端 `OrderRow` 测试全部通过。

### 8. 买家评价卖家

检查结论中的第三类问题是买家流程的缺口：后端已经提供评价接口，前端却没有任何页面使用它们。订单行有了 `HasReview` 之后，就可以在前端补齐评价功能。

#### 8.1 评价记在卖家名下

现有的评价模型中，每条评价关联一笔订单，评价人是买家，被评价人是卖家，评价的对象是卖家本人，而不是某一辆车。接口也是按这个模型设计的：

| 接口 | 权限 | 作用 |
| --- | --- | --- |
| `POST /reviews` | 需要登录 | 为一笔订单提交评价；`ReviewService` 校验提交人是这笔订单的买家、订单已完成、每笔订单只能评价一次 |
| `GET /reviews/seller/{id}` | 公开 | 返回卖家的平均分、评价数量和全部评价 |

因此前端分成两部分：买家在已完成的订单上评价卖家；任何人都可以在车辆详情页看到卖家的评分，并进入卖家页查看每一条评价。三条评价规则继续只由 API 判断，前端只决定入口是否显示。

#### 8.2 补充卖家页需要的数据

卖家页可以通过链接直接打开，页面只知道地址中的卖家 Id，因此 `SellerRatingResponse` 增加卖家名称和注册时间，`ReviewResponse` 增加对应的车辆标题，让读者知道每条评价来自哪一笔交易：

```csharp
// SellerRatingResponse
public string SellerUsername { get; set; } = string.Empty;
public DateTime MemberSince { get; set; }

// ReviewResponse
public string CarTitle { get; set; } = string.Empty;
```

`ReviewService` 先按 Id 读取卖家，卖家不存在时抛出 `UserNotFoundException`，由全局异常处理返回 404，而不是返回一份评分为 0 的结果。查询评价时通过 `Include(r => r.Order).ThenInclude(o => o.Car)` 一起读取订单对应的车辆，并使用 `AsNoTracking()` 进行只读查询。

#### 8.3 在已完成的订单上评价卖家

My Purchases 中，订单已完成且 `hasReview` 为 `false` 时，订单行显示 “Review seller” 按钮，点击后打开 `ReviewDialog`。表单的校验规则与后端请求保持一致：评分为 1–5，评论可选，最多 500 字。

评分使用一组原生 radio，每个选项显示为一颗星，radio 本身用 `sr-only` 在视觉上隐藏。原生 radio 自带方向键切换和屏幕阅读器朗读，不需要额外代码。radio 的值总是字符串，所以 Zod 按字符串 `"1"`–`"5"` 校验，提交时再转成数字：

```tsx
const reviewSchema = z.object({
  rating: z.enum(["1", "2", "3", "4", "5"], { error: "Please choose a rating" }),
  comment: z.string().max(500, "Comment must not exceed 500 characters").optional(),
});
```

提交成功后失效两个查询：`["my-purchases"]` 刷新后，这笔订单的 `hasReview` 变为 `true`，按钮消失；`["seller-rating", sellerId]` 刷新后，卖家的平均分随之更新。

#### 8.4 卖家评分和卖家页

车辆详情页的卖家信息改为一个指向 `/sellers/{sellerId}` 的链接，其中的 `SellerRating` 显示平均分和评价数量，没有评价时显示 “No reviews yet”。

新增公开路由 `/sellers/:id` 对应的 `SellerProfilePage`，页面依次显示：

- 卖家名称、平均分、评价数量和 “Member since” 月份；
- 5 星到 1 星各有几条评价，直接用返回的评价列表在前端统计，不需要额外的接口；
- 每条评价的评价人、星级、日期、评论和对应的车辆。

`SellerRating` 和卖家页使用同一个查询 Key `["seller-rating", sellerId]`，两处共享 TanStack Query 的缓存；评价提交后让这个 Key 失效，两处都会刷新。

#### 8.5 API 时间按 UTC 解析

评价日期和注册时间来自 API。数据库保存的是 UTC 时间，但读出后没有时区标记，返回的是 `"2026-12-11T20:33:06"` 这样的字符串。浏览器会把没有标记的时间当作本地时间，在新西兰与实际时间相差 13 小时。`lib/format.ts` 中增加 `parseApiDate`，末尾没有 `Z` 时先补上，按 UTC 解析；所有格式函数都改用它创建 `Date`：

```ts
export function parseApiDate(isoDate: string): Date {
  return new Date(isoDate.endsWith("Z") ? isoDate : `${isoDate}Z`);
}
```

#### 8.6 验证结果

后端 `ReviewServiceTests` 覆盖三种情况：有评价时返回平均分、卖家信息和车辆标题；没有评价时评分为 0；卖家不存在时抛出 `UserNotFoundException`。前端测试覆盖评价表单在未选择评分时不提交、选择后提交正确的订单 Id、评分和评论，`SellerRating` 的两种显示，以及卖家页的评价列表和空状态。以上后端和前端测试全部通过。

### 9. 车辆列表排序

检查结论中买家流程的另一个缺口是公开车辆列表不支持排序：结果固定按发布时间排列，买家无法按价格或年份比较。

#### 9.1 后端只接受白名单中的排序值

排序值由客户端传入。如果允许传任意字段名，客户端就能要求 API 按任意列排序，包括没有索引的列；排序值还要参与缓存 Key，取值不受限时，缓存条目的数量也不受限。因此排序只接受四个预先定义的值，即白名单：

```csharp
public static class CarSortOptions
{
    public const string Newest = "newest";
    public const string PriceAsc = "price-asc";
    public const string PriceDesc = "price-desc";
    public const string YearDesc = "year-desc";
}
```

`CarQueryRequest.Sort` 使用 `[AllowedValues]` 限制取值，默认值为 `newest`。`AllowedValues` 是 .NET 提供的验证特性，值不在列表中时模型验证失败，`[ApiController]` 会自动返回 400，请求不会进入 Service。

Repository 用 `switch` 把每个排序值对应到一种排序：

```csharp
var ordered = request.Sort switch
{
    CarSortOptions.PriceAsc => query.OrderBy(c => c.Price).ThenByDescending(c => c.CreatedAt),
    CarSortOptions.PriceDesc => query.OrderByDescending(c => c.Price).ThenByDescending(c => c.CreatedAt),
    CarSortOptions.YearDesc => query.OrderByDescending(c => c.Year).ThenByDescending(c => c.CreatedAt),
    _ => query.OrderByDescending(c => c.CreatedAt)
};
```

价格或年份相同的车辆，再按发布时间排序。没有这个次要排序时，数据库对相同值的先后顺序没有保证，分页时同一辆车可能在两页中重复出现，或者一辆也不出现。

公开列表的缓存 Key 原本由筛选条件组成。同样的筛选条件按价格排序和按时间排序是两份不同的结果，因此 `sort` 也加入缓存 Key，末尾增加 `:sort{sort}`。

#### 9.2 前端排序控件与 URL 同步

筛选条件已经保存在 URL 参数中，排序也采用同样的方式，刷新页面或分享链接时排序不会丢失。`CarSortSelect` 使用原生 `<select>`，键盘操作和手机上的系统选择器都不需要额外代码。切换排序时更新 URL：

```tsx
const handleChange = (value: CarSort) => {
  const next = new URLSearchParams(searchParams);
  // 默认排序不写进 URL，保持链接简洁
  if (value === CarSort.Newest) next.delete("sort");
  else next.set("sort", value);
  // 排序变了，结果的顺序也变了：回到第 1 页
  next.delete("page");
  setSearchParams(next);
};
```

URL 中的 `sort` 可能被手动改成任意值。`lib/carSort.ts` 中的 `readCarSort` 读取参数时，只接受白名单中的值，其他值按默认排序处理，避免把无效值发给 API 而得到 400。列表查询把排序值传给 API，同时把它放进查询 Key，不同排序的结果分别缓存。

“Clear filters” 原来会清空所有 URL 参数，排序也随之丢失。清除时改为只保留 `sort`：

```tsx
const clearFilters = () => {
  const sort = searchParams.get("sort");
  setSearchParams(sort ? { sort } : {});
};
```

#### 9.3 验证结果

后端 `CarSortTests` 使用 EF Core 的 InMemory 数据库检查四种排序的结果顺序，确认不同排序的缓存 Key 不同，并确认白名单以外的值（如 `title`）无法通过验证。前端测试覆盖排序控件读取 URL、切换时更新 URL 并回到第 1 页、选回默认排序时去掉参数、无效值按默认排序处理，以及清除筛选时保留排序。后端和前端测试全部通过。

### 10. 完善手机端筛选和详情页浏览

列表能够排序之后，浏览流程中还有两处不顺：手机宽度下，五个筛选输入框依次排列，占满了第一屏，车辆要往下滚才能看到；进入车辆详情页后，页面上没有返回结果的入口，看完一辆车也没有继续浏览的去处。

#### 10.1 手机端收起筛选项

`CarFilters` 增加一个 `isOpen` 状态。手机宽度下，筛选项默认隐藏，只显示一个 “Filters” 按钮，点击后展开；`sm` 及以上宽度不显示这个按钮，筛选项始终可见。按钮上带有当前生效的筛选数量，收起时也能知道列表是否经过筛选：

```tsx
const activeCount = [brand, minPrice, maxPrice, minYear, maxYear].filter(Boolean).length;

<Button
  variant="outline"
  className="w-full gap-2 sm:hidden"
  onClick={() => setIsOpen(!isOpen)}
  aria-expanded={isOpen}
  aria-controls="car-filters"
>
  Filters{activeCount > 0 && ` (${activeCount})`}
</Button>
```

`aria-expanded` 告诉屏幕阅读器这个按钮当前是展开还是收起，`aria-controls` 指向被它控制的筛选区域。

#### 10.2 从详情页返回结果

筛选、排序和页码都保存在 URL 中，所以从详情页返回上一页，就能回到原来的筛选结果和页码。详情页顶部因此增加一个 “Back” 按钮，调用 `navigate(-1)`。

如果详情页是通过分享的链接直接打开的，浏览器历史中没有站内的上一页，`navigate(-1)` 会离开网站。React Router 给直接打开的第一个页面分配的 `location.key` 是 `"default"`，据此区分这两种情况：

```tsx
const canGoBack = location.key !== "default";
```

`canGoBack` 为 `true` 时显示 “Back”；否则显示 “Browse cars” 链接，回到车辆列表。

#### 10.3 同品牌推荐

详情页底部新增 `SimilarCars`，推荐同一品牌的其他在售车辆。它直接使用现有的公开列表接口按品牌筛选，取 5 辆，排除当前这辆后最多显示 4 辆，卡片使用 `CarCard`：

```tsx
const { data } = useQuery({
  queryKey: ["cars", { page: 1, pageSize: 5, brand }],
  queryFn: () => carsApi.getPaged({ page: 1, pageSize: 5, brand }),
});

const cars = (data?.items ?? []).filter((car) => car.id !== excludeCarId).slice(0, 4);
```

推荐是辅助内容，加载中或没有其他同品牌车辆时整块不显示。

#### 10.4 验证结果

`CarFilters` 的测试检查 “Filters” 按钮显示生效的筛选数量，并控制筛选项的展开；`SimilarCars` 的测试检查推荐中排除了当前车辆、最多显示 4 辆，以及没有其他同品牌车辆时不显示。测试全部通过。

### 11. 把车辆列表从首页分出来

首页 `/` 同时承担两个角色。没有筛选和排序时，它显示 Hero、最新车辆轮播和卖车横幅，下面是车辆列表；只要设置了任何筛选或排序，`isHomepage` 就变为 `false`，这些区块全部隐藏，页面变成只有列表的“浏览模式”。同一个地址根据参数显示成两种不同的页面，而且默认排序是最新发布，列表第一页与上方的最新车辆轮播内容重复。

#### 11.1 独立的车辆列表页

完整的车辆列表、筛选、排序和分页移到新的 `/cars` 页面 `CarsPage`，每页 12 辆。页面顶部是面包屑 “Home › Browse Cars”，标题旁显示结果数量。面包屑用 `<nav aria-label="Breadcrumb">` 包裹，当前页面一项标记为 `aria-current="page"`，屏幕阅读器能识别这是一组导航路径以及当前所在的位置。

所有原来指向首页列表的入口都改为 `/cars`：导航栏的 “Browse Cars”、详情页直接打开时显示的 “Browse cars”、收藏和购买记录为空时的 “Browse cars” 按钮。

#### 11.2 首页改为引导买家进入列表

首页不再显示列表，只负责把买家送到带条件的列表页。页面从上到下依次是：

| 区块 | 内容 | 去向 |
| --- | --- | --- |
| Hero | 标题和品牌搜索框 | 输入品牌时到 `/cars?brand=...`，不输入时到 `/cars` |
| Popular searches | 6 个常见品牌和 3 档预算 | `/cars?brand=Toyota`、`/cars?maxPrice=10000` 等 |
| Latest listings | 最新发布的 8 辆车，使用 `CarCard` 的轮播 | 卡片进入详情页；下方的 “View all N cars” 到 `/cars` |
| Why UUcars | 三项已经实现的平台特点：车辆发布前经过审核、卖家评分来自真实买家、可以收藏车辆 | — |
| 卖车横幅 | 卖车流程说明 | `/cars/new` |

前三块都是找车的入口，从精准到宽泛排列：有明确目标的买家直接搜索品牌，没有目标的买家按品牌或预算进入，只想随便看看的买家浏览最新车辆或查看全部。

Hero 的搜索用 `URLSearchParams` 生成查询字符串，品牌名中的空格等字符会被正确编码：

```tsx
const handleSearch = (e: React.FormEvent) => {
  e.preventDefault();
  const brand = input.trim();
  if (brand) {
    navigate(`/cars?${new URLSearchParams({ brand })}`);
  } else {
    navigate("/cars");
  }
};
```

Popular searches 的入口来自两个常量数组，用 `map` 渲染为链接，预算入口使用列表页已有的 `maxPrice` 参数：

```tsx
const BRANDS = ["Toyota", "Mazda", "Nissan", "Honda", "Subaru", "Suzuki"];
const BUDGETS = [
  { label: "Under $5k", maxPrice: 5000 },
  { label: "Under $10k", maxPrice: 10000 },
  { label: "Under $20k", maxPrice: 20000 },
];
```

最新车辆轮播改用 `CarCard`，手机上一次显示一张完整的卡片，平板两张，桌面四张；原来轮播使用的横版卡片 `CarCardHorizontal` 不再被引用，随之删除。

#### 11.3 页脚和其他页面的返回入口

页脚增加 Browse、Sell 和 Account 三列站内链接，链接到全部车辆、预算入口、发布车辆、My Listings、收藏和购买记录，全部指向已有的页面；需要登录的页面会先跳到登录页。

车辆详情页之外，还有三个页面缺少返回方式，分别加上返回链接：

- 卖家页使用与车辆详情页相同的判断：从站内进入时显示 “Back”，直接打开链接时显示 “Browse cars”；
- 发布车辆和编辑车辆页显示 “Back to My Listings”。

#### 11.4 验证结果

`HeroBanner` 的测试检查输入 “Land Rover” 后跳转到 `/cars?brand=Land+Rover`，不输入时跳转到 `/cars`；`PopularSearches` 的测试检查品牌和预算入口的链接地址。测试全部通过。

### 12. 确定统一的视觉规则

页面结构确定后，把各页面放在一起看，视觉上的不一致很明显：同样是跳转按钮，有的是小号黑色、有的是大号描边、有的是手写的红色胶囊；衬线字体的标题和价格有的加粗、有的不加粗；面板有的带渐变、有的是纯色，圆角从 6px 到 20px 都有。前面的 Token 只统一了“用什么值”，还需要约定“在什么地方用哪个值”。这一部分为按钮、字体、面板和图标各确定一条规则。

#### 12.1 按钮：关键操作用品牌红

每个页面最关键的那一个操作使用品牌红的 `accent` 按钮，次要操作使用描边按钮，删除、取消等危险操作继续使用 `danger`：

| 页面 | 红色按钮 |
| --- | --- |
| 首页 | Hero 的 “Search”、轮播下的 “View all N cars”、卖车横幅的 “Start a listing” |
| 车辆详情 | “Buy Now”，未登录时为 “Sign in to purchase”；下单确认弹窗的 “Confirm Purchase” |
| 发布和编辑车辆 | 表单的提交按钮 |
| 认证页面 | 登录、注册、忘记密码、重置密码的提交按钮，以及邮箱验证成功后的 “Sign in” |
| 其他 | 导航栏的 “Get started” 和 “Sell a Car”、My Listings 的 “New Listing”、评价弹窗的提交按钮、404 页的 “Back to Home” |

列表中每一行都有的按钮，例如 My Listings 每辆草稿的 Submit、My Sales 每笔订单的 “Mark Complete”，不使用红色，否则一页中会出现很多个红色按钮，失去“这里最重要”的含义。

跳转链接统一用共用的 `Button` 加 `asChild` 渲染，尺寸和圆角由 `Button` 决定，不再手写一套按钮样式：

```tsx
<Button asChild variant="accent">
  <Link to="/cars/new">
    Start a listing
    <ArrowRight className="h-4 w-4" aria-hidden="true" />
  </Link>
</Button>
```

#### 12.2 字体：衬线字体只用常规粗细

项目从 Google Fonts 只加载了 DM Serif Display 的常规粗细 400。给它加 `font-bold` 时，字体文件里没有粗体，浏览器只能把笔画硬描粗，这种“假加粗”会让文字发糊。Logo、卖车横幅标题和卡片价格都去掉 `font-bold`，衬线字体一律使用 400。

价格原来有四种写法。`index.css` 中增加 `price` 工具类，统一价格的字体和颜色，字号由使用的位置决定，卡片和订单行用 `text-xl`，详情页用 `text-2xl`：

```css
@utility price {
  font-family: var(--font-display);
  font-weight: 400;
  color: var(--color-accent);
}
```

认证页面和 404 页的标题统一使用 `page-title`；图片上传组件中 10px 的小字改为 `text-xs`。

#### 12.3 圆角、面板和渐变

圆角 Token 收小为 4、6、8、12px。首页的面板统一使用 8px 的 `rounded-lg`，与车辆卡片一致。订单列表和卖家页的评价列表改为一个外框加分隔线，每一行不再各自带边框。

面板一律使用纯色背景，靠颜色区分相邻区块：首页的 Popular searches 和 Why UUcars 使用浅灰 `primary-light`，卖车横幅使用浅粉 `accent-light`，详情页的同品牌推荐与首页面板相同。渐变只用于压在图片上的蒙层：

- Hero 的蒙层中间深、上下浅，中间保证标题和说明文字的对比度，顶部和底部露出图片本身的颜色。图片使用 `object-bottom` 对齐底部，搜索框下方留出空间，让图片底部的车辆显示出来；
- 卖车横幅的图片从左到右渐变为面板的浅粉色，图片和文字区之间没有生硬的分界线。

首页区块标题改为“小标签 + 标题 + 短红线”的结构：标题上方是红色大写的 `eyebrow` 小标签，标题使用 `section-title text-xl`，下方是一条 40px 宽的短红线。

#### 12.4 图标、导航栏和页脚

图标颜色按用途区分：

| 用途 | 颜色 |
| --- | --- |
| 导航、页脚链接和首页区块中的图标 | 品牌红 `text-accent` |
| 卡片中的年份、里程等辅助信息 | 跟随旁边的灰色文字 |
| 按钮中的图标 | 跟随按钮文字，红色按钮中为白色 |
| 评分星星、错误提示 | 语义色 `warning`、`danger` |

导航栏和页脚使用同样的浅灰背景，把页面内容夹在中间。桌面端导航链接前加上图标，当前页面的下划线改为品牌红；页脚顶部是一条 2px 的品牌红细线，三列链接前也带有图标。导航栏右侧的顺序是 “Sell a Car”、通知铃铛、头像：铃铛和头像都属于个人账户，放在一起，红色按钮单独在左。

Admin 统计面板饼图的第一个颜色原来写死为 `#c0392b`，改为引用 `var(--color-accent)`，修改主题色时图表会跟着变化。

#### 12.5 认证页和其他细节

登录和注册页的卡片上方有 Logo、标题和背景装饰，而忘记密码、重置密码和邮箱验证页只有一张白色卡片，标题写在卡片里。五个页面属于同一个流程，外观却不一样，同样的外壳代码也在登录和注册页中各写了一遍。

新增的 `AuthPageLayout` 组件负责这层外壳：背景装饰、Logo、标题和说明、白色卡片，以及卡片下方的一行链接。各页面只传入自己的标题和卡片内容：

```tsx
interface AuthPageLayoutProps {
  title: string;
  description: ReactNode;
  children: ReactNode; // 卡片里的表单、提示文字或按钮
  footer?: ReactNode; // 卡片下方的链接，例如 "Don't have an account?"
}
```

五个认证页面都改用这个组件，表单的间距、错误提示的字号和按钮大小也随之与登录页一致。邮箱验证页的加载、成功和失败三种状态，分别传入不同的标题、说明和按钮。

此外还有三处细节：

- 认证页的 Logo 原来使用 `Car` 图标，改为与导航栏相同的 `CarFront`；
- 卖家页和个人中心页顶部的大头像由方形改为圆形，与导航栏和详情页的头像一致；
- 品牌和型号是卖家自己输入的，可能是小写的 “nissan”。卡片的品牌标签、详情页的品牌和型号在显示时加上 `capitalize`，把每个单词的首字母变为大写，不修改数据。详情页的里程不加，否则 “km” 会变成 “Km”。

#### 12.6 验证结果

在浏览器中读取计算样式确认：首页的三个红色按钮高度均为 40px、圆角 6px，背景为 `#c0392b`；卡片价格为 DM Serif Display 20px、粗细 400，详情页价格为 24px；认证页标题与登录页一样为 DM Serif Display 24px。忘记密码页和直接打开的邮箱验证页都使用了与登录页相同的外壳；详情页的品牌和型号显示为 “Nissan” 和 “Colt”。前端全部测试通过。

### 13. 合并与发布

Step 76 的代码和文档都在 `feature/v3-ui-upgrade` 上完成。发布沿用 Step 73 建立的流程：功能分支先合并到 `develop`，再通过 `develop → main` 的 Pull Request 发布；`main` 的 CI 通过后，CD 基于同一个 Release SHA 构建前端和后端，并部署到 Azure。每一步都有通过条件，任何一步未通过就停在这里定位问题，不进入下一步。

#### 13.1 本地检查

Step 76 同时修改了后端响应、查询参数和大量前端组件，提交前运行完整的本地检查：

```bash
dotnet build
dotnet test

cd uucars-web
npm run lint
npm test -- --run
npm run build
cd ..
git status --short
```

通过条件：后端编译成功并通过全部测试；前端 Lint 没有错误，组件测试全部通过，Production Build 成功；工作区中没有 Secret、构建产物或临时文件。

#### 13.2 功能分支和 `develop` 的 CI

把功能分支推送到远程。CI 对所有分支的 push 都会运行：

```bash
git push -u origin feature/v3-ui-upgrade
```

通过条件：Backend Build & Tests、Frontend Build & Tests 和 E2E Tests 三个 Job 全部成功。E2E 覆盖注册、发布、审核、下单等现有真实流程，用来确认这一步的界面和接口改动没有破坏它们。

使用 `--no-ff` 合并到 `develop`，保留功能分支作为一个整体的合并记录：

```bash
git switch develop
git pull --ff-only origin develop
git merge --no-ff feature/v3-ui-upgrade -m "merge: v3 UI upgrade into develop"
git push origin develop
```

通过条件：`develop` 上的 CI 再次全部成功。

#### 13.3 通过发布 PR 部署

在 GitHub 上创建 `develop → main` 的 Pull Request。

通过条件：PR 的 Validate Release Source、Backend、Frontend 和 E2E 全部成功后，使用 **Create a merge commit** 合并。`main` 的 CI 成功后，CD 构建前端 Artifact 和后端 Image，用 Image Digest 部署 API，并把前端发布到 Azure Static Web Apps。CD 最后的 Production Smoke Test 检查公开车辆接口、前端入口和 `release.json`，三者都必须成功。

#### 13.4 生产验收

自动的 Smoke Test 只检查接口和入口能否访问，Step 76 改动的页面和接口还需要人工验收。验收只做读取和浏览，不在生产环境创建车辆、订单或评价：

| 验收项 | 通过条件 |
| --- | --- |
| 首页 | Hero 搜索、Popular searches、最新车辆轮播、Why UUcars 和卖车横幅正常显示；搜索和快捷入口跳转到带条件的 `/cars` |
| 车辆列表 | `/cars` 的筛选、四种排序和分页正常；排序后刷新页面，排序方式保留 |
| 排序参数 | 生产 API 的 `GET /cars?sort=price-asc` 返回 200 且按价格从低到高排列；`GET /cars?sort=title` 返回 400 |
| 车辆详情 | 买家看不到审核状态；卖家评分、同品牌推荐和返回入口正常 |
| 卖家页 | 从详情页进入 `/sellers/{id}`，显示评分分布和评价列表；直接打开链接时显示 “Browse cars” |
| 冷启动 | API 缩容后重新访问，页面布局先显示，等待超过 5 秒时出现说明文字 |
| 手机宽度 | 首页、车辆列表和详情页的布局正常，筛选项收起在 “Filters” 按钮中 |
| 发布一致性 | 前端 `release.json`、后端 Image 和 CD Run 对应同一个 Release SHA |

线上明显的测试数据，通过 Admin 管理功能处理，不直接修改数据库。任何一项未通过，都保留当前 Revision 和日志进行定位，不创建 `v3.4` Tag。

#### 13.5 创建 v3.4 里程碑

生产验收全部通过后，在 `main` 的发布 Merge Commit 上创建并推送 Tag：

```bash
git switch main
git pull --ff-only origin main
git tag -a v3.4 -m "release: v3.4"
git push origin v3.4
```

把发布提交快进同步回 `develop`，`develop` 作为长期分支保留：

```bash
git switch develop
git pull --ff-only origin develop
git merge --ff-only main
git push origin develop
```

通过条件：本地与远程的 `main`、`develop` 都包含 `v3.4`。确认后删除功能分支：

```bash
git branch -d feature/v3-ui-upgrade
git push origin --delete feature/v3-ui-upgrade
```
