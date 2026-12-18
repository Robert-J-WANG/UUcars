## Step 77 · 对话式交易：发起对话、关闭对话与卖家选择成交

### 这一步做什么

`v3.4` 的下单流程是一次点击就成交。阅读 `OrderService` 可以确认它做了三件事：

- `CreateAsync` 在同一次保存里创建 `Pending` 订单，并把车辆改为 `Sold`，车辆随即从公开列表消失；
- `CancelAsync` 把订单改为 `Cancelled`，同时把车辆恢复为 `Published`；
- `CompleteAsync` 只把订单改为 `Completed`，车辆在下单时已经是 `Sold`。

这个流程和二手车的实际成交方式有三处不符：

1. **第一个点击的买家直接占有车辆。** 其他买家看不到这辆车，卖家也没有选择买家的机会。
2. **买卖双方没有沟通的地方。** 买家通常要先问车况、约时间看车，订单里只有一个价格，没有这些内容。
3. **一次点击就改变了车辆状态。** 一个还没见过面的买家，让这辆车对所有人下架；取消订单时还要靠恢复车辆状态来补救。

这一步把订单改成"对话"：买家先对一辆车发起对话，写下第一条消息；车辆保持 `Published`，其他买家仍然可以发起自己的对话；卖家从这些对话里选择一位买家成交。

| 动作 | 执行者 | 对订单（对话） | 对车辆 |
| --- | --- | --- | --- |
| 发起对话 | 买家 | 创建 `Pending` 订单，并保存第一条消息 | 不变，仍是 `Published` |
| 关闭对话 | 买家或卖家 | `Pending` → `Cancelled` | 不变 |
| 确认成交 | 卖家 | 被选中的对话 `Pending` → `Completed`；同一辆车的其他 `Pending` 对话 → `Cancelled` | `Published` → `Sold` |

这一步的实施边界如下：

| 范围 | 技术选择与边界 |
| --- | --- |
| 数据模型 | 订单表继续承担对话，状态值不变；新增 `Messages` 表保存消息 |
| 唯一性 | 同一个买家对同一辆车，同一时间最多一个 `Pending` 对话：服务层先检查并返回清晰的 409，数据库的筛选唯一索引拦住并发请求 |
| 接口 | `POST /orders` 增加必填的 `message`；买家关闭对话继续用 `cancel`，卖家关闭对话新增 `close`；`complete` 改为卖家选择成交 |
| 通知 | 沿用现有通知服务，新增两种通知类型 |
| 验证 | 业务规则用 InMemory 单元测试；唯一索引和完整流程在真实 SQL Server 上用集成测试验证 |

这一步只修改后端、数据库和测试。

### 1. 切出功能分支

V4 的设计文档已经合入 `develop`，检查当前提交：

```bash
git log -1 --oneline develop
```

结果是 `de2f6fe merge: v4 design proposal into develop`，以它为起点切出功能分支：

```bash
git switch -c feature/v4-enquiries
```

### 2. 对话沿用订单表

#### 2.1 为什么不新建对话表

订单已经保存了对话需要的全部关系：车辆、买家、卖家、价格和状态。评价也绑定在订单上，只有买家本人、订单已完成、每单一次才能评价（Step 76）。如果另建一张对话表，就要在对话和订单之间再建一层关联，并处理评价的归属，这些对本步要解决的问题没有帮助。所以订单直接充当对话：

| `OrderStatus` | 作为对话的含义 |
| --- | --- |
| `Pending` | 进行中的对话 |
| `Completed` | 卖家已选择这位买家成交 |
| `Cancelled` | 对话已关闭 |

状态枚举不变，数据库里状态已经按字符串保存（`OrderConfiguration` 里的 `HasConversion<string>()`），所以状态本身不需要迁移。

#### 2.2 状态流转和规则

三种状态之间只有两条流转路径，起点都是 `Pending`：

| 流转 | 谁可以执行 | 接口 |
| --- | --- | --- |
| `Pending` → `Cancelled` | 这个对话的买家 | `POST /orders/{id}/cancel` |
| `Pending` → `Cancelled` | 这辆车的卖家 | `POST /orders/{id}/close` |
| `Pending` → `Completed` | 这辆车的卖家 | `POST /orders/{id}/complete` |

此外有四条规则贯穿后面的实现：

- 只有 `Published` 的车辆可以发起对话，买家不能对自己的车发起对话（沿用原来的检查）；
- 同一个买家对同一辆车，同一时间最多一个 `Pending` 对话；
- 车辆只在卖家确认成交时变化，发起和关闭对话都不改变车辆；
- 订单里的 `Price` 在发起对话时复制车辆挂牌价，成交时重新取车辆当前的挂牌价，保证订单记录的是成交时的价格。

### 3. `Messages` 表和筛选唯一索引

#### 3.1 `Message` 实体

一条消息需要记录属于哪个对话、谁发的、写了什么、什么时候发的，以及接收方是否读过：

```csharp
public class Message
{
    // 消息正文的最大长度：请求校验和数据库列使用同一个值
    public const int BodyMaxLength = 1000;

    public int Id { get; set; }

    public int OrderId { get; set; }
    public Order Order { get; set; } = null!;

    public int SenderId { get; set; }
    public User Sender { get; set; } = null!;

    public string Body { get; set; } = string.Empty;
    public DateTime CreatedAt { get; set; }

    // 接收方读取这条消息的时间，null 表示未读
    public DateTime? ReadAt { get; set; }
}
```

`SenderId` 由服务端根据登录身份写入，不接受客户端传入。`ReadAt` 允许为空，空表示还没有读；本步写入的第一条消息 `ReadAt` 为 `null`。

`MessageConfiguration` 做了三项配置：

- `Body` 必填，长度上限使用 `Message.BodyMaxLength`，让请求校验和数据库列共用同一个值；
- 两个外键（对话和发送人）都用 `DeleteBehavior.Restrict`。订单和用户都不会被物理删除，用 `Restrict` 可以避免出现多条级联删除路径；
- 在 `(OrderId, CreatedAt)` 上建索引，对应"取某个对话的消息并按时间排序"这个最常见的查询。

#### 3.2 为什么服务层检查拦不住重复对话

"同一个买家对同一辆车最多一个 `Pending` 对话"，服务层的做法是先查、再写：先检查是否已有 `Pending` 对话，没有再插入新订单。这是两步操作，中间有一段时间差。如果同一个买家的两个请求同时到达，两个请求的检查都会看到"没有未关闭的对话"，随后各自插入一行，结果这个买家对这辆车有了两个 `Pending` 对话。只靠代码消除不了这段时间差，必须由数据库在写入时拒绝第二行。

**唯一索引**（unique index）让数据库拒绝索引列取值相同的第二行。但在 `(CarId, BuyerId)` 上建普通唯一索引有一个副作用：买家关闭对话后，再想联系同一辆车也会被拒绝，因为关闭后的订单仍然占着这个组合。

**筛选索引**（filtered index）是 SQL Server 提供的另一种索引：它只为满足 `WHERE` 条件的行建立索引条目，唯一性也只在这些行之间检查。把条件限定为 `Status = 'Pending'`，约束就只作用于进行中的对话，已关闭或已完成的对话不受影响。EF Core 用 `HasFilter` 描述这个条件：

```csharp
builder.HasIndex(o => new { o.CarId, o.BuyerId })
    .IsUnique()
    .HasFilter("[Status] = 'Pending'")
    .HasDatabaseName("IX_Orders_CarId_BuyerId_Pending");
```

状态在表里是字符串，所以条件里比较的是文本 `'Pending'`。这个字符串必须和保存的值完全一致，否则索引不再约束任何行，却不会报错；因此后面要在真实数据库上单独验证它。

#### 3.3 生成并检查迁移

`Message` 实体、`MessageConfiguration` 和索引都是模型变更，需要生成迁移：

```bash
dotnet ef migrations add AddEnquiryMessagesAndPendingEnquiryIndex --project UUcars.API/UUcars.API.csproj
```

检查生成的 `Up`：

- `CreateTable("Messages")`：`Id`、`OrderId`、`SenderId`、`Body`（`nvarchar(1000)`）、`CreatedAt`、`ReadAt`，两个外键都是 `Restrict`；
- `CreateIndex("IX_Orders_CarId_BuyerId_Pending")`：`unique: true`，`filter: "[Status] = 'Pending'"`；
- `CreateIndex("IX_Messages_OrderId_CreatedAt")`，以及 EF 按外键约定为 `SenderId` 生成的索引；
- 一条 `DropIndex("IX_Orders_CarId")`。这是 EF 按外键约定为 `CarId` 自动生成的单列索引。新的复合索引以 `CarId` 开头，EF 不再单独为这个外键生成索引，所以迁移把它删除。

`Down` 做相反的操作：删除 `Messages` 表和新索引，重新创建 `IX_Orders_CarId`。迁移不包含数据语句，`Orders` 表里已有的行不变。

API 启动时执行 `MigrateAsync`，集成测试启动的也是真实应用，所以迁移会在 SQL Server 容器里被实际执行。

### 4. 发起对话

#### 4.1 请求：第一条消息必填

`OrderCreateRequest` 增加 `Message`：

```csharp
// 属性名 Message 会遮住实体类型 Message，所以给实体起一个别名来引用它的常量
using MessageEntity = UUcars.API.Entities.Message;

public class OrderCreateRequest
{
    [Required(ErrorMessage = "CarId is required.")]
    public int CarId { get; set; }

    [Required(ErrorMessage = "Message is required.")]
    [MaxLength(MessageEntity.BodyMaxLength, ErrorMessage = "Message must not exceed 1000 characters.")]
    public string Message { get; set; } = string.Empty;
}
```

买家只传车辆 Id 和第一条消息。价格、卖家都由服务端从车辆取，客户端不能指定。类里有一个名为 `Message` 的属性，在类内部 `Message` 这个名字指向属性而不是实体类型，直接写 `Message.BodyMaxLength` 无法编译，所以用 `using` 别名引用实体。

#### 4.2 先检查，再用一次保存写入对话和第一条消息

`OrderService.CreateAsync` 的前三项检查和原来一致（车辆存在、车辆已发布、买家不是卖家本人），第四项是新增的：同一个买家对这辆车不能已有未关闭的对话。

```csharp
var car = await _carRepository.GetByIdAsync(request.CarId, cancellationToken);
if (car == null)
    throw new CarNotFoundException(request.CarId);

if (car.Status != CarStatus.Published)
    throw new CarNotAvailableException(request.CarId);

if (car.SellerId == buyerId)
    throw new CannotOrderOwnCarException();

if (await _orderRepository.HasOpenConversationAsync(car.Id, buyerId, cancellationToken))
    throw new ConversationAlreadyExistsException(car.Id);
```

`HasOpenConversationAsync` 是仓储里新增的只读查询，判断这个买家对这辆车是否已有 `Pending` 订单。检查通过后创建订单和第一条消息：

```csharp
var order = new Order
{
    CarId = car.Id,
    BuyerId = buyerId,
    SellerId = car.SellerId,
    Price = car.Price,
    Status = OrderStatus.Pending,
    CreatedAt = now,
    UpdatedAt = now
};

var firstMessage = new Message
{
    Order = order,
    SenderId = buyerId,
    Body = request.Message.Trim(),
    CreatedAt = now
};

_context.Orders.Add(order);
_context.Messages.Add(firstMessage);
await _context.SaveChangesAsync(cancellationToken);
```

这里有三个关键点：

- 消息的 `SenderId` 是登录买家的 Id，正文去掉首尾空白；
- 消息通过导航属性 `Order = order` 关联订单，而不是写 `OrderId`。订单还没有保存，没有 Id；EF 通过对象引用知道要先插入订单，再用数据库生成的 Id 填写消息的外键；
- 订单和消息在同一次 `SaveChangesAsync` 里提交。EF 把一次保存里的所有变更放进一个数据库事务（Step 26 已经用过），所以不会出现只有订单、没有第一条消息的对话。

发起对话不改变车辆，车辆保持 `Published`，已发布车辆的列表缓存没有变化，所以这里不需要清缓存。

#### 4.3 并发请求：捕获数据库的唯一索引冲突

服务层的检查通过后，如果另一个请求先一步插入了同一个买家对同一辆车的 `Pending` 订单，筛选唯一索引会让这次保存抛出 `DbUpdateException`。直接把它当作"重复对话"并不安全，因为 `DbUpdateException` 也可能来自其他数据库错误，所以上面的 `SaveChangesAsync` 实际放在 `try` 块里，捕获之后先重新检查一次：

```csharp
try
{
    await _context.SaveChangesAsync(cancellationToken);
}
catch (DbUpdateException)
{
    if (await _orderRepository.HasOpenConversationAsync(car.Id, buyerId, cancellationToken))
    {
        _logger.LogWarning(
            "Duplicate conversation blocked by the database: buyer {BuyerId}, car {CarId}",
            buyerId, car.Id);
        throw new ConversationAlreadyExistsException(car.Id);
    }

    throw;
}
```

确实已有未关闭的对话，就和第一次检查一样返回 409；否则原样抛出，交给全局异常处理，按未预期的服务器错误处理。`ConversationAlreadyExistsException` 继承 `AppException`，状态码是 409。

保存成功后，向卖家发送 `NewOrder` 通知，文案是 "You have a new message about …"，`relatedId` 是订单 Id。通知类型沿用原来的 `NewOrder`，只修改文案。

### 5. 关闭对话

买家和卖家都可以关闭一个 `Pending` 对话，区别在于谁有权限、谁收到通知。买家继续用原来的 `cancel` 接口；卖家使用新增的 `close` 接口。两个方法的结构相同，下面是卖家的版本：

```csharp
public async Task<OrderResponse> CloseAsync(
    int orderId, int currentUserId, CancellationToken cancellationToken = default)
{
    var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

    if (order == null)
        throw new OrderNotFoundException(orderId);

    // 只有这个对话对应车辆的卖家可以关闭
    if (order.SellerId != currentUserId)
        throw new ForbiddenException();

    if (order.Status != OrderStatus.Pending)
        throw new OrderStatusException(orderId, order.Status, OrderStatus.Pending);

    order.Status = OrderStatus.Cancelled;
    order.UpdatedAt = DateTime.UtcNow;

    await _context.SaveChangesAsync(cancellationToken);

    await _notificationService.SendNotificationAsync(
        order.BuyerId,
        NotificationTypes.ConversationClosed,
        $"The seller has closed the conversation about \"{order.Car.Title}\".",
        order.Id,
        cancellationToken);
    // ……
}
```

买家版本的 `CancelAsync` 把权限检查换成 `order.BuyerId != currentUserId`，通知发给卖家，类型是 `OrderCancelled`。买家和卖家各用一个方法、一个接口，权限检查只看自己的一方，不需要在一个方法里区分角色。`CancelAsync` 有两点和 `v3.4` 的版本不同：

- 不再修改车辆。`v3.4` 的取消要恢复车辆状态，现在车辆在对话期间一直是 `Published`，所以只改订单，也不需要清缓存；
- 不再调用 `_context.Orders.Update(order)`。订单是用同一个 `DbContext` 读出来的，EF 的变更跟踪已经记录了 `Status` 和 `UpdatedAt` 的变化，`SaveChangesAsync` 只写这两列。`Update` 会把整个实体标记为已修改，写入所有列，既没有必要，也容易覆盖别处的改动。

### 6. 卖家选择成交

`CompleteAsync` 是这一步改动最大的方法。原来它只改订单，现在要同时改订单、车辆和同一辆车的其他对话，并保证三者一起成功或一起失败。

#### 6.1 成交前的检查

和关闭对话一样，先检查订单存在、操作者是这辆车的卖家、订单是 `Pending`。成交还有一条额外的检查：车辆必须仍然是 `Published`。

```csharp
var car = await _carRepository.GetByIdAsync(order.CarId, cancellationToken);
if (car == null)
    throw new CarNotFoundException(order.CarId);
if (car.Status != CarStatus.Published)
    throw new CarNotAvailableException(car.Id);
```

车辆已经卖出或不再公开时抛出 409，订单保持 `Pending`，不产生任何改动。

#### 6.2 一次保存三类变更

```csharp
var now = DateTime.UtcNow;

// 被选中的对话：完成，价格更新为成交时车辆的挂牌价
order.Status = OrderStatus.Completed;
order.Price = car.Price;
order.UpdatedAt = now;

// 车辆：已售出
car.Status = CarStatus.Sold;
car.UpdatedAt = now;

// 同一辆车其他未关闭的对话：全部关闭
var otherConversations = (await _orderRepository.GetOpenByCarAsync(car.Id, cancellationToken))
    .Where(o => o.Id != order.Id)
    .ToList();
foreach (var other in otherConversations)
{
    other.Status = OrderStatus.Cancelled;
    other.UpdatedAt = now;
}
```

`GetOpenByCarAsync` 是仓储里新增的查询，返回这辆车所有 `Pending` 的订单，并且不加 `AsNoTracking`：调用方要修改它们，再和车辆的变更一起保存。被选中的订单在数据库里仍然是 `Pending`，也在这个结果里，所以要按 `Id` 排除。

三类变更都是由同一个 `DbContext` 读出来的对象，`SaveChangesAsync` 把它们放进同一个事务，订单、车辆和其他对话要么同时成功，要么同时回滚。车辆上有 `RowVersion`（Step 62）：卖家操作期间，如果车辆已经被别人修改过，这次保存会抛出 `DbUpdateConcurrencyException`，服务层把它转换成原有的 `ConcurrencyException`（409）：

```csharp
try
{
    await _context.SaveChangesAsync(cancellationToken);
}
catch (DbUpdateConcurrencyException)
{
    _logger.LogWarning(
        "Concurrency conflict when selling car {CarId} through conversation {OrderId}", car.Id, orderId);
    throw new ConcurrencyException();
}

// 车辆变 Sold，从公开列表消失，保存成功之后才清缓存
await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
```

缓存清理放在 `try` 之外，只有保存成功才执行；保存失败时车辆没有变化，缓存不需要清。

#### 6.3 通知

保存成功后发送通知：被选中的买家收到 `SaleConfirmed`；其他被关闭对话的买家收到 `ConversationClosed`，文案是 "… has been sold to another buyer. The conversation is closed."。成交前就已经关闭的对话不会收到通知，因为它们不在 `GetOpenByCarAsync` 的结果里。

#### 6.4 管理统计里的订单数

管理员看板的"本月订单数"原来统计本月创建的所有订单（`GetMonthlyOrdersAsync`）。`v3.4` 里一个订单就是一次购买，这个数就是本月的购买次数。订单变成对话之后，同一个查询会把每个新对话都算进去，数字的含义变成"本月发起的对话数"。管理员不读取对话，对话数也不支持任何管理决定；原来想表达的"本月成了几笔"，对应的是已完成的订单。所以查询改成只统计本月完成的订单，时间取卖家确认成交的时刻（`UpdatedAt`），过滤条件和本月成交价值完全一致：

```csharp
return _context.Orders
    .CountAsync(o => o.Status == OrderStatus.Completed &&
                     o.UpdatedAt >= startOfMonth &&
                     o.UpdatedAt < startOfMonth.AddMonths(1), cancellationToken);
```

响应字段名仍是 `MonthlyOrders`：字段名属于已发布的 API 契约，不为了措辞而修改；它现在表示本月成交的订单数。

### 7. 接口

`OrdersController` 只处理 HTTP：从登录身份取用户 Id，取不到返回 401，调用 `OrderService`，把结果包装成统一的 `ApiResponse`。业务规则和权限判断都在服务层。

| 接口 | 谁调用 | 成功返回 | 主要失败情况 |
| --- | --- | --- | --- |
| `POST /orders` | 买家 | 201，新建的对话 | 400 请求无效或对自己的车；404 车辆不存在；409 车辆不可用或已有未关闭对话 |
| `POST /orders/{id}/cancel` | 买家 | 200 | 403 不是这个对话的买家；404 对话不存在；409 状态不是 `Pending` |
| `POST /orders/{id}/close` | 卖家 | 200 | 403 不是这辆车的卖家；404；409 状态不是 `Pending` |
| `POST /orders/{id}/complete` | 卖家 | 200 | 403 不是这辆车的卖家；404；409 状态不是 `Pending`、车辆不可用或并发冲突 |

这一步新增或改动的通知类型如下，`relatedId` 都是对话（订单）的 Id：

| 类型 | 触发 | 接收人 |
| --- | --- | --- |
| `NewOrder` | 买家发起对话 | 卖家 |
| `OrderCancelled` | 买家关闭对话 | 卖家 |
| `ConversationClosed` | 卖家关闭对话；车辆已卖给其他买家 | 买家 |
| `SaleConfirmed` | 卖家确认成交 | 被选中的买家 |

### 8. 测试与验证

#### 8.1 单元测试：业务规则

`OrderServiceTests` 使用真实的 `EfOrderRepository` 和 InMemory 数据库。服务直接通过 `_context` 保存订单、车辆和消息，`FakeOrderRepository` 感知不到这些写入，所以不能用它。测试覆盖以下行为：

| 方法 | 验证的行为 |
| --- | --- |
| `CreateAsync` | 创建 `Pending` 对话，价格是挂牌价；第一条消息保存，发送人是买家，正文去掉首尾空白；车辆保持 `Published`，没有清缓存 |
| `CreateAsync` | 车辆是 `Draft`、`PendingReview` 或 `Sold` 时返回不可用；买家是卖家本人、车辆不存在、已有未关闭的对话都被拒绝，已有未关闭的对话时不产生新订单和消息 |
| `CreateAsync` | 之前的对话已经关闭时，可以再发起新的对话；成功后卖家收到 `NewOrder` 通知 |
| `CancelAsync`、`CloseAsync` | 本方可以关闭，车辆不变；对方不能调用（403）；已经关闭的不能再关闭（409）；对方收到对应类型的通知 |
| `CompleteAsync` | 车辆变 `Sold`，被选中的对话 `Completed`，价格更新为成交时的挂牌价；同一辆车的其他 `Pending` 对话被关闭，早已关闭的保持原样，另一辆车的对话不受影响；缓存已清理；通知只发给被选中的买家和被关闭的买家 |
| `CompleteAsync` | 不是卖家、对话不存在、对话不是 `Pending` 都被拒绝；车辆不是 `Published` 时抛出异常，对话仍是 `Pending` |

#### 8.2 集成测试：真实 SQL Server

InMemory 数据库不会执行唯一索引，所以索引和完整流程要在真实 SQL Server 上验证。集成测试用 Testcontainers 启动 SQL Server 容器和真实的应用（Step 34）。

`Database_ShouldRejectSecondPendingConversationFromSameBuyerForSameCar` 直接写数据库，绕过服务层的检查：

1. 第一个 `Pending` 订单可以保存；
2. 同一个买家、同一辆车的第二个 `Pending` 订单，`SaveChangesAsync` 抛出 `DbUpdateException`；
3. 把第一个订单改为 `Cancelled` 之后，同一个买家可以再保存一个 `Pending` 订单，数据库里共有两条订单。

第 3 项确认了索引的筛选条件确实只约束 `Pending` 行。

`AdminFlow_ApproveCarConversationAndSale_ShouldWork` 沿 HTTP 接口走完整个流程：卖家发车、Admin 审核通过，然后依次验证：

- 买家发起对话返回 201，对话是 `Pending`，价格是挂牌价，车辆仍是 `Published`，公开列表里还能看到这辆车；
- 同一个买家再次发起对话返回 409；
- 买家 `cancel` 之后可以重新发起对话；
- 买家调用 `complete` 返回 403，卖家调用返回 200，对话变为 `Completed`；
- 车辆已售出，从公开列表消失。

`GetAdminStats_AsAdmin_ShouldReturnCorrectStatistics` 在同一个 SQL Server 容器里验证统计口径：测试数据里本月完成的两笔订单（其中一笔在上月创建）计入 `MonthlyOrders`，成交价值是这两笔的价格之和；仍是 `Pending` 的、已关闭的、下月完成的订单都不计入。

#### 8.3 验证结果

运行 `dotnet build` 和 `dotnet test`：编译成功，后端全部测试通过。


## Step 78 · 对话里的消息、对话详情与合并的对话列表

### 这一步做什么

Step 77 之后，对话已经可以创建、关闭和成交，`Messages` 表里也保存了第一条消息。检查 `OrdersController` 和订单列表，可以确认三处缺口：

1. **没有读写消息的接口。** `Messages` 表里只有创建对话时写入的第一条消息。对话创建之后，买卖双方没有任何办法继续交流。
2. **订单列表看不出对话的进展。** `my-purchases` 和 `my-sales` 分成买家和卖家两个列表，每一项只有订单本身的信息：看不到最新一条消息，也不知道对方有没有回复。列表按订单创建时间排序，对话里来了新消息也不会排到前面；既买车又卖车的用户要分别读两份列表。
3. **只能取列表，不能取单个对话。** 仓储里有按 Id 读取订单的方法（取消和成交在用），但没有对外的接口。

这一步补上这些缺口：对话里的消息可以读取、发送和标记已读；订单响应带上最新消息和未读数；新增单个对话的详情接口，以及把买家和卖家两个角色合在一起、按最新消息排序的对话列表。

| 范围 | 技术选择与边界 |
| --- | --- |
| 消息接口 | 挂在对话下面：`/orders/{orderId}/messages`，包括读取、发送和标记已读 |
| 访问规则 | 只有这个对话的买家和卖家可以访问，Admin 不是参与者；已关闭的对话只读 |
| 对话列表 | 订单响应增加最新消息和未读数；新增合并两个角色的对话列表，按最新消息排序 |
| 单个对话 | 新增 `GET /orders/{id}`，同样只有参与者可以访问 |
| 成交记录 | `my-purchases` 和 `my-sales` 增加可选的 `status` 参数，不传时行为不变 |
| 查询方式 | 列表用批量查询取回一页订单的最新消息和未读数，不为每条订单各查一次 |
| 验证 | 业务规则用 InMemory 单元测试；完整的消息流程和列表在真实 SQL Server 上用集成测试验证 |

消息的规则如下：

| 规则 | 说明 |
| --- | --- |
| 谁可以访问 | 读取、发送、标记已读都只允许对话的买家和卖家。对话不存在返回 404，存在但不是参与者返回 403，Admin 也不例外 |
| 已关闭的对话 | `Cancelled` 的对话只读：不能发送（409），仍可以读取和标记已读 |
| 已成交的对话 | `Completed` 的对话仍可以发送，成交后双方还要沟通交接 |
| 发送人和所属对话 | 发送人是登录用户，对话来自路径，客户端只提供正文 |
| 正文 | 必填，最多 1000 个字符，保存时去掉首尾空白；只有空白也算空，返回 400 |

这一步只修改后端和测试。

### 1. 消息的读取、发送和标记已读

#### 1.1 先确认调用者是对话的参与者

三个操作的权限规则相同，所以 `MessageService` 用同一个私有方法先读取对话并检查身份：

```csharp
private async Task<Order> LoadParticipantOrderAsync(
    int orderId,
    int currentUserId,
    CancellationToken cancellationToken)
{
    var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

    if (order == null)
        throw new OrderNotFoundException(orderId);

    if (order.BuyerId != currentUserId && order.SellerId != currentUserId)
        throw new ForbiddenException();

    return order;
}
```

对话不存在抛出 `OrderNotFoundException`（404），存在但调用者既不是买家也不是卖家，抛出 `ForbiddenException`（403）。Admin 同样走这条判断：消息是买卖双方之间的私下沟通，Admin 的权限用于管理车辆，不包括阅读对话。当前用户 Id 始终来自登录身份，由控制器传入，客户端无法指定。

#### 1.2 读取消息

仓储的 `GetByOrderAsync` 是一个只读查询，只取需要的字段，并且连发送人也只取 Id 和用户名：

```csharp
return await _context.Messages
    .AsNoTracking() // 只读
    .Where(m => m.OrderId == orderId)
    .OrderBy(m => m.CreatedAt)
    .ThenBy(m => m.Id)
    .Select(m => new Message // 投影：只取需要的字段，发送人只取 Id 和用户名
    {
        Id = m.Id,
        OrderId = m.OrderId,
        SenderId = m.SenderId,
        Body = m.Body,
        CreatedAt = m.CreatedAt,
        ReadAt = m.ReadAt,
        Sender = new User
        {
            Id = m.Sender.Id,
            Username = m.Sender.Username
        }
    })
    .ToListAsync(cancellationToken);
```

投影（`Select`）让数据库只返回列出的列，所以发送人的邮箱和密码哈希不会被读出。消息按发送时间从早到晚排序，时间相同时按 `Id` 排序，保证顺序稳定。服务层把每条消息映射成 `MessageResponse`：

| 字段 | 含义 |
| --- | --- |
| `Id`、`OrderId` | 消息和所属对话 |
| `SenderId`、`SenderUsername` | 发送人，客户端用 `SenderId` 和自己的 Id 比较，判断是不是自己发的 |
| `Body`、`CreatedAt` | 正文和发送时间 |
| `ReadAt` | 接收方读取的时间，`null` 表示对方还没有读 |

#### 1.3 发送消息

请求只有一个字段，长度上限和数据库列使用同一个常量（Step 77）：

```csharp
public class MessageCreateRequest
{
    [Required(ErrorMessage = "Message is required.")]
    [MaxLength(Message.BodyMaxLength, ErrorMessage = "Message must not exceed 1000 characters.")]
    public string Body { get; set; } = string.Empty;
}
```

`[Required]` 把只有空白的字符串也当作空，所以 `"   "` 会在进入服务层之前就被拒绝（400）。服务层先确认参与者身份，再检查对话状态：

```csharp
var order = await LoadParticipantOrderAsync(orderId, currentUserId, cancellationToken);

// 已关闭的对话只读
if (order.Status == OrderStatus.Cancelled)
    throw new ConversationClosedException(orderId);

var message = new Message
{
    OrderId = orderId,
    SenderId = currentUserId,
    Body = request.Body.Trim(),
    CreatedAt = DateTime.UtcNow
};

var created = await _messageRepository.AddAsync(message, cancellationToken);
```

只有 `Cancelled` 被拒绝。`Pending` 和 `Completed` 的对话都可以继续发送。`ConversationClosedException` 继承 `AppException`，状态码是 409。`SenderId` 是登录用户，`OrderId` 来自路径，客户端能影响的只有正文。

返回值里的发送人用户名，从刚才加载的对话里取（对话已经带出了买家和卖家）：

```csharp
var senderUsername = order.BuyerId == currentUserId ? order.Buyer.Username : order.Seller.Username;
```

日志只记录消息 Id、对话 Id 和发送人 Id，不记录消息正文。

#### 1.4 标记已读

标记已读是一个会修改数据的操作，所以用 `POST`，不用 `GET`。它把对话里"不是我发的、还没读"的消息的 `ReadAt` 设为当前时间：

```csharp
var unread = await _context.Messages
    .Where(m => m.OrderId == orderId && m.SenderId != readerId && m.ReadAt == null)
    .ToListAsync(cancellationToken);

foreach (var message in unread)
    message.ReadAt = readAt;

if (unread.Count > 0)
    await _context.SaveChangesAsync(cancellationToken);
```

这个查询有三个特点：

- 条件 `SenderId != readerId` 保证只标记对方发给我的消息，自己发的消息的已读状态属于对方；
- 条件 `ReadAt == null` 让重复调用不会改变已有的读取时间，第二次调用找不到可标记的消息，什么也不写；
- 一个对话里的消息很少，先读出（带变更跟踪），逐条设置 `ReadAt`，再用一次 `SaveChangesAsync` 保存；没有未读消息时不访问数据库保存。

已关闭的对话也可以标记已读：服务层只做参与者检查，不看状态。

#### 1.5 控制器和注册

`MessagesController` 的路由挂在对话下面，整个控制器都需要登录：

```csharp
[ApiController]
[Route("orders/{orderId:int}/messages")]
[Authorize]
public class MessagesController : ControllerBase
```

| 接口 | 成功返回 | 说明 |
| --- | --- | --- |
| `GET /orders/{orderId}/messages` | 200，消息列表 | 按发送时间从早到晚 |
| `POST /orders/{orderId}/messages` | 201，新消息 | 请求体 `{ "body": "…" }`，使用 `Write` 限流策略 |
| `POST /orders/{orderId}/messages/read` | 200 | 标记对方发来的消息已读，使用 `Write` 限流策略 |

控制器和 Step 77 的 `OrdersController` 一样：取登录用户 Id，取不到返回 401，调用 `MessageService`，把结果包装成 `ApiResponse`。`MessageService` 和 `IMessageRepository` 在 `Program.cs` 里注册为 `Scoped`。

### 2. 订单响应带上最新消息和未读数

#### 2.1 新增的字段

对话列表需要让客户端不用逐个打开对话，就能知道每个对话的进展。`OrderResponse` 新增五个字段：

| 字段 | 含义 |
| --- | --- |
| `CarStatus` | 车辆当前的状态。对话对应的车辆可能已经售出。车辆详情只向所有人公开 `Published` 的车辆，其余状态只有车主和 Admin 能看到，其他人得到 404（`GetDetailAsync`），客户端需要这个状态判断详情还能不能打开 |
| `LastMessage` | 这个对话里最新一条消息的正文，没有消息时为 `null` |
| `LastMessageAt` | 最新消息的发送时间 |
| `LastMessageSenderId` | 最新消息的发送人，用来判断最新一条是不是当前用户自己发的 |
| `UnreadCount` | 当前用户在这个对话里还没读的消息条数：对方发的、`ReadAt` 为空 |

没有消息的订单（`v3.4` 的下单流程没有消息）三个消息字段为空，`UnreadCount` 为 0。

#### 2.2 用批量查询，不逐条查询

一页订单最多有 50 条。如果为每条订单各查一次最新消息和未读数，一页就是上百次数据库查询。Step 76 里"是否已评价"已经用过更好的做法：先拿到这一页的订单 Id，用一次查询取回所有订单的结果，再按 Id 查字典。这一步照同样的方法再加两个批量查询。

最新消息：先把这一页订单的所有消息按时间从新到旧读出，再按订单分组，每组取第一条：

```csharp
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
```

`orderIds.Contains(m.OrderId)` 会被翻译成 SQL 的 `IN (…)`。`LastMessageInfo` 是仓储接口里定义的一个小记录类型，保存最新消息的正文、发送时间和发送人。

未读数：在数据库里分组统计，只返回有未读消息的订单：

```csharp
var rows = await _context.Messages
    .AsNoTracking()
    .Where(m => orderIds.Contains(m.OrderId) && m.SenderId != userId && m.ReadAt == null)
    .GroupBy(m => m.OrderId)
    .Select(g => new { OrderId = g.Key, Count = g.Count() })
    .ToListAsync(cancellationToken);

return rows.ToDictionary(r => r.OrderId, r => r.Count);
```

服务层的 `MapPageAsync` 把三个批量查询的结果合并进每一项。没有未读消息的订单不在字典里，用 `GetValueOrDefault` 取到 0：

```csharp
var reviewedOrderIds = await _orderRepository.GetReviewedOrderIdsAsync(orderIds, cancellationToken);
var lastMessages = await _orderRepository.GetLastMessagesAsync(orderIds, cancellationToken);
var unreadCounts = await _orderRepository.GetUnreadCountsAsync(orderIds, viewerId, cancellationToken);

return orders
    .Select(o => MapToResponse(
        o,
        reviewedOrderIds.Contains(o.Id),
        lastMessages.GetValueOrDefault(o.Id),
        unreadCounts.GetValueOrDefault(o.Id)))
    .ToList();
```

`viewerId` 是当前用户：同一个对话，买家和卖家看到的未读数不同。

### 3. 单个对话的详情

`GET /orders/{id}` 返回一个对话，格式和列表里的一项完全相同。服务层检查参与者身份后，复用列表的映射：

```csharp
var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

if (order == null)
    throw new OrderNotFoundException(orderId);

if (order.BuyerId != currentUserId && order.SellerId != currentUserId)
    throw new ForbiddenException();

var items = await MapPageAsync([order], currentUserId, cancellationToken);
return items.Single();
```

把单个订单放进只有一个元素的列表，交给 `MapPageAsync`，已评价、最新消息和未读数就和列表里完全一致，不需要另写一套映射。

仓储的 `GetByIdAsync` 增加了 `ThenInclude(c => c.Images)`，读取车辆时带上图片，详情才有封面图。关闭和成交也用这个方法，所以它们的返回值同样带封面图。

路由上，`GET /orders/{id:int}` 放在 `my-purchases`、`my-sales` 等固定路径之后定义。原因和 Step 20 的 `/cars/my-listings` 相同：固定路径应优先于参数路径，显式的顺序更清晰。

### 4. 合并的对话列表

#### 4.1 一个列表覆盖买家和卖家两个角色

`my-purchases` 和 `my-sales` 把同一个用户的对话拆在两处。新增 `GET /orders/my-conversations`，返回当前用户作为买家或卖家参与的全部对话，并支持按角色筛选：

| `role` 参数 | 返回 |
| --- | --- |
| `all`（默认） | 我作为买家或卖家参与的全部对话 |
| `buying` | 只有我作为买家的 |
| `selling` | 只有我作为卖家的 |

请求类 `ConversationQueryRequest` 在页码和每页条数之外增加 `Role`，用 `[AllowedValues]` 限定取值：

```csharp
[AllowedValues(ConversationRoles.All, ConversationRoles.Buying, ConversationRoles.Selling,
    ErrorMessage = "Role must be all, buying or selling.")]
public string Role { get; set; } = ConversationRoles.All;
```

`[AllowedValues]` 是 .NET 提供的校验特性：只接受列出的值，其他值在模型验证阶段直接返回 400，不会进入服务层。三个取值是 `ConversationRoles` 里的常量，放在 `Entities/Enums` 中，请求校验、仓储的 `switch` 和测试都引用同一份，不会各写各的字符串。

#### 4.2 按最近一条消息排序

仓储的 `GetByParticipantAsync` 先按角色筛选，再统计总数，最后按"最近一条消息的时间"从新到旧排序：

```csharp
IQueryable<Order> query = _context.Orders.AsNoTracking();

query = role switch
{
    ConversationRoles.Buying => query.Where(o => o.BuyerId == userId),
    ConversationRoles.Selling => query.Where(o => o.SellerId == userId),
    _ => query.Where(o => o.BuyerId == userId || o.SellerId == userId)
};

var totalCount = await query.CountAsync(cancellationToken);

var ordered = query
    .OrderByDescending(o => _context.Messages
        .Where(m => m.OrderId == o.Id)
        .Max(m => (DateTime?)m.CreatedAt) ?? o.CreatedAt)
    .ThenByDescending(o => o.Id);
```

排序键里有一个子查询：对每个订单，找出它名下最大的消息时间。EF Core 把它翻译成 SQL 里的相关子查询，排序在一次查询里完成，不需要先把所有订单和消息读出来再排。

两处写法需要解释：

- `Max` 作用在一个可能为空的集合上。没有消息的订单，子查询的 `MAX` 在 SQL 里是 `NULL`，如果 `Max` 的结果类型是不可为空的 `DateTime`，EF 无法接收这个空值。把 `CreatedAt` 转成 `DateTime?`，结果才可以为 `null`；
- 空值用 `?? o.CreatedAt` 回退到订单创建时间，所以没有消息的订单（例如 `v3.4` 下单流程创建的订单）也有确定的位置。

`switch` 在查询之外选择条件，EF 只需要翻译被选中的那一个分支。

#### 4.3 三个列表共用一个投影

`my-purchases`、`my-sales` 和 `my-conversations` 现在共用一个分页和投影方法 `ProjectPageAsync`。投影只取列表需要的字段：

```csharp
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
        Status = o.Car.Status,
        Images = o.Car.Images
            .OrderBy(i => i.SortOrder)
            .Take(1)
            .ToList()
    },
    Buyer = new User { Id = o.Buyer.Id, Username = o.Buyer.Username },
    Seller = new User { Id = o.Seller.Id, Username = o.Seller.Username }
})
```

`v3.4` 的两个列表各写了一份投影：买家列表只取卖家，卖家列表只取买家。合并的列表里每个用户既可能是买家也可能是卖家，无法事先决定要取哪一方，所以买家和卖家的用户名都投影出来，调用方不需要区分当前用户是哪一方。车辆不取 `Description` 这类大字段，图片只取排序第一的一张，车辆状态用于 `CarStatus`。

### 5. 成交记录按状态筛选

`my-purchases` 和 `my-sales` 现在也可以只返回已完成的交易（成交记录），其余状态的对话由 `my-conversations` 提供。两个接口增加可选的 `status` 参数：

```csharp
public class OrderQueryRequest
{
    [Range(1, int.MaxValue)]
    public int Page { get; set; } = 1;

    [Range(1, 1000)]
    public int PageSize { get; set; } = 20;

    // 只返回这个状态的订单；不传表示不过滤
    public OrderStatus? Status { get; set; }
}
```

`v3.4` 的这两个接口借用车辆筛选的 `CarQueryRequest` 接收页码，里面的价格、品牌等参数对订单没有意义；新的 `OrderQueryRequest` 只保留页码、每页条数和状态。`Status` 是可空枚举，不传时为 `null`。

仓储里，状态只是查询的一个可选条件：

```csharp
var query = _context.Orders
    .AsNoTracking() // 只读
    .Where(o => o.BuyerId == buyerId);

if (status.HasValue)
    query = query.Where(o => o.Status == status.Value);

var totalCount = await query.CountAsync(cancellationToken);
var orders = await ProjectPageAsync(
    query.OrderByDescending(o => o.CreatedAt), page, pageSize, cancellationToken);
```

不传 `status` 时返回全部状态，和 `v3.4` 的行为一致，已经在调用这两个接口的客户端不受影响。

### 6. 未读总数和买家在某辆车上的未关闭对话

这一步还新增两个只读接口，各回答一个列表无法直接回答的问题。

#### 6.1 当前用户所有对话的未读总数

列表里的 `UnreadCount` 只覆盖当前这一页。要知道所有对话合计有多少条未读，需要单独的统计。`GET /orders/unread-count` 返回 `{ "count": n }`，仓储用一次计数完成：

```csharp
return await _context.Messages
    .AsNoTracking()
    .CountAsync(m => m.SenderId != userId
                     && m.ReadAt == null
                     && (m.Order.BuyerId == userId || m.Order.SellerId == userId),
        cancellationToken);
```

条件是：对方发的、还没读、所在对话的买家或卖家是我。数据库只返回一个数字，不需要把对话和消息读出来再统计。

#### 6.2 我在某辆车上未关闭的对话

买家对同一辆车同时只能有一个未关闭的对话（Step 77），重复发起会返回 409。客户端如果想在发起之前就知道自己是否已有未关闭的对话，需要一个只读查询：`GET /orders/open-conversation?carId=` 返回 `{ "conversationId": n }`，没有则为 `null`。

不把这个信息放进车辆详情的原因是：`GET /cars/{id}` 是公开接口，返回的只是车辆本身的信息，对任何访问者都一样。买家自己的对话属于用户数据，放进车辆详情会让车辆接口依赖"谁在访问"，所以由一个需要登录的单独接口返回。

仓储方法只取对话 Id：

```csharp
return await _context.Orders
    .AsNoTracking()
    .Where(o => o.CarId == carId
                && o.BuyerId == buyerId
                && o.Status == OrderStatus.Pending)
    .Select(o => (int?)o.Id)
    .FirstOrDefaultAsync(cancellationToken);
```

`(int?)o.Id` 把结果类型换成可空的 `int?`：没有匹配的行时返回 `null`。如果不转换，`FirstOrDefaultAsync` 在找不到时对 `int` 返回 `0`，而 `0` 看起来像一个 Id，调用方很容易误用。筛选唯一索引（Step 77）保证同一个买家在同一辆车上最多一个 `Pending` 对话，所以结果是确定的。

两个接口的服务层方法 `GetUnreadMessageCountAsync` 和 `GetOpenConversationIdAsync` 把调用转给仓储，这两个查询没有额外的业务规则；控制器取登录用户 Id 后调用，格式和其他接口相同。

### 7. 接口汇总

这一步新增或改动的接口如下，都需要登录：

| 接口 | 说明 | 主要失败情况 |
| --- | --- | --- |
| `GET /orders/my-conversations?role=` | 合并两个角色的对话列表，按最新消息排序 | 400 `role` 不在白名单里 |
| `GET /orders/my-purchases?status=` | 我买到的订单，`status` 可选 | — |
| `GET /orders/my-sales?status=` | 我卖出的订单，`status` 可选 | — |
| `GET /orders/unread-count` | 我所有对话的未读消息总数 | — |
| `GET /orders/open-conversation?carId=` | 我在这辆车上未关闭的对话 Id | — |
| `GET /orders/{id}` | 单个对话 | 403 不是参与者；404 不存在 |
| `GET /orders/{orderId}/messages` | 对话里的消息 | 403、404 |
| `POST /orders/{orderId}/messages` | 发送消息 | 400 正文为空或过长；403、404；409 对话已关闭 |
| `POST /orders/{orderId}/messages/read` | 标记已读 | 403、404 |

### 8. 测试与验证

#### 8.1 单元测试：业务规则

`MessageServiceTests` 和 `OrderServiceTests` 使用 InMemory 数据库。覆盖的行为如下：

| 方法 | 验证的行为 |
| --- | --- |
| `GetMessagesAsync` | 买家和卖家都能读，消息从早到晚，带发送人用户名；不是参与者抛出 `ForbiddenException`；对话不存在抛出 `OrderNotFoundException` |
| `SendAsync` | 买家和卖家都能发，保存的是去掉首尾空白、发送人为当前用户的消息；不是参与者时被拒绝，什么也不保存；对话已关闭时抛出 `ConversationClosedException`，什么也不保存；对话已成交时仍然可以发送 |
| `MarkReadAsync` | 只标记对方发来的未读消息；再次调用保持原来的读取时间；对话已关闭时仍可标记；不是参与者被拒绝 |
| `GetMyPurchasesAsync` | 封面图取排序第一的图片，已评价标记、车辆状态和最新消息（含发送人）正确；没有消息的订单，最新消息的三个字段为 `null` |
| `GetMyPurchasesAsync`、`GetMySalesAsync` | 不传 `status` 返回全部，传 `Completed` 只返回已完成的订单，总数同步变化 |
| `GetMyConversationsAsync` | `all` 合并买家和卖家的对话，和当前用户无关的对话不出现；按最新消息的时间排序，没有消息的对话按创建时间排在最后；`buying` 和 `selling` 各只返回一个角色 |
| 列表和详情的未读数 | 只统计对方发来的未读消息：卖家有 2 条，买家有 1 条；详情里卖家 1 条，买家 0 条 |
| `GetByIdAsync` | 参与者能读，不是参与者抛出 `ForbiddenException`，不存在抛出 `OrderNotFoundException` |
| `GetOpenConversationIdAsync` | 只返回我在这辆车上未关闭的对话；已关闭的、已成交的、卖家自己的、车辆不存在的情况都返回 `null` |
| `GetUnreadMessageCountAsync` | 汇总我所有对话里对方发来的未读消息，和我无关的对话不计入 |

#### 8.2 集成测试：真实 SQL Server

`Conversation_BuyerAndSeller_ShouldExchangeMessagesAndRespectParticipantsAndClosedConversation` 沿 HTTP 接口走完一个对话：

1. 卖家发布车辆，买家发起对话。买家在这辆车上有一个未关闭的对话，别的用户没有；
2. 买家读取对话，只有自己写的第一条消息，发送人用户名正确；
3. 卖家的销售列表里这个对话有 1 条未读，未读总数是 1；卖家标记已读后两者都变为 0；
4. 卖家回复（201）。买家的购买列表里这个对话有 1 条未读，最新消息是卖家的回复，发送人不是买家，未读总数是 1；对话里有两条消息；
5. 无关用户和 Admin 读取、发送、标记已读、查看对话详情，全部返回 403；
6. 正文只有空白的消息被拒绝（400）；
7. 买家关闭对话后，卖家发送返回 409，读取仍然是 200。

Step 77 的完整成交流程测试，末尾还检查列表：买家的 `my-purchases?status=Completed` 只有成交的那一笔，不传 `status` 有两笔（包含被关闭的第一个对话）；卖家的 `my-sales?status=Completed` 同理；卖家的 `my-conversations` 返回这两个对话，`role=selling` 同样返回两个，`role=buying` 为空；`role=admin` 返回 400。

#### 8.3 验证结果

运行 `dotnet build` 和 `dotnet test`：编译成功，后端全部测试通过。


## Step 79 · 对话界面：对话页、收件箱、顶栏菜单与对话小窗

### 这一步做什么

Step 77 和 Step 78 让 API 支持了完整的对话流程，前端还停留在 `v3.4` 的下单流程。对照前端源码可以确认三处问题：

1. **车辆页的购买按钮和 API 不再匹配。** `CarDetailPage` 的 `orderMutation` 调用 `ordersApi.create({ carId })`，不带消息；Step 77 起 `POST /orders` 要求第一条消息，这个请求会被拒绝。成功后它还会跳转到 My Purchases。
2. **没有任何页面显示消息。** My Purchases 里买家能做的是取消订单和评价卖家，My Sales 里卖家只有一个 "Mark Complete" 按钮：卖家无法在多位买家之间选择，买卖双方也没有沟通的地方。
3. **导航里没有对话的入口。** 个人中心里和订单有关的只有 My Purchases 和 My Sales 两个标签。通知的跳转函数只认识 `NewOrder` 和 `OrderCancelled`，点击后进入 My Sales；Step 77 新增的两种通知类型没有对应的跳转，点击后回到首页。

这一步让对话流程在界面上可用：买家在车辆页写下第一条消息；买卖双方在对话页里沟通，卖家在那里确认成交；用户可以从一个收件箱、顶栏的菜单或者右下角的小窗找到对话。

| 范围 | 技术选择与边界 |
| --- | --- |
| 联系卖家 | 车辆页的 "Contact seller" 打开对话框，发送第一条消息；已有未关闭的对话时，按钮变成 "View conversation" |
| 对话页 | `/messages/:id`：车辆、对方、状态、消息和输入框；关闭对话和卖家确认成交，各需要一次确认 |
| 收件箱 | `/messages`：我参与的全部对话，按角色筛选，分页 |
| 顶栏 | Messages 图标：显示未读总数，点开是最近的对话 |
| 对话小窗 | 宽屏上，在右下角的小窗里打开对话，当前页面保留；可以展开成完整的对话页，也可以收回 |
| 成交记录 | My Purchases 和 My Sales 只显示已完成的交易 |
| 通知 | 点击对话相关的通知，进入对应的对话页 |
| 技术栈 | 沿用 TanStack Query（服务端状态）、React Hook Form + Zod（表单）、Radix Dialog（确认框）和 zustand（小窗开关），不引入新依赖 |
| 验证 | Vitest 加 Testing Library 的组件测试；Playwright 端到端测试 |

这一步只修改前端；消息通过 TanStack Query 读取，发送之后和重新聚焦页面时刷新，小窗开着时每 15 秒刷新一次。

### 1. 数据层：类型、API 模块和时间显示

#### 1.1 类型和 API 模块

`Order` 类型增加和 `OrderResponse`（Step 78）对应的字段：

```ts
export interface Order {
  // …原有字段
  carStatus: CarStatus;
  hasReview: boolean;
  lastMessage: string | null;
  lastMessageAt: string | null;
  lastMessageSenderId: number | null;
  unreadCount: number;
}
```

`api/orders.ts` 里的 `ordersApi` 为新接口各提供一个函数：`create`（带 `message`）、`getById`、`cancel`、`close`、`complete`、`getMyConversations(role, page, pageSize)`、`getOpenConversationId(carId)` 和 `getUnreadCount()`。成交记录页用的 `getMyPurchases` 和 `getMySales` 固定传 `status: "Completed"`：

```ts
getMyPurchases: async (page = 1, pageSize = 20) => {
  const response = await apiClient.get<ApiResponse<PagedResponse<Order>>>(
    "/orders/my-purchases",
    { params: { page, pageSize, status: "Completed" } }
  );
  return response.data.data!;
},
```

新增的 `api/messages.ts` 提供 `messagesApi.list`、`send` 和 `markRead`，路径都是 `/orders/{orderId}/messages`。

#### 1.2 对话里的两种时间

每条消息显示完整的发送时间，对话列表里只需要一个"多久之前"。`lib/format.ts` 增加两个函数，都先用 Step 76 的 `parseApiDate` 把 API 的 UTC 时间解析正确：

```ts
// "2026-12-12T00:30:00Z" → "12 Dec, 1:30 pm"
export function formatDateTime(isoDate: string): string {
  return dateTimeFormatter.format(parseApiDate(isoDate));
}

// 刚刚 → "now"，5 分钟前 → "5 min"，2 小时前 → "2 h"，3 天前 → "3 d"，一周以上显示日期 "12 Dec"
export function formatShortRelativeTime(isoDate: string, now = Date.now()): string {
  const sent = parseApiDate(isoDate);
  const minutes = Math.floor((now - sent.getTime()) / 60_000);
  // 小于 1 分钟，或者电脑时钟比服务器稍慢导致时间为负
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} d`;
  return shortDateFormatter.format(sent);
}
```

`now` 参数只是为了让测试传入固定时间，页面里不传。

#### 1.3 订单状态的显示

订单状态沿用后端的 `Pending`、`Completed`、`Cancelled`，界面上分别显示为 Open、Sold、Closed。`StatusBadge` 在原来同时负责车辆状态和订单状态的基础上，新增可选的 `label`：买家看到自己买到的车时，状态样式仍然是 `Completed`，文字换成 Purchased。

### 2. 对话页

对话页 `/messages/:id` 放在 `ProtectedRoute` 之下，未登录用户会被带到登录页。页面由两部分组成：上面是对话的概况和操作，下面是消息和输入框。

#### 2.1 读取对话，并检查访问权限

概况来自 `GET /orders/{id}`（Step 78）。这个接口同时承担权限检查：对话不存在或当前用户不是参与者，API 返回 404 或 403。TanStack Query 的全局设置是失败后重试一次，而这两种错误重试不会有不同的结果，所以这个查询单独关闭重试，直接显示 "Conversation not found."：

```tsx
const { data: order, isLoading: isOrderLoading, error: orderError } = useQuery({
  queryKey: ["conversation", orderId],
  queryFn: () => ordersApi.getById(orderId),
  enabled: !isNaN(orderId),
  retry: false,
});
```

#### 2.2 消息和输入框：一个共用的组件

对话页和第 4 节的小窗显示的是同一个对话的消息和输入框，所以它们放在 `ConversationThread` 里，由调用方传入已经读取成功的对话。这个组件负责四件事。

**读取消息。** 查询 key 只包含对话 Id：

```tsx
const { data: messages = [] } = useQuery({
  queryKey: ["messages", orderId],
  queryFn: () => messagesApi.list(orderId),
  refetchInterval: refreshMs,
});
```

`refreshMs` 是可选参数：不传时，消息只在发送之后和重新聚焦页面时读取。

**把对方的消息标记为已读。** 先数出对方发来的未读消息，只要出现未读，就调用一次标记已读：

```tsx
const unreadFromOthers = messages.filter(
  (m) => m.senderId !== user?.id && m.readAt === null,
).length;

useEffect(() => {
  if (unreadFromOthers > 0) markRead();
}, [unreadFromOthers, markRead]);
```

标记成功后，`onSuccess` 让四个查询失效：`["messages", orderId]` 和 `["conversation", orderId]` 刷新已读状态，`["my-conversations"]` 刷新列表里的未读数，`["unread-count"]` 刷新顶栏的未读总数。消息重新读取后未读条数回到 0，副作用不会再次触发，所以不会重复标记。

**发送消息。** 表单用 React Hook Form 加 Zod，校验和后端一致：必填、最多 1000 个字符、去掉首尾空白，只有空白也算空。校验只是为了即时提示，谁能写、对话是否关闭仍然由 API 判断。发送成功后清空输入框，并让 `["messages", orderId]` 和 `["my-conversations"]` 失效；失败时弹出错误，并让 `["conversation", orderId]` 失效，因为发送失败最常见的原因是对话刚被对方关闭，重新读取能让界面显示最新状态。

**已关闭的对话只读。** `Cancelled` 的对话不再显示输入框，改为一行说明："This conversation is closed. You can still read it, but new messages can no longer be sent."。已成交的对话仍然可以发送，和后端的规则一致。

消息区域带有 `role="log"` 和 `aria-label="Messages"`，读屏软件在有新消息时会朗读。消息正文按文本显示，保留换行：

```tsx
<p className="whitespace-pre-wrap break-words">{message.body}</p>
```

React 会转义文本内容，消息里的 HTML 不会被当作标签执行。

组件有一个 `compact` 选项：对话页里整个页面滚动，小窗里消息区自己滚动，输入框固定在底部。新消息到来时，页面版用 `scrollIntoView`，小窗版直接设置消息区的 `scrollTop`，这样不会带动小窗后面的页面。

#### 2.3 关闭对话和确认成交

只有 `Pending` 的对话可以操作。买家看到 "Close conversation"，卖家还有 "Sell to this buyer"。两个操作都不能撤销，所以点击后先弹出确认框，用一个状态记录正在确认哪一个：

```tsx
const [pendingAction, setPendingAction] = useState<"close" | "sell" | null>(null);
```

关闭对话时，买家和卖家调用不同的接口，界面上是同一个按钮，由当前用户是不是买家决定：

```tsx
mutationFn: () =>
  user?.id === order?.buyerId ? ordersApi.cancel(orderId) : ordersApi.close(orderId),
```

成交会改变车辆和其他买家的对话，需要失效的查询比关闭多：除了 `["conversation", orderId]` 和 `["my-conversations"]`，还有 `["my-sales"]`、`["my-purchases"]`、`["my-listings"]`、`["cars"]` 和 `["open-conversation"]`。确认框上的文字说明后果："{车辆} will be marked as sold and removed from the listings, and every other open conversation about this car will be closed. This cannot be undone."。

确认框里的 "Close conversation" 按钮和页面上的同名按钮同时存在。Radix 的 `Dialog` 打开时，把对话框以外的内容标记为 `aria-hidden`，读屏软件和按角色查询的测试都只会看到对话框里的那一个。

### 3. 收件箱

#### 3.1 一行对话

`ConversationRow` 是列表里的一行，整行是进入对话页的链接。内容参照聊天类产品的消息列表：

| 位置 | 内容 |
| --- | --- |
| 第一行 | 对方的用户名 · 车辆标题。我是买家时对方是卖家，反之亦然，由 `order.buyerId === currentUserId` 判断 |
| 第二行 | 最新消息的预览，自己发的前面加 `You: `；后面是距今多久（`formatShortRelativeTime`），没有消息的旧订单用订单创建时间 |
| 状态行 | 状态标签（Open、Sold、Closed；买家的已成交订单是 Purchased）和角色（Buying 或 Selling） |
| 未读 | 有未读消息时第一行加粗，右边显示一个圆点；具体条数只给读屏软件读：`<span className="sr-only">{order.unreadCount} unread</span>` |

`compact` 选项用于第 5 节的顶栏菜单：缩略图更小，不显示状态行。

#### 3.2 收件箱页

`MessagesPage` 在 `/messages`，显示 `GET /orders/my-conversations`（Step 78）的结果。顶部有 All、Buying、Selling 三个筛选按钮，筛选条件保存在地址的查询参数里，例如 `/messages?role=selling`：

```tsx
function parseRole(value: string | null): ConversationRole {
  return value === "buying" || value === "selling" ? value : "all";
}

const selectRole = (next: ConversationRole) => {
  setSearchParams(next === "all" ? {} : { role: next });
};
```

筛选条件放在地址里，刷新页面和分享链接都不会丢失；不认识的值按 `all` 处理，切换筛选时只设置 `role`，页码参数随之清掉，自然回到第一页。三个按钮是一组，用 `aria-pressed` 告诉读屏软件哪一个被选中。列表沿用已有的分页组件和空状态组件，每页 10 条，查询 key 是 `["my-conversations", { role, page, pageSize }]`。

页面顶部有返回入口，做法和车辆详情页、卖家主页（Step 76）一致：站内有上一页时是 "Back" 按钮，点击 `navigate(-1)` 回到来的那一页；直接打开链接时没有站内的上一页，是指向车辆列表 `/cars` 的 "Browse cars" 链接。有没有上一页，由 `location.key !== "default"` 判断，React Router 给第一个页面的 key 就是 `"default"`。

#### 3.3 导航入口

收件箱不放在个人中心的标签里，页脚的 Messages 链接和用户菜单里的 Messages 都进入 `/messages`。My Purchases 保留在个人中心和用户菜单里。

### 4. 对话小窗

#### 4.1 为什么需要小窗

在车辆页发出第一条消息后，如果直接跳到对话页，买家就离开了正在看的车辆。小窗把对话放在页面右下角，当前页面保持原样；窄屏放不下小窗，仍然进入完整的对话页。

#### 4.2 小窗的开关放在 store 里

小窗挂在 `Layout` 里，而打开它的地方分散在别处：车辆页、联系卖家的对话框、顶栏的菜单。页面由路由的 `Outlet` 渲染，不能通过属性把状态向上交给 `Layout`；开关因此放在 zustand 的 store 里，任何组件都可以打开或关闭小窗，store 只有一个字段：

```ts
interface ChatState {
  // 右下角小窗里正在显示的对话 Id；null 表示小窗关闭。同一时间只开一个小窗
  openConversationId: number | null;
  open: (conversationId: number) => void;
  close: () => void;
}
```

store 不持久化，刷新页面后小窗自然关闭。

#### 4.3 宽屏开小窗，窄屏进页面

"在哪里打开"是三个调用方共用的判断，封装在 `useOpenConversation` 里：

```ts
const WIDE_SCREEN_QUERY = "(min-width: 768px)";

export function useOpenConversation() {
  const navigate = useNavigate();
  const openChat = useChatStore((state) => state.open);

  return (conversationId: number) => {
    // 测试环境（jsdom）没有 matchMedia，按窄屏处理
    const isWide = window.matchMedia?.(WIDE_SCREEN_QUERY).matches ?? false;
    if (isWide) {
      openChat(conversationId);
    } else {
      navigate(`/messages/${conversationId}`);
    }
  };
}
```

`window.matchMedia` 用 CSS 媒体查询判断当前窗口宽度，`768px` 和 Tailwind 的 `md` 断点一致。

#### 4.4 小窗的内容

`ChatWindow` 固定在页面右下角：

- **顶部**：对方的用户名、车辆标题（车辆仍是 `Published` 时是指向详情页的链接）、"展开"链接和关闭按钮。顶部的底色和标题沿用项目已有的颜色（`bg-border-strong`）和标题样式（`card-title`）；
- **内容**：`ConversationThread`，传入 `compact` 和 `refreshMs`。小窗一直开着，对方的回复要靠定时读取才会出现，所以每 15 秒重新读取对话和消息；
- **显示条件**：`hidden md:flex`，窄屏不显示，即使宽屏打开小窗后又把浏览器缩小，也不会遮住页面。

小窗需要处理几种状态：对话不存在或没有权限时显示 "Conversation not found."；退出登录后自动关闭，避免下一个登录的用户拿到上一个用户的对话 Id：

```tsx
useEffect(() => {
  if (!user) closeChat();
}, [user, closeChat]);
```

切换到另一个对话时，用 `key={order.id}` 重新创建 `ConversationThread`，不会把上一个对话没发出的草稿带过来。

#### 4.5 展开和收回

小窗里的"展开"是一个指向 `/messages/{id}` 的链接，同时用路由的 `state` 记下展开之前所在的页面：

```tsx
<Link
  to={`/messages/${conversationId}`}
  state={{ from: location.pathname + location.search }}
  aria-label="Open full conversation"
>
```

路由的 `state` 是 React Router 提供的一份随这次跳转一起保存的数据，目标页面通过 `useLocation().state` 读取，不会出现在地址里。

在完整的对话页里打开同一个对话时，页面挂载后会关闭这个对话的小窗，避免同一个对话显示两份；别的对话的小窗保留。页面顶部的 Minimise 按钮（宽屏显示）把过程反过来：打开这个对话的小窗，并回到展开之前的页面。从收件箱、通知或者直接打开链接进入的对话页没有"之前的页面"，回到收件箱：

```tsx
const from = (location.state as { from?: string } | null)?.from;

const minimise = () => {
  openChat(orderId);
  navigate(from ?? "/messages");
};
```

这里不用浏览器的后退：直接打开链接进入对话页时，后退可能离开本站。

### 5. 顶栏的 Messages 菜单

#### 5.1 未读总数

顶栏在铃铛旁边增加一个 Messages 图标，Admin 看不到。铃铛显示系统通知，这里显示买卖双方的对话。红标是未读总数，来自 `GET /orders/unread-count`（Step 78）：

```tsx
const { data: unreadTotal = 0 } = useQuery({
  queryKey: ["unread-count", user?.id],
  queryFn: () => ordersApi.getUnreadCount(),
  enabled: !!user,
  retry: false, // 红标拉取失败不影响主流程，无需反复重试
});
```

查询 key 带用户 Id，未登录时不请求。红标超过 99 显示 `99+`；按钮的 `aria-label` 带上数量，例如 "Messages (3 unread)"，读屏软件能读出。红标在页面加载和读完一个对话（标记已读后让 `["unread-count"]` 失效）之后刷新；对方新发来的消息，要等数据过期后重新聚焦页面或重新加载才会反映在红标上。

#### 5.2 最近的对话

宽屏上点击图标，展开一个最近 8 个对话的列表，每一行是 `compact` 样式的 `ConversationRow`，点击后在小窗里打开这个对话，面板随之关闭；底部的 "See all in Messages" 进入收件箱。列表只在面板打开时才请求，查询的是 `my-conversations` 的第一页。面板可以按 `Esc` 或点击面板外面关闭。

两个窗口的尺寸和位置保持一致：面板和小窗都是 `w-96`，右边缘都距窗口右侧 `1rem`。面板用 `absolute` 定位，基准是最近的已定位祖先（设置了 `relative` 或 `sticky` 等的元素）。放图标的容器没有设置 `relative`，所以基准是 sticky 的导航栏，整条导航栏和窗口一样宽；面板的 `right-4` 和小窗的 `right-4` 因此在同一条竖线上。

窄屏没有地方放浮层，图标直接是进入 `/messages` 的链接。两个图标在同一个组件里，靠 `md:hidden` 和 `hidden md:block` 切换。

### 6. 联系卖家

#### 6.1 对话框

车辆页的 "Contact seller" 打开 `ContactSellerDialog`，写下第一条消息。表单的校验和对话页一致，提交的是车辆 Id 和去掉首尾空白的消息：

```tsx
const sendMutation = useMutation({
  mutationFn: (values: MessageFormValues) =>
    ordersApi.create({ carId: car.id, message: values.message }),
  onSuccess: (conversation) => {
    toast.success("Message sent. The seller has been notified.");
    queryClient.invalidateQueries({ queryKey: ["my-conversations"] });
    queryClient.invalidateQueries({ queryKey: ["open-conversation"] });
    onClose();
    // 宽屏在右下角的小窗里打开刚开始的对话，买家留在当前车辆页；窄屏进入对话页
    openConversation(conversation.id);
  },
  onError: (error) => toast.error(error.message),
});
```

发送失败时保留对话框和已经写的内容，买家可以修改后重试。对话框说明了两点："车辆在卖家确认成交之前对其他买家仍然可见"和"邮箱不会共享给卖家"。

#### 6.2 已经有对话时，按钮变成 View conversation

买家对同一辆车同时只能有一个未关闭的对话，重复发起会被 API 拒绝（409）。所以车辆页先问 `GET /orders/open-conversation`（Step 78），有未关闭的对话就把按钮换成 "View conversation"：

```tsx
const canAskForConversation =
  !isNaN(carId) && isAuthenticated() && user?.role !== "Admin" &&
  !!car && user?.id !== car.sellerId && car.status === "Published";

const { data: openConversationId, isLoading: isCheckingConversation } = useQuery({
  queryKey: ["open-conversation", user?.id, carId],
  queryFn: () => ordersApi.getOpenConversationId(carId),
  enabled: canAskForConversation,
});
```

只有买家（已登录、不是车主、不是 Admin）面对在售车辆时才需要查询。查询 key 带用户 Id：结果是当前用户自己的对话，换账号登录后不能复用。查询结果到达之前，按钮是禁用的，避免已经有对话的买家又打开发送对话框。按钮的行为由结果决定：

```tsx
onClick={() =>
  openConversationId != null
    ? openConversation(openConversationId)
    : setDialogOpen(true)
}
```

发出第一条消息、关闭对话和确认成交之后，三处都让 `["open-conversation"]` 失效，按钮随之更新。

### 7. 成交记录和个人中心

My Purchases 和 My Sales 现在只显示已完成的交易（Step 78 的 `status=Completed`）。其他状态的对话由收件箱负责，所以这两页不再有取消订单和 "Mark Complete"，只保留一个操作：买家对没有评价过的订单点 "Review seller"，评价绑定在已完成的购买上。

两个页面共用 `OrderRow`：车辆标题、对方（买家看到卖家，卖家看到买家）、成交价和成交日期，另有一个 "Conversation" 链接回到对话页，可以回看当时的聊天记录。车辆已经卖出，详情页只对车主和 Admin 开放，所以标题不是链接。个人中心的标签栏保持 My Listings、Saved Cars、My Purchases 和 My Sales 四个，对话不在个人中心里。

### 8. 通知和退出登录

#### 8.1 通知进入对话页

对话相关的通知（新消息、对话被关闭、成交确认）的 `relatedId` 是对话 Id（Step 77）。`NotificationBell` 的跳转函数把这四种类型都指向对话页：

```tsx
case "NewOrder":
case "OrderCancelled":
case "ConversationClosed":
case "SaleConfirmed":
  return `/messages/${notification.relatedId}`;
```

Admin 看板的统计卡片随后端的统计口径（Step 77）调整标题：`Orders this month` 改为 `Sales this month`（本月成交数），`Revenue this month` 改为 `Sales value this month`（平台不经手交易款项，这里是成交车辆挂牌价的合计）；折线图的标题和说明相应改为 `Daily sales value`。后端的字段名不变。

#### 8.2 退出登录时清空查询缓存

TanStack Query 把读取过的数据缓存起来，默认保留一段时间。对话、消息和订单属于用户的私人数据，如果同一个浏览器里 A 退出、B 登录，缓存里还留着 A 的数据，B 就可能在缓存有效期内看到 A 的对话。退出登录时清空整个缓存：

```tsx
const queryClient = useQueryClient();

// …在 handleLogout 里，清除登录状态之后
queryClient.clear();
```

### 9. 测试与验证

#### 9.1 组件测试

组件测试用 Vitest 和 Testing Library，接口全部用 Mock，不发真实请求：

| 测试 | 验证的行为 |
| --- | --- |
| `ContactSellerDialog` | 显示车辆、卖家和价格；空消息或只有空白不提交；提交车辆 Id 和去掉首尾空白的消息；宽屏发送成功后在小窗里打开对话，窄屏进入对话页；失败时保留对话框和内容 |
| `ConversationPage` | 显示车辆、对方、状态和每条消息；打开页面就把对方的未读消息标记已读，只有自己发的未读时不标记；发送消息并清空输入框；买家和卖家调用各自的关闭接口，卖家确认成交前先确认；已关闭的对话只读，已成交的仍可发送；读取失败显示 "Conversation not found."；Minimise 的两种去向；打开完整页时只关闭同一个对话的小窗 |
| `MessagesPage` | 买家和卖家的对话在同一个列表；筛选按钮按角色重新请求并标记选中；地址里的 `role` 决定初始筛选，不认识的值按 `all`；空状态；返回入口：有站内上一页时 Back 回到那一页，直接打开时是 Browse cars 链接 |
| `ConversationRow` | 对方的名字和车辆标题、"You:" 前缀、未读圆点、状态和角色标签；紧凑样式；`onOpen` 的调用，以及按住 Ctrl 点击时保持链接行为 |
| `MessagesMenu` | 红标数量和 `99+`；没有未读时没有红标；打开之前不请求列表；点击对话关闭面板并打开小窗；按 `Esc` 关闭 |
| `ChatWindow` | 没有打开的对话时不显示；显示对方、车辆和消息；展开时记下来源页面；关闭、发送；已关闭的对话只读；对话不存在时的提示；退出登录后自动关闭 |
| `useOpenConversation` | 宽屏打开小窗、窄屏跳转 |
| 其他 | `OrderRow`、`StatusBadge` 和 `formatShortRelativeTime`、`formatDateTime` 的测试 |

jsdom 没有 `matchMedia`，涉及宽窄屏的测试在用例里手动定义它：宽屏返回 `matches: true`，窄屏不定义。

#### 9.2 端到端测试

端到端测试共 8 条，前 3 条（注册、发布车辆并提交审核、Admin 审核通过）和这一步无关，后 5 条围绕对话流程：

| 测试 | 验证的行为 |
| --- | --- |
| 4：买家联系卖家 | 买家在车辆页发送第一条消息，对话在右下角小窗里打开，地址仍是车辆页；按钮变成 View conversation；关闭小窗后点这个按钮可以重新打开 |
| 5：卖家确认成交 | 卖家在收件箱里打开对话，Sell to this buyer 后确认，出现成交提示，状态变为 Sold；My Sales 里有这辆车 |
| 6：卖家回复买家 | 卖家顶栏红标为 1，从菜单里打开对话，小窗里看到买家的消息，红标消失；在小窗里回复；展开到完整页再 Minimise 回到原页面；收件箱里的预览带 `You:`；买家一侧用 API 确认有两条消息 |
| 7：买家关闭对话 | 买家在对话页关闭对话，状态变为 Closed，输入框被只读说明替换；卖家发送返回 409，仍能读取；车辆仍是 `Published`，按钮变回 Contact seller |
| 8：买家评价卖家 | 卖家成交后，买家在 My Purchases 里评价；不选星级提示先选择评分，选 5 星并提交后评价按钮消失，卖家的评分是 1 条评价、平均 5 分 |

测试的准备数据都走 API，只有被验证的行为走界面。准备数据的两个函数放在 `e2e/helpers/api.ts`：`createPublishedCar`（卖家创建并提交车辆，Admin 审核通过）和 `startConversation`（买家发起对话）。

两个设计细节由测试的运行方式决定：

- **登录次数。** 登录接口的限流是同一个 IP 每分钟 20 次，整个套件在一分钟内跑完，所有登录共用这个额度。每个测试各自登录一次 Admin 会超过限额，后面的登录被拒绝（429）。所以 Admin 的 Token 在 `test.beforeAll` 里只登录一次，所有测试共用；
- **定位输入框。** 顶栏 Messages 图标的 `aria-label` 是 "Messages"，页面里用 `getByLabel("Message")` 会同时匹配图标和输入框。所以联系卖家时在对话框里定位：`page.getByRole("dialog").getByLabel("Message")`。

#### 9.3 验证结果

前端 Lint、Production Build 和组件测试全部通过。

端到端测试需要空闲的 5065 和 5173 端口，并且使用独立的 E2E 数据库，所以要先停止开发用的 API 和 Vite，再运行：

```bash
cd uucars-web
npm run e2e
```

结果是 `8 passed (42.9s)`。


### 10. 提交、合并与发布

Step 77 到 Step 79 的改动都在功能分支 `feature/v4-enquiries` 上，作为一个整体合并和发布。流程沿用项目已有的做法：功能分支先用 `--no-ff` 合并到 `develop`，再通过 `develop → main` 的 Pull Request 发布；`main` 的 CI 通过后，CD 基于同一个提交构建并部署。每一步都有通过条件，任何一步没有通过，就停在这一步定位问题，不进入下一步。

#### 10.1 分支上已有的提交

| 提交 | 提交信息 | 内容 |
| --- | --- | --- |
| `eb1bcfa` | `feat(enquiries): turn orders into enquiries with a first message and seller-chosen sale` | 后端：对话流程、`Messages` 表和迁移、测试 |
| `2aa2515` | `feat(enquiries): contact the seller, withdraw, close and sell from the enquiry lists` | 前端的第一次提交：联系卖家的对话框和订单列表里的操作 |
| `2f87804` | `feat(conversations): let buyers and sellers exchange messages inside an enquiry` | 后端：消息的读取、发送和标记已读，对话详情，列表里的未读数 |
| `709a87c` | `feat(messages): add the Messages inbox, conversation page, top-nav messages menu and chat window` | 第 78 步的合并列表和未读总数等查询，第 79 步的前端界面，以及对应的测试 |

#### 10.2 提交前的本地检查

提交之前，把后端和前端的检查完整运行一遍，确认最后的改动（管理统计、两条端到端测试和文档）没有破坏已有的功能：

```bash
dotnet build
dotnet test

cd uucars-web
npm run lint
npm test -- --run
npm run build
npm run e2e
cd ..
```

通过条件：后端编译成功并通过全部测试；前端 Lint 没有错误，组件测试全部通过，Production Build 成功；端到端测试全部通过。

#### 10.3 拆成三个提交

项目的提交规范要求一个提交只描述一个完整的改动，所以这些改动分成三个提交，每个提交只暂存自己的文件。管理统计的改动是后端查询、集成测试和看板的卡片：

```bash
git add UUcars.API/Repositories/EfAdminStatsRepository.cs \
        UUcars.API/DTOs/Responses/AdminStatsResponse.cs \
        UUcars.Tests/Integration/CoreFlowIntegrationTests.cs \
        uucars-web/src/pages/AdminDashboardPage.tsx \
        uucars-web/src/types/admin.ts
git commit -m "feat(admin): count completed sales in the monthly statistics"
```

两条新增的端到端测试和它们的准备函数：

```bash
git add uucars-web/e2e/flows.spec.ts uucars-web/e2e/helpers/api.ts
git commit -m "test(e2e): cover closing a conversation and reviewing the seller"
```

设计文档、技术文档、README 和这一阶段的学习笔记，以及车辆页里一条注释的更正：

```bash
git add docs README.md uucars-web/src/pages/CarDetailPage.tsx
git commit -m "docs: describe the conversation model and add the V4 conversation notes"
```

通过条件：`git log --oneline -3` 依次显示这三个提交；`git status --short` 没有输出，工作区里没有 Secret、构建产物或临时文件。

#### 10.4 推送分支并等待 CI

```bash
git push -u origin feature/v4-enquiries
```

CI 对所有分支的 push 都会运行。通过条件：Backend Build & Tests、Frontend Build & Tests 和 E2E Tests 三个 Job 全部成功。

#### 10.5 合并到 develop

使用 `--no-ff` 合并，保留功能分支作为一个整体的合并记录。功能分支保留到发布完成之后再删除：

```bash
git switch develop
git pull --ff-only origin develop
git merge --no-ff feature/v4-enquiries -m "merge: v4 conversations into develop"
git push origin develop
```

通过条件：`develop` 上的 CI 再次全部成功。

#### 10.6 发布前检查线上的旧订单

`v3.4` 的下单流程会把车辆改为 `Sold`，所以线上如果还有 `Pending` 的订单，它对应的车辆是 `Sold`：新的流程把这样的订单当作未关闭的对话，卖家无法确认成交，车辆也不会重新公开。迁移不处理已有的行，所以发布前先在线上数据库里运行两条只读查询：

```sql
SELECT Status, COUNT(*) AS Total FROM Orders GROUP BY Status;
```

```sql
SELECT o.Id, o.CarId, c.Status AS CarStatus, o.BuyerId, o.CreatedAt
FROM Orders o JOIN Cars c ON c.Id = o.CarId
WHERE o.Status = 'Pending' AND c.Status <> 'Published';
```

第二条查询只找车辆不是 `Published` 的 `Pending` 订单。通过条件：它没有返回任何行。如果有，先把这些车辆的状态从 `Sold` 恢复为 `Published`，让订单作为未关闭的对话保留；修改时带上保护条件，只改状态是 `Sold` 并且仍有 `Pending` 订单的那辆车。处理完成后重新运行第二条查询，确认没有行，再继续发布。直接修改数据库不会清理公开车辆列表的缓存，列表要等缓存过期后才会显示这些车辆。

#### 10.7 通过发布 PR 部署

在 GitHub 上创建 `develop → main` 的 Pull Request。

通过条件：PR 的 Validate Release Source、Backend Build & Tests、Frontend Build & Tests 和 E2E Tests 全部成功后，使用 **Create a merge commit** 合并。`main` 的 CI 成功后，CD 的三个 Job 依次执行：Build Frontend Artifact 和 Build Backend Image 基于同一个提交构建；Deploy Production 先用镜像的 Digest 更新 API，再把前端发布到 Azure Static Web Apps。API 启动时会执行迁移（`MigrateAsync`），所以 `Messages` 表和新的索引在这一步被创建。CD 最后的 Production Smoke Test 检查公开车辆接口、前端入口和 `release.json`，三者都必须成功。

#### 10.8 生产验收

自动的 Smoke Test 只检查公开接口和入口。这一阶段改动的页面和接口，还需要人工验收。验收只做读取和浏览，不在生产环境创建对话、消息或订单；对话的完整流程已经由 CI 里的端到端测试在独立的数据库里验证过。用一个普通账号登录检查前面的项目，管理员看板用 Admin 账号检查：

| 验收项 | 通过条件 |
| --- | --- |
| 发布一致性 | 前端 `release.json`、后端 Image 和 CD Run 对应同一个 Release SHA |
| 迁移 | 浏览器网络面板里，`GET /orders/unread-count` 和 `GET /orders/my-conversations` 返回 200：它们读取 `Messages` 表，说明迁移已经应用 |
| 顶栏 | 顶栏出现 Messages 图标；点开显示 "No messages yet" 或已有的对话 |
| 收件箱 | `/messages` 可以打开，All、Buying、Selling 三个筛选可以切换 |
| 车辆页 | 在一辆别人发布的在售车辆上，按钮是 "Contact seller"；只查看，不发送消息 |
| 成交记录 | My Purchases 和 My Sales 仍然显示已有的已完成交易 |
| 管理员看板 | 统计卡片显示 "Sales this month" 和 "Sales value this month"，图表正常 |
| 手机宽度 | 顶栏的 Messages 图标直接进入 `/messages`，没有浮层 |

任何一项未通过，都保留当前 Revision 和日志进行定位，不继续后面的步骤。

#### 10.9 同步回 develop 并清理分支

生产验收全部通过后，把 `main` 上的发布提交快进同步回 `develop`，`develop` 作为长期分支保留：

```bash
git switch main
git pull --ff-only origin main
git switch develop
git pull --ff-only origin develop
git merge --ff-only main
git push origin develop
```

通过条件：本地与远程的 `main`、`develop` 指向同一个提交。确认后删除功能分支：

```bash
git branch -d feature/v4-enquiries
git push origin --delete feature/v4-enquiries
```

## Step 80 · 车源生命周期：修改、撤回与在别处售出

### 这一步做什么

车辆发布之后，卖家几乎没有可做的事。阅读 `CarService` 可以确认：修改、删除和四个图片操作都要求车辆是 `Draft`。一辆 `Published` 的车辆要离开公开列表，只有两条途径：卖家在某个对话里确认成交（Step 77），或者 Admin 删除它。实际卖车时经常遇到的三种情况都没有办法处理：

1. **要降价、改描述或补照片。** 已发布的车辆不能修改。
2. **暂时不想卖了。** 车辆撤不下来，买家仍然可以发起对话。
3. **车在平台以外卖掉了。** 确认成交需要一个对话里的买家，没有买家就无法把车辆记为已售。

这一步不增加车辆状态，只改变各状态下允许的操作：

| 动作 | 执行者 | 车辆状态 | 这辆车未关闭的对话 |
| --- | --- | --- | --- |
| 修改内容和图片 | 卖家 | `Draft`、`Published` 可以修改，状态不变 | 不变 |
| 撤回 | 卖家 | `Published` → `Draft` | 全部关闭 |
| 在别处售出 | 卖家 | `Published` → `Sold` | 全部关闭 |
| 删除 | 卖家 | 仍然只能删除 `Draft` | 不变 |

状态值和表结构都不变，所以没有迁移。这一步只修改后端和测试。

### 1. 切出功能分支

Step 79 的内容发布之后，`main` 和 `develop` 指向同一个提交 `dcbe930`（发布 PR 的合并提交）。在 `develop` 上以它为起点切出功能分支：

```bash
git switch -c feature/v4-listing-lifecycle
```

### 2. 已发布车辆可以直接修改

#### 2.1 哪些状态可以修改

已发布车辆修改后仍然是 `Published`，不重新审核。如果要重新审核，车辆就得回到 `PendingReview`，在审核通过前从公开列表消失，降一次价就要下架一次。

其他状态仍然不能修改：`PendingReview` 的车辆正在审核，Admin 看到的内容要和最终上架的一致；`Sold` 和 `Deleted` 的车辆已经结束，没有修改的意义。

允许修改的状态原来分别写在每个方法里，现在集中到一个方法：

```csharp
private static void EnsureSellerCanEdit(Car car)
{
    if (car.Status is not (CarStatus.Draft or CarStatus.Published))
        throw new CarStatusException(car.Id, car.Status, CarStatus.Draft);
}
```

`is not (A or B)` 是 C# 的模式匹配写法，意思是"既不是 A，也不是 B"。`UpdateAsync` 和四个图片操作（单张上传、批量上传、删除、排序）都先做所有权检查，再调用这个方法。卖家的 `DeleteAsync` 仍然只接受 `Draft`：已发布的车辆要先撤回成草稿才能删除。

#### 2.2 清理公开列表缓存

公开车辆列表有缓存，缓存键都以 `cars:published:` 开头。草稿不在列表里，修改草稿不影响缓存；已发布车辆的标题、价格和封面图会显示在列表里，修改后要清掉缓存，否则列表在缓存过期前还是旧内容。

```csharp
private async Task ClearPublishedCacheAsync(Car car, CancellationToken cancellationToken)
{
    if (car.Status == CarStatus.Published)
        await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
}
```

修改内容和四个图片操作都在写入数据库之后调用它。图片操作也要清，是因为列表显示的封面图就是排序第一的那张图片。

#### 2.3 并发冲突返回 409

车辆行带 `RowVersion`（Step 62）：EF Core 保存时要求版本号和读取时一致，这一行已经被别的操作改过时，保存抛出 `DbUpdateConcurrencyException`。审核和确认成交都捕获了它并返回 409；卖家的提交、修改和删除没有捕获，全局异常处理只认识 `AppException`，会把它当作未知错误返回 500。

原来只有草稿能修改，草稿很少同时被两个操作写入。已发布的车辆不同，例如卖家在一个页面改价格，同时在另一个页面确认成交。所以卖家对车辆行的写入统一经过一个方法：

```csharp
private async Task<Car> SaveCarAsync(Car car, CancellationToken cancellationToken)
{
    try
    {
        return await _carRepository.UpdateAsync(car, cancellationToken);
    }
    catch (DbUpdateConcurrencyException)
    {
        _logger.LogWarning("Concurrency conflict when saving car {CarId}", car.Id);
        throw new ConcurrencyException();
    }
}
```

这个检查比较的是服务层本次请求读到的版本，处理的是两个请求同时写同一辆车。编辑请求不带 `RowVersion`，所以用户打开表单之后、提交之前发生的修改不在检查范围内。图片操作只写 `CarImages` 表，不更新车辆行，也不受它约束。

### 3. 未关闭的对话显示当前价格

订单的 `Price` 在发起对话时复制车辆挂牌价，确认成交时重新取车辆当前的挂牌价（Step 77）。卖家能修改已发布车辆的价格以后，未关闭的对话仍然显示旧价格：卖家在对话页看到旧数字点确认成交，记录下来的却是新价格。

规则是：`Pending` 的对话显示车辆当前的挂牌价；`Completed` 和 `Cancelled` 的对话已经结束，显示订单里保存的价格。数据库里的 `Price` 不变，只改响应的映射：

```csharp
Price = order.Status == OrderStatus.Pending && order.Car != null ? order.Car.Price : order.Price,
```

单个对话的查询用 `Include` 加载整辆车，能直接取到价格。列表查询不同：`ProjectPageAsync`（Step 78）只读取投影里列出的列，没有列出的属性保持默认值，`decimal` 的默认值是 0。车辆价格原来不在投影里，只改映射的话，列表接口里未关闭对话的价格会变成 0。所以投影加上这一列：

```csharp
Car = new Car
{
    Id = o.Car.Id,
    Title = o.Car.Title,
    Brand = o.Car.Brand,
    Year = o.Car.Year,
    Price = o.Car.Price, // 未结束的对话显示它
    // ……
}
```

响应字段名仍是 `price`，前端不需要修改。

### 4. 撤回与在别处售出

#### 4.1 两个动作的区别

撤回把车辆改回 `Draft`，之后可以修改、删除，或者重新提交审核。在别处售出把车辆改为 `Sold`。它和确认成交的区别在于没有买家：不会有任何对话变成 `Completed`，而评价只能由 `Completed` 订单的买家提交（Step 76），所以这样售出的车辆不产生评价。

两个动作之后车辆都不再出售，仍然开着的对话会让买家以为还能买到，确认成交也会因为车辆不是 `Published` 而被拒绝。所以两个动作都要关闭这辆车所有 `Pending` 的对话。

#### 4.2 两个动作共用一个方法

两个动作只有三处不同：车辆的新状态、通知类型和通知文字。公开方法只负责给出这三项，检查和写入在同一个私有方法里：

```csharp
public Task<CarResponse> WithdrawAsync(int carId, int currentUserId,
    CancellationToken cancellationToken = default)
{
    return EndPublishedListingAsync(carId, currentUserId, CarStatus.Draft,
        NotificationTypes.ListingWithdrawn, "has been withdrawn by the seller", cancellationToken);
}

public Task<CarResponse> MarkSoldElsewhereAsync(int carId, int currentUserId,
    CancellationToken cancellationToken = default)
{
    return EndPublishedListingAsync(carId, currentUserId, CarStatus.Sold,
        NotificationTypes.ConversationClosed, "has been sold", cancellationToken);
}
```

`EndPublishedListingAsync` 先确认车辆存在、调用者是车主、车辆是 `Published`，然后修改车辆和对话：

```csharp
var now = DateTime.UtcNow;
car.Status = newStatus;
car.UpdatedAt = now;

var openConversations = await _orderRepository.GetOpenByCarAsync(car.Id, cancellationToken);
foreach (var conversation in openConversations)
{
    conversation.Status = OrderStatus.Cancelled;
    conversation.UpdatedAt = now;
}

var updated = await SaveCarAsync(car, cancellationToken);
```

#### 4.3 一次保存写入车辆和对话

车辆和对话必须一起改变：只改了车辆，买家会留在一个无法成交的对话里；只关了对话，车辆还在出售。

上面的代码只调用了保存车辆的方法。对话能一起写入，是因为 EF Core 的变更跟踪：`GetOpenByCarAsync` 没有加 `AsNoTracking`，读出来的订单由 `DbContext` 跟踪；两个仓储在一次请求里拿到的是同一个 `DbContext` 实例。`EfCarRepository.UpdateAsync` 调用 `SaveChangesAsync` 时，写入的是这个实例跟踪到的全部变化，并放在同一个事务里。车辆的版本号冲突时整次保存回滚，对话保持原样。

保存成功之后才清公开列表缓存、给对话被关闭的买家发通知：保存失败时什么都没有改变，不应该发出通知。`CarService` 为此新增了 `IOrderRepository` 和 `INotificationService` 两个依赖，它们都已经注册在依赖注入容器里。

#### 4.4 接口和通知

`CarsController` 增加两个接口，从登录身份取用户 Id，并使用写操作的限流策略：

| 接口 | 成功返回 | 主要失败情况 |
| --- | --- | --- |
| `POST /cars/{id}/withdraw` | 200，修改后的车辆 | 403 不是车主；404 车辆不存在；409 车辆不是 `Published` 或并发冲突 |
| `POST /cars/{id}/sold-elsewhere` | 200，修改后的车辆 | 同上 |

通知只发给对话在这次操作中被关闭的买家，`relatedId` 是对话的 Id：

| 动作 | 通知类型 | 文字 |
| --- | --- | --- |
| 撤回 | `ListingWithdrawn`（新增） | "…" has been withdrawn by the seller. The conversation is closed. |
| 在别处售出 | `ConversationClosed` | "…" has been sold. The conversation is closed. |

### 5. 测试与验证

#### 5.1 单元测试：业务规则

`CarServiceTests` 用内存里的假仓储、假缓存和假通知服务：

| 场景 | 验证的行为 |
| --- | --- |
| 车主修改已发布车辆 | 状态仍是 `Published`，价格已更新，公开列表缓存已清理 |
| 保存时版本号冲突 | 抛出 `ConcurrencyException` |
| 撤回 | 车辆变 `Draft`，未关闭的对话变 `Cancelled`，只有这位买家收到 `ListingWithdrawn`，缓存已清理 |
| 在别处售出 | 车辆变 `Sold`，对话是 `Cancelled` 而不是 `Completed`，买家收到 `ConversationClosed` |
| 撤回不是 `Published` 的车辆 | `Draft`、`PendingReview`、`Sold` 都抛出 `CarStatusException` |
| 不是车主 | 抛出 `ForbiddenException` |
| 调整已发布车辆的图片顺序 | 可以保存，缓存已清理 |

`OrderServiceTests` 增加一项：车价从 26000 改为 24000 之后，`Pending` 的对话返回 24000，`Cancelled` 的对话返回 26000。

#### 5.2 集成测试：真实 SQL Server

假仓储没有 `DbContext`，验证不了车辆和对话是否在一次保存里写入，也执行不到列表查询的投影。`SellerLifecycle_EditThenWithdrawPublishedCar_ShouldCloseOpenConversation` 沿 HTTP 接口走一遍：

1. 卖家发车并通过审核，买家发起对话；
2. 卖家把价格从 15000 改为 14000，返回 200；
3. 买家的对话列表里价格是 14000；
4. 卖家撤回车辆，返回 200；
5. 买家读到的对话是 `Cancelled`、车辆状态是 `Draft`，继续发消息返回 409；
6. 未登录访问这辆车返回 404。

#### 5.3 验证结果

启动 Docker 后运行 `dotnet test UUcars.Tests/UUcars.Tests.csproj`：全部测试通过。

### 6. 提交到功能分支

测试通过后提交。项目的提交规范要求一个提交只描述一个完整的改动：实现和验证它的测试是同一个改动，放在一个提交里；设计文档里补充的对话价格规则单独提交。

```bash
git add UUcars.API UUcars.Tests
git commit -m "feat(cars): let sellers edit, withdraw and mark published listings sold"
```

```bash
git add docs/design/v4.md
git commit -m "docs: show the current price in open conversations"
```

| 提交 | 提交信息 | 内容 |
| --- | --- | --- |
| `d5ff001` | `feat(cars): let sellers edit, withdraw and mark published listings sold` | 生命周期规则、两个新接口、对话价格和测试 |
| `9639514` | `docs: show the current price in open conversations` | 设计文档里的对话价格规则 |

这一步的学习笔记最后单独提交：

```bash
git add docs/learning/steps_v4.md
git commit -m "docs: add the Step 80 notes"
```

通过条件：`git status --short` 没有输出。

## Step 81 · Admin 下架车辆、带原因的拒绝与按状态查看

### 这一步做什么

卖家现在可以修改和撤回自己的车源（Step 80），Admin 能做的仍然只有审核和删除。阅读 `AdminCarService` 和 `AdminController` 可以确认四个问题：

1. **发现已发布车辆的信息有问题时只能删除。** 删除后卖家无法修改再提交，也收不到任何通知。
2. **拒绝审核没有原因。** 卖家只收到一句固定的 "was not approved. Please review and resubmit."，不知道要改什么。
3. **看不到待审核以外的车辆。** Admin 的车辆列表只有 `GET /admin/cars/pending`。
4. **删除车辆不处理对话。** 被删除车辆上的对话仍然是 `Pending`。

这一步之后，三个让车辆离开当前状态的 Admin 操作分别是：

| 操作 | 车辆状态 | 原因 | 卖家通知 | 未关闭的对话 |
| --- | --- | --- | --- | --- |
| 拒绝审核 | `PendingReview` → `Draft` | 必填 | 带原因 | 不处理 |
| 下架 | `Published` → `Draft` | 必填 | 带原因 | 全部关闭，通知买家 |
| 删除 | 任何状态 → `Deleted` | 不需要 | 不发送 | 全部关闭，通知买家 |

车辆状态不增加，原因也不在车辆表里新增列，所以没有迁移。这一步只修改后端和测试。开发继续在 `feature/v4-listing-lifecycle` 分支上进行，起点是 `57455bb`。

### 1. 关闭对话的规则由两个服务共用

卖家撤回车辆时，关闭对话的代码写在 `CarService` 的私有方法里（Step 80）。下架和删除由 `AdminCarService` 执行，需要同一条规则。复制一份意味着以后要同时维护两处，所以这部分移到一个单独的类 `ListingConversationCloser`：

```csharp
// 只修改状态，不保存：这些订单由 DbContext 跟踪，调用方保存车辆时一起写入
public async Task<List<Order>> CloseAsync(int carId, CancellationToken cancellationToken = default)
{
    var now = DateTime.UtcNow;
    var openConversations = await _orderRepository.GetOpenByCarAsync(carId, cancellationToken);
    foreach (var conversation in openConversations)
    {
        conversation.Status = OrderStatus.Cancelled;
        conversation.UpdatedAt = now;
    }

    return openConversations;
}
```

另一个方法 `NotifyBuyersAsync` 给这些对话的买家发通知。分成两个方法，是因为两件事发生在保存的两边：对话状态要在保存车辆之前改好，才能在同一次 `SaveChangesAsync` 里一起写入；通知要在保存成功之后才发。返回值把被关闭的对话从第一步带到第二步。

`CarService` 和 `AdminCarService` 都依赖这个类，`CarService` 不再直接依赖订单仓储和通知服务。它在 `Program.cs` 里注册为 Scoped。同一个请求里，订单仓储和车辆仓储拿到的是同一个 `DbContext`，所以保存车辆时仍然会把改过的对话一起写入。

### 2. 拒绝和下架必须给出原因

#### 2.1 原因的长度上限

两个接口使用同一个请求类型：

```csharp
public class AdminReasonRequest
{
    // 通知内容列最长 300：车辆标题最多 100 个字符，原因限制在 150 以内才放得下
    public const int ReasonMaxLength = 150;

    [Required(ErrorMessage = "Reason is required.")]
    [MaxLength(ReasonMaxLength, ErrorMessage = "Reason must not exceed 150 characters.")]
    public string Reason { get; set; } = string.Empty;
}
```

原因会拼进给卖家的通知。通知的 `Message` 列最长 300 个字符，超过时数据库拒绝写入；固定文字加上最长 100 个字符的车辆标题之后，150 个字符的原因仍然放得下。

`[Required]` 对字符串的判断是去掉首尾空白后不能为空，所以只填空格也会返回 400。控制器带有 `[ApiController]`，校验失败时请求不会进入服务层。服务层再用 `Trim()` 去掉首尾空白。

#### 2.2 原因写进通知和审计日志

`RejectAsync` 多接收一个 `reason` 参数，通知文字改为：

```csharp
$"Your car listing \"{car.Title}\" was not approved: {reason}",
```

审计日志的 `Detail` 列记录 `Reason: …`。原因不存进车辆表：卖家通过通知得知，事后追查看审计日志。

拒绝接口原来没有请求体，现在请求体是必填的。这是对接口契约的破坏性变更：前端的 `adminApi.reject` 目前不带请求体，这样的请求会被拒绝。后端和前端需要一起发布。

### 3. 下架已发布车辆

下架把车辆改回 `Draft` 而不是 `Deleted`：卖家可以按原因修改，再重新提交审核。

```csharp
if (car.Status != CarStatus.Published)
    throw new CarStatusException(car.Id, car.Status, CarStatus.Published);

car.Status = CarStatus.Draft;
car.UpdatedAt = DateTime.UtcNow;

// 车辆和对话在同一次保存里写入
var closedConversations = await _conversationCloser.CloseAsync(car.Id, cancellationToken);
var updated = await SaveCarAsync(car, cancellationToken);

await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);
```

保存成功之后，卖家和买家收到不同的内容：

| 接收人 | 通知类型 | `relatedId` | 内容 |
| --- | --- | --- | --- |
| 卖家 | `ListingTakenDown`（新增） | 车辆 Id | 车辆已下架，附原因 |
| 对话被关闭的买家 | `ConversationClosed` | 对话 Id | 车辆不再出售，对话已关闭 |

下架原因是平台对卖家的说明，买家只需要知道对话关闭了。最后写一条 `CarTakenDown` 审计日志。

### 4. 删除车辆也关闭对话

`AdminDeleteAsync` 原来只修改车辆状态。现在它和下架一样，先用 `CloseAsync` 改好对话，再和车辆一起保存，之后通知买家。

删除原来直接调用仓储的 `UpdateAsync`，版本号冲突时没有处理。下架和删除现在都经过 `AdminCarService` 里的 `SaveCarAsync`，冲突时返回 409，和卖家侧的处理一致（Step 80）。

### 5. 按状态查看车辆

下架之前要能找到车辆。新接口复用待审核列表已经在用的仓储查询 `GetPagedAsync`，状态由参数决定，分页、筛选和排序随之可用：

```csharp
[HttpGet("cars")]
public async Task<IActionResult> GetCars(
    [FromQuery] CarStatus? status,
    [FromQuery] CarQueryRequest query,
    CancellationToken cancellationToken)
{
    var result = await _adminCarService.GetCarsByStatusAsync(
        status ?? CarStatus.Published, query, cancellationToken);
    return Ok(ApiResponse<PagedResponse<CarResponse>>.Ok(result));
}
```

不传 `status` 时返回已发布的车辆。这个列表不缓存，Admin 据此做操作，需要看到当前的数据。

这一步新增和改动的接口都在 `AdminController` 上，控制器整体要求 Admin 角色：

| 接口 | 成功返回 | 主要失败情况 |
| --- | --- | --- |
| `GET /admin/cars?status=` | 200，分页的车辆 | 403 不是 Admin |
| `POST /admin/cars/{id}/take-down` | 200 | 400 原因无效；403；404；409 车辆不是 `Published` 或并发冲突 |
| `POST /admin/cars/{id}/reject` | 200 | 400 原因无效；403；404；409 车辆不是 `PendingReview` 或并发冲突 |
| `DELETE /admin/cars/{id}` | 204 | 403；404；409 车辆已删除或并发冲突 |

### 6. 测试与验证

#### 6.1 单元测试：业务规则

`AdminCarServiceTests` 增加和修改的场景：

| 场景 | 验证的行为 |
| --- | --- |
| 下架已发布车辆 | 车辆变 `Draft`，对话关闭，缓存清理；卖家通知带去掉首尾空白的原因，买家通知里没有原因 |
| 下架不是 `Published` 的车辆 | `Draft`、`PendingReview`、`Sold` 都抛出 `CarStatusException` |
| 保存时版本号冲突 | 抛出 `ConcurrencyException` |
| 删除有未关闭对话的车辆 | 对话关闭，买家收到通知 |
| 拒绝审核 | 卖家通知里包含原因 |

`CarServiceTests` 改为用假仓储和假通知服务构造 `ListingConversationCloser`，撤回和在别处售出的场景不变。

#### 6.2 集成测试：真实 SQL Server

有三件事单元测试验证不到：通知列的长度限制、角色授权，以及审计日志（单元测试里没有当前登录用户，不会写审计）。`AdminLifecycle_RejectThenTakeDown_ShouldRequireReasonAndCloseConversation` 用最长的标题和原因走一遍：

1. Admin 用空白原因拒绝返回 400，带原因拒绝返回 200；
2. 卖家重新提交，Admin 审核通过，买家发起对话；
3. 买家调用下架接口返回 403；
4. Admin 按 `Published` 查到这辆车，然后下架；
5. 数据库里车辆是 `Draft`，对话是 `Cancelled`，卖家通知和 `CarTakenDown` 审计日志都带原因。

#### 6.3 验证结果

启动 Docker 后运行 `dotnet test UUcars.Tests/UUcars.Tests.csproj`：全部测试通过。

### 7. 提交到功能分支

实现和测试是一个改动，放在一个提交里；设计文档里补充的原因长度单独提交。

```bash
git add UUcars.API UUcars.Tests
git commit -m "feat(admin): take down listings and require a reason for rejection"
```

```bash
git add docs/design/v4.md
git commit -m "docs: limit the admin reason to 150 characters"
```

| 提交 | 提交信息 | 内容 |
| --- | --- | --- |
| `1be923c` | `feat(admin): take down listings and require a reason for rejection` | 下架、原因、按状态查看、删除时关闭对话、共用的关闭对话类和测试 |
| `29c793e` | `docs: limit the admin reason to 150 characters` | 设计文档里的原因长度上限 |

这一步的学习笔记最后单独提交：

```bash
git add docs/learning/steps_v4.md
git commit -m "docs: add the Step 81 notes"
```

通过条件：`git status --short` 没有输出。

## Step 82 · 车源生命周期的界面

### 这一步做什么

修改已发布车辆、撤回、在别处售出（Step 80）和 Admin 下架（Step 81）在接口上已经可用，页面上还做不到：

1. 车主看已发布的车辆没有任何按钮，编辑页也拒绝打开它。
2. Admin 没有按状态查看和下架车辆的页面；拒绝接口要求原因之后，现有的 "Reject" 按钮点击会失败。
3. 撤回和下架的新通知，点击后跳到首页。
4. 撤回的车在收藏页显示成 "Draft"；未登录时的按钮还写着 "Sign in to purchase"。
5. 已售车辆上没有回到成交对话的入口。

这一步主要改前端。后端只为第 5 项增加一个返回字段。

### 1. 车主的操作按钮

车主能做什么由车辆状态决定，卡片（My Listings）和车辆详情页要保持一致，所以做成一个组件 `ListingActions`，两处共用：

| 车辆状态 | 按钮 |
| --- | --- |
| `Draft` | Edit、Submit for Review（卡片上写 Submit）、Delete |
| `Published` | Edit、Withdraw、Mark sold |
| `Sold`（在本站成交） | View conversation |
| `PendingReview`、在别处售出的 `Sold` | 没有按钮 |

已售车辆没有 Edit 和 Delete：成交记录、评价和对话都指向它。

#### 1.1 哪些操作要确认

删除、撤回和标记售出要么无法撤销，要么会关闭买家的对话，点击后先弹出确认框，说明后果；提交审核直接执行。四个操作共用一个 mutation，用参数区分调用哪个接口：

```tsx
function runAction(action: ListingAction, carId: number) {
  switch (action) {
    case "submit":
      return carsApi.submit(carId);
    case "delete":
      return carsApi.delete(carId);
    case "withdraw":
      return carsApi.withdraw(carId);
    case "sold":
      return carsApi.markSoldElsewhere(carId);
  }
}
```

#### 1.2 操作之后刷新哪些数据

车辆状态一变，我的车辆、车辆详情、公开列表和相关对话的缓存都过期了。`invalidateQueries` 把匹配的缓存标记为过期，默认还会立即重新请求页面上正在使用的查询。删除是个例外：在详情页删除草稿时，这辆车的详情查询仍在使用中，立即重新请求只会得到 404。所以删除时对车辆详情传 `refetchType: "none"`，只标记过期、不重新请求：

```tsx
for (const key of AFFECTED_QUERIES) {
  // 删掉的车再请求会得到 404：车辆详情只标记为过期，不立即重新请求
  const refetchType = action === "delete" && key === "car" ? "none" : "active";
  queryClient.invalidateQueries({ queryKey: [key], refetchType });
}
if (action === "delete") onDeleted?.();
```

详情页传入 `onDeleted`，删除后跳到 My Listings，并用 `replace` 替换当前历史记录，后退不会回到已经删除的车辆。卡片上删除后列表自己刷新，不需要跳转。

### 2. 编辑已发布车辆

编辑页原来只接受草稿。现在也接受 `Published`，并有三点区别：不显示 "Submit for Review"；页面上提示改动保存后买家立即可见；保存成功后离开编辑页。

```tsx
if (car?.status === "Published") {
  if (location.key !== "default") navigate(-1);
  else navigate("/profile/listings");
}
```

已发布的车保存就完成了，回到进入编辑页之前的页面。直接打开链接时没有站内的上一页，`location.key` 是 `"default"`，回到 My Listings。草稿保存后留在本页，因为还要传图片、提交审核。

保存后除了车辆详情，还要让公开列表、我的车辆和对话的缓存过期：未关闭的对话显示的是车辆当前价格（Step 80）。

放开已发布车辆之后，页面还要判断是不是车主。普通用户读别人的草稿会得到 404，原来"只接受草稿"顺带挡住了别人；已发布车辆的详情对所有人公开，任何登录用户打开 `/cars/{id}/edit` 都能读到数据。保存会被后端以 403 拒绝，但表单本来就不该出现：

```tsx
const blockedReason =
  car.sellerId !== userId
    ? "You can only edit your own listings."
    : car.status !== "Draft" && !isPublished
      ? `This car cannot be edited in its current status (${car.status}).`
      : null;
```

### 3. Admin 页面

#### 3.1 All Cars

`/admin/cars` 按状态列出车辆，状态放在地址的 `status` 参数里，刷新和分享链接后仍然停在同一个筛选上。已发布的车辆有 "Take down"，任何一辆都有 "Remove"；删除不可撤销，先弹确认框。

#### 3.2 原因输入框

拒绝和下架都要填原因，共用 `ReasonDialog`。表单沿用联系卖家对话框的做法（React Hook Form 加 Zod），校验规则和后端一致：

```tsx
const reasonSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, "Please give a reason")
    .max(REASON_MAX_LENGTH, `Reason must not exceed ${REASON_MAX_LENGTH} characters`),
});
```

前端校验只为了即时提示，长度限制仍由后端保证。请求失败时对话框和已写的原因保留。

### 4. 已售车辆回到成交对话

对话页的地址是订单 Id，而车辆接口只返回车辆本身的信息，页面不知道是哪个对话成交的。两个响应类型增加字段 `SaleConversationId`，只在车主读取自己的车时填写。

我的车辆列表在投影里带上已完成的订单：

```csharp
Orders = c.Orders
    .Where(o => o.Status == OrderStatus.Completed)
    .Select(o => new Order { Id = o.Id, Status = o.Status })
    .ToList()
```

车辆详情用**筛选的 `Include`**：`Include` 里可以带 `Where`，只把符合条件的关联行加载进导航属性，这里只取已完成的订单：

```csharp
.Include(c => c.Orders.Where(o => o.Status == OrderStatus.Completed))
```

字段的值由服务层填写：

```csharp
private static int? SaleConversationIdOf(Car car)
{
    return car.Orders.FirstOrDefault(o => o.Status == OrderStatus.Completed)?.Id;
}
```

只有我的车辆列表和车主本人的详情分支调用它。公开列表、收藏和 Admin 的接口走原来的映射，这个字段一直是 `null`：成交对话属于买卖双方。在别处售出的车没有已完成的订单，字段是 `null`，页面不显示按钮。

按钮复用 `useOpenConversation`（Step 79）：宽屏打开右下角小窗，窄屏进入对话页。确认成交后，对话页同时让车辆详情的缓存过期，详情页才能显示出按钮。

### 5. 买家一侧

#### 5.1 收藏页可以联系卖家

收藏的车是买家最可能联系卖家的车。详情页原来把"有没有未关闭的对话"的查询、联系卖家的对话框和按钮写在页面里，现在移到组件 `ContactSellerButton`，详情页和收藏页共用：

```tsx
const { data: openConversationId, isLoading } = useQuery({
  // key 里带用户 Id：结果是当前用户自己的对话，不能被换账号后的用户复用
  queryKey: ["open-conversation", userId, car.id],
  queryFn: () => ordersApi.getOpenConversationId(car.id),
  enabled: userId !== undefined,
});
```

收藏页只给在售、不是自己的车显示它，Admin 不显示。每张这样的卡片查询一次，一页最多十辆，请求量有限。

#### 5.2 通知、标签和文字

- `ListingWithdrawn` 发给买家，进入对话页；`ListingTakenDown` 发给卖家，和 `CarRejected` 一样进入编辑页。
- 收藏页里撤回、下架和删除的车对收藏的人没有区别，都显示 "Unavailable"；已售仍显示 "Sold"。
- 未登录时的按钮改为 "Sign in to contact seller"。

### 6. 测试与验证

#### 6.1 组件测试

| 组件或页面 | 验证的行为 |
| --- | --- |
| `ListingActions` | 撤回要先确认，取消时不调用接口；草稿提交不需要确认；删除确认后调用接口并通知父页面；已售车辆只有查看对话 |
| `AdminCarsPage` | 默认显示已发布车辆，草稿没有下架按钮；下架原因必填 |
| `AdminPendingPage` | 拒绝时把填写的原因发给接口 |
| `EditCarPage` | 已发布车辆没有提交按钮，保存后回到上一页；草稿保存后留在本页；已售车辆和别人的车辆不显示表单 |
| `MyFavoritesPage` | 只有在售车辆能联系卖家；聊过的显示 View conversation |

#### 6.2 后端和端到端测试

`CarServiceTests` 验证成交对话的 Id 只返回给车主、在别处售出时为 `null`。投影和筛选的 `Include` 要在真实数据库上验证，所以成交的集成测试增加断言：卖家的车辆列表和车辆详情返回成交的那个对话，而不是之前被关闭的对话。

端到端测试在"买家关闭对话"之后继续：买家重新发起对话，卖家登录后在 My Listings 撤回车辆，对话变为 `Cancelled`。场景接在已有测试里复用账号，是因为登录接口限制同一 IP 每分钟 20 次，整套测试共用这个额度。

#### 6.3 验证结果

后端运行 `dotnet test`，前端运行 `npm run lint`、`npm test -- --run`、`npm run build` 和 `npm run e2e`，全部通过。

### 7. 提交、合并与发布

#### 7.1 本步的提交

后端的新字段、界面、端到端场景和设计文档的调整分别提交：

```bash
git add UUcars.API UUcars.Tests
git commit -m "feat(cars): return the sale conversation to the listing owner"
git add uucars-web/src
git commit -m "feat(frontend): manage published listings and take them down with a reason"
git add uucars-web/e2e
git commit -m "test(e2e): cover withdrawing a listing with an open conversation"
git add docs/design/v4.md
git commit -m "docs: adjust the listing lifecycle display rules"
```

| 提交 | 提交信息 | 内容 |
| --- | --- | --- |
| `28c47fb` | `feat(cars): return the sale conversation to the listing owner` | 成交对话字段和测试 |
| `92674a8` | `feat(frontend): manage published listings and take them down with a reason` | 本步的全部界面和组件测试 |
| `e62f44e` | `test(e2e): cover withdrawing a listing with an open conversation` | 撤回关闭对话的端到端场景 |
| `f19affd` | `docs: adjust the listing lifecycle display rules` | 设计文档的生命周期显示规则 |

编辑页的车主判断单独提交：

```bash
git add uucars-web/src
git commit -m "fix(frontend): show the edit form only to the listing owner"
```

学习笔记单独提交，之后更新技术文档和 README 并单独提交：

```bash
git add docs/learning/steps_v4.md
git commit -m "docs: add the Step 82 notes"
git add docs/technical README.md
git commit -m "docs: describe the listing lifecycle"
```

通过条件：`git status --short` 没有输出。

#### 7.2 推送并合并到 develop

```bash
git push -u origin feature/v4-listing-lifecycle
```

通过条件：Backend Build & Tests、Frontend Build & Tests 和 E2E Tests 三个 Job 全部成功。

```bash
git switch develop
git pull --ff-only origin develop
git merge --no-ff feature/v4-listing-lifecycle -m "merge: v4 listing lifecycle into develop"
git push origin develop
```

通过条件：`develop` 上的 CI 全部成功。

#### 7.3 发布

在 GitHub 上创建 `develop → main` 的 Pull Request，标题 `Release: listing lifecycle`。这一阶段没有数据库迁移，发布前不需要处理线上数据。CD 先更新 API、再发布前端，两步之间旧前端的 "Reject" 请求不带原因，会失败；这个操作只有 Admin 使用。

通过条件：PR 的四项检查全部成功后用 **Create a merge commit** 合并，随后 CD 的三个 Job 和 Smoke Test 全部成功。

#### 7.4 生产验收

验收只做浏览，不在生产环境改变数据；确认框和原因框打开后选 Cancel。

| 验收项 | 通过条件 |
| --- | --- |
| 发布一致性 | 前端 `release.json` 和 CD Run 对应同一个 Release SHA |
| All Cars | Admin 打开页面，列表加载，按状态切换正常 |
| 原因输入框 | 有待审核车辆时，点 Reject 弹出原因框 |
| 车主按钮 | 自己的已发布车辆有 Edit、Withdraw、Mark sold；Withdraw 弹出确认框 |
| 已售车辆 | 在本站成交的车辆有 View conversation |
| 收藏页 | 在售车辆是 Remove 和 Contact seller |
| 未登录 | 车辆页按钮是 "Sign in to contact seller" |
| 手机宽度 | 卡片和详情页的按钮排在一行 |

#### 7.5 同步回 develop 并清理分支

```bash
git switch main
git pull --ff-only origin main
git switch develop
git pull --ff-only origin develop
git merge --ff-only main
git push origin develop
```

通过条件：本地与远程的 `main`、`develop` 指向同一个提交。确认后删除功能分支：

```bash
git branch -d feature/v4-listing-lifecycle
git push origin --delete feature/v4-listing-lifecycle
```
