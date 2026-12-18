using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using UUcars.API.Data;
using UUcars.API.DTOs.Requests;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services;
using UUcars.API.Services.Cache;
using UUcars.API.Services.Notifications;
using UUcars.Tests.Fakes;

namespace UUcars.Tests.Services;

// 订单表同时承担"对话"，这里的测试按对话的规则组织：
// 发起对话、买家关闭、卖家关闭、卖家确认成交，以及订单列表
public class OrderServiceTests
{
    // 每个测试用一个独立的 InMemory 数据库（通过唯一的数据库名区分）
    // 为什么要独立？InMemory 数据库是共享的，如果多个测试用同一个，
    // 一个测试插入的数据会影响另一个测试的结果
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
        INotificationService? notificationService = null,
        ICacheService? cache = null)
    {
        // 这些测试需要验证事务性保存，用真实的 EfOrderRepository + InMemory 数据库
        // 而不是 FakeOrderRepository——因为 OrderService 直接操作 _context 保存，
        // FakeOrderRepository._store 感知不到这个操作，GetByIdAsync 会返回 null
        var orderRepo = new EfOrderRepository(context);
        return new OrderService(
            cache ?? new FakeCacheService(),
            carRepo ?? new FakeCarRepository(),
            context,
            NullLogger<OrderService>.Instance,
            orderRepo,
            notificationService ?? new FakeNotificationService()
        );
    }

    // ===== 构造测试数据的小工具 =====

    private static User NewUser(int id, string username)
    {
        return new User
        {
            Id = id,
            Username = username,
            Email = $"{username}@test.com",
            PasswordHash = "hash",
            Role = UserRole.User,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };
    }

    private static Car NewCar(int id, int sellerId, CarStatus status, decimal price = 260000)
    {
        return new Car
        {
            Id = id,
            SellerId = sellerId,
            Price = price,
            Status = status,
            Title = "BMW 3 Series",
            Brand = "BMW",
            Model = "3 Series",
            Year = 2020,
            Mileage = 15000,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };
    }

    private static Order NewOrder(int id, int carId, int buyerId, int sellerId, OrderStatus status,
        decimal price = 260000)
    {
        return new Order
        {
            Id = id,
            CarId = carId,
            BuyerId = buyerId,
            SellerId = sellerId,
            Price = price,
            Status = status,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        };
    }

    // 把用户、车辆、订单放进 InMemory 数据库，并把车辆放进 FakeCarRepository
    // （EfOrderRepository.GetByIdAsync 用了 Include，数据库里必须有关联的用户和车辆）
    private static async Task<FakeCarRepository> ArrangeAsync(
        AppDbContext context,
        IEnumerable<User> users,
        IEnumerable<Car> cars,
        IEnumerable<Order>? orders = null)
    {
        var carRepo = new FakeCarRepository();
        var carList = cars.ToList();

        context.Users.AddRange(users);
        context.Cars.AddRange(carList);
        if (orders != null) context.Orders.AddRange(orders);
        await context.SaveChangesAsync();

        foreach (var car in carList) carRepo.Seed(car);
        return carRepo;
    }

    // ===== 发起对话 =====

    [Fact]
    public async Task CreateAsync_WithValidData_ShouldCreateConversationWithFirstMessageAndKeepCarPublished()
    {
        // Arrange
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)]);
        var cache = new FakeCacheService();
        var service = CreateService(context, carRepo, cache: cache);

        // Act：消息正文带首尾空白
        var result = await service.CreateAsync(
            2,
            new OrderCreateRequest { CarId = 1, Message = "  Is it still available?  " });

        // Assert：对话是 Pending，价格是挂牌价，第一条消息去掉了首尾空白
        Assert.Equal(OrderStatus.Pending.ToString(), result.Status);
        Assert.Equal(260000, result.Price);
        Assert.Equal(10, result.SellerId);
        Assert.Equal("buyer", result.BuyerUsername);
        Assert.Equal("seller", result.SellerUsername);
        Assert.Equal("Is it still available?", result.LastMessage);
        Assert.Equal(CarStatus.Published.ToString(), result.CarStatus);

        // 消息保存了，发送人是买家本人
        var message = await context.Messages.SingleAsync();
        Assert.Equal(result.Id, message.OrderId);
        Assert.Equal(2, message.SenderId);
        Assert.Equal("Is it still available?", message.Body);
        Assert.Null(message.ReadAt);

        // 车辆不受对话影响，缓存也不需要清理
        var car = await context.Cars.FindAsync(1);
        Assert.Equal(CarStatus.Published, car!.Status);
        Assert.Empty(cache.RemovedPrefixes);
    }

    [Theory]
    [InlineData(CarStatus.Draft)]
    [InlineData(CarStatus.PendingReview)]
    [InlineData(CarStatus.Sold)]
    [InlineData(CarStatus.Deleted)]
    public async Task CreateAsync_WhenCarNotPublished_ShouldThrowCarNotAvailableException(CarStatus status)
    {
        // Arrange：只有 Published 的车才能被对话
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, status)]);
        var service = CreateService(context, carRepo);

        // Act + Assert
        await Assert.ThrowsAsync<CarNotAvailableException>(() => service.CreateAsync(
            2,
            new OrderCreateRequest { CarId = 1, Message = "Hello" }));
    }

    [Fact]
    public async Task CreateAsync_WhenBuyerIsSeller_ShouldThrowCannotOrderOwnCarException()
    {
        // Arrange
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)]);
        var service = CreateService(context, carRepo);

        // Act + Assert：buyerId = 10，和 SellerId = 10 相同
        await Assert.ThrowsAsync<CannotOrderOwnCarException>(() =>
            service.CreateAsync(10, new OrderCreateRequest { CarId = 1, Message = "Hello" }));
    }

    [Fact]
    public async Task CreateAsync_WhenCarNotFound_ShouldThrowCarNotFoundException()
    {
        // Arrange：空 carRepo，模拟客户端传了一个不存在的 CarId
        var context = CreateDbContext();
        var service = CreateService(context, new FakeCarRepository());

        // Act + Assert
        await Assert.ThrowsAsync<CarNotFoundException>(() => service.CreateAsync(
            2,
            new OrderCreateRequest { CarId = 999, Message = "Hello" }));
    }

    [Fact]
    public async Task CreateAsync_WhenOpenConversationExists_ShouldThrowConversationAlreadyExistsException()
    {
        // Arrange：买家 2 对车辆 1 已经有一个 Pending 的对话
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context, carRepo);

        // Act + Assert
        await Assert.ThrowsAsync<ConversationAlreadyExistsException>(() => service.CreateAsync(
            2,
            new OrderCreateRequest { CarId = 1, Message = "Hello again" }));

        // 没有产生新的对话和消息
        Assert.Equal(1, await context.Orders.CountAsync());
        Assert.Equal(0, await context.Messages.CountAsync());
    }

    [Fact]
    public async Task CreateAsync_WhenPreviousConversationWasCancelled_ShouldAllowANewConversation()
    {
        // Arrange：买家关闭过之前的对话，现在重新发起对话
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Cancelled)]);
        var service = CreateService(context, carRepo);

        // Act
        var result = await service.CreateAsync(
            2,
            new OrderCreateRequest { CarId = 1, Message = "Hello again" });

        // Assert
        Assert.Equal(OrderStatus.Pending.ToString(), result.Status);
        Assert.Equal(2, await context.Orders.CountAsync());
    }

    [Fact]
    public async Task CreateAsync_WhenSuccessful_SendsNewOrderNotificationToSeller()
    {
        // Arrange
        var context = CreateDbContext();
        var fakeNotifications = new FakeNotificationService();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)]);
        var service = CreateService(context, carRepo, fakeNotifications);

        // Act
        var result = await service.CreateAsync(
            2,
            new OrderCreateRequest { CarId = 1, Message = "Hello" });

        // Assert：通知类型仍是 NewOrder，接收人是卖家
        var notification = Assert.Single(fakeNotifications.SentNotifications);
        Assert.Equal(10, notification.UserId);
        Assert.Equal(NotificationTypes.NewOrder, notification.Type);
        Assert.Equal(result.Id, notification.RelatedId);
    }

    // ===== 买家关闭对话（cancel 接口） =====

    [Fact]
    public async Task CancelAsync_WhenPendingAndBuyer_ShouldCancelConversationAndLeaveCarUnchanged()
    {
        // Arrange：对话期间车辆一直是 Published
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var cache = new FakeCacheService();
        var service = CreateService(context, carRepo, cache: cache);

        // Act
        var result = await service.CancelAsync(1, 2);

        // Assert：对话已关闭，车辆不受影响，不需要清缓存
        Assert.Equal(OrderStatus.Cancelled.ToString(), result.Status);
        var car = await context.Cars.FindAsync(1);
        Assert.Equal(CarStatus.Published, car!.Status);
        Assert.Empty(cache.RemovedPrefixes);
    }

    [Fact]
    public async Task CancelAsync_WhenNotBuyer_ShouldThrowForbiddenException()
    {
        // Arrange
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context, carRepo);

        // Act + Assert：currentUserId = 10（卖家），不是买家，不能用买家的 cancel；卖家要用 close
        await Assert.ThrowsAsync<ForbiddenException>(() => service.CancelAsync(1, 10));
    }

    [Fact]
    public async Task CancelAsync_WhenAlreadyCancelled_ShouldThrowOrderStatusException()
    {
        // Arrange
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Cancelled)]);
        var service = CreateService(context, carRepo);

        // Act + Assert：不能重复关闭
        await Assert.ThrowsAsync<OrderStatusException>(() => service.CancelAsync(1, 2));
    }

    [Fact]
    public async Task CancelAsync_WhenSuccessful_SendsOrderCancelledNotificationToSeller()
    {
        // Arrange
        var context = CreateDbContext();
        var fakeNotifications = new FakeNotificationService();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context, carRepo, fakeNotifications);

        // Act
        var result = await service.CancelAsync(1, 2);

        // Assert
        var notification = Assert.Single(fakeNotifications.SentNotifications);
        Assert.Equal(10, notification.UserId);
        Assert.Equal(NotificationTypes.OrderCancelled, notification.Type);
        Assert.Equal(result.Id, notification.RelatedId);
    }

    // ===== 卖家关闭对话 =====

    [Fact]
    public async Task CloseAsync_WhenSeller_ShouldCancelConversationNotifyBuyerAndLeaveCarUnchanged()
    {
        // Arrange
        var context = CreateDbContext();
        var fakeNotifications = new FakeNotificationService();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context, carRepo, fakeNotifications);

        // Act
        var result = await service.CloseAsync(1, 10);

        // Assert：对话关闭，车辆继续接受其他买家的对话，买家收到通知
        Assert.Equal(OrderStatus.Cancelled.ToString(), result.Status);
        var car = await context.Cars.FindAsync(1);
        Assert.Equal(CarStatus.Published, car!.Status);

        var notification = Assert.Single(fakeNotifications.SentNotifications);
        Assert.Equal(2, notification.UserId);
        Assert.Equal(NotificationTypes.ConversationClosed, notification.Type);
        Assert.Equal(1, notification.RelatedId);
    }

    [Fact]
    public async Task CloseAsync_WhenNotSeller_ShouldThrowForbiddenException()
    {
        // Arrange
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context, carRepo);

        // Act + Assert：买家不能用卖家的 close，只能用 cancel
        await Assert.ThrowsAsync<ForbiddenException>(() => service.CloseAsync(1, 2));
    }

    [Fact]
    public async Task CloseAsync_WhenNotPending_ShouldThrowOrderStatusException()
    {
        // Arrange
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Cancelled)]);
        var service = CreateService(context, carRepo);

        // Act + Assert
        await Assert.ThrowsAsync<OrderStatusException>(() => service.CloseAsync(1, 10));
    }

    // ===== 卖家确认成交 =====

    [Fact]
    public async Task CompleteAsync_ShouldSellCarCompleteChosenConversationAndCloseOthers()
    {
        // Arrange：车辆 1 的挂牌价已从 250000 改成 260000；
        // 买家 2 和 3 各有一个未关闭的对话，买家 4 的对话早已关闭；
        // 买家 3 还对另一辆车 2 有一个未关闭的对话
        var context = CreateDbContext();
        var fakeNotifications = new FakeNotificationService();
        var cache = new FakeCacheService();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer2"), NewUser(3, "buyer3"), NewUser(4, "buyer4"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published, 260000), NewCar(2, 10, CarStatus.Published)],
            [
                NewOrder(1, 1, 2, 10, OrderStatus.Pending, 250000),
                NewOrder(2, 1, 3, 10, OrderStatus.Pending, 250000),
                NewOrder(3, 1, 4, 10, OrderStatus.Cancelled, 250000),
                NewOrder(4, 2, 3, 10, OrderStatus.Pending)
            ]);
        var service = CreateService(context, carRepo, fakeNotifications, cache);

        // Act：卖家把车卖给买家 2
        var result = await service.CompleteAsync(1, 10);

        // Assert：返回值是被选中的对话
        Assert.Equal(OrderStatus.Completed.ToString(), result.Status);
        Assert.Equal(260000, result.Price);

        // 清掉缓存跟踪，下面的查询直接读取数据库里保存的结果
        context.ChangeTracker.Clear();

        var car = await context.Cars.FindAsync(1);
        Assert.Equal(CarStatus.Sold, car!.Status);

        var orders = await context.Orders.ToDictionaryAsync(o => o.Id);
        Assert.Equal(OrderStatus.Completed, orders[1].Status);
        Assert.Equal(260000, orders[1].Price); // 成交价是成交时的挂牌价
        Assert.Equal(OrderStatus.Cancelled, orders[2].Status); // 同一辆车的其他对话被关闭
        Assert.Equal(OrderStatus.Cancelled, orders[3].Status); // 早已关闭的保持原样
        Assert.Equal(OrderStatus.Pending, orders[4].Status); // 另一辆车的对话不受影响

        // 车辆从公开列表消失，缓存已清理
        Assert.Contains(CacheKeys.PublishedCarsPrefix, cache.RemovedPrefixes);

        // 被选中的买家收到成交通知，被关闭的买家收到关闭通知，早已关闭对话的买家不通知
        Assert.Equal(2, fakeNotifications.SentNotifications.Count);
        Assert.Contains(fakeNotifications.SentNotifications,
            n => n.UserId == 2 && n.Type == NotificationTypes.SaleConfirmed && n.RelatedId == 1);
        Assert.Contains(fakeNotifications.SentNotifications,
            n => n.UserId == 3 && n.Type == NotificationTypes.ConversationClosed && n.RelatedId == 2);
    }

    [Fact]
    public async Task CompleteAsync_WhenNotSeller_ShouldThrowForbiddenException()
    {
        // Arrange
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context, carRepo);

        // Act + Assert：买家不能给自己选成交
        await Assert.ThrowsAsync<ForbiddenException>(() => service.CompleteAsync(1, 2));
    }

    [Fact]
    public async Task CompleteAsync_WhenOrderNotFound_ShouldThrowOrderNotFoundException()
    {
        // Arrange
        var context = CreateDbContext();
        var service = CreateService(context);

        // Act + Assert
        await Assert.ThrowsAsync<OrderNotFoundException>(() => service.CompleteAsync(999, 10));
    }

    [Fact]
    public async Task CompleteAsync_WhenConversationNotPending_ShouldThrowOrderStatusException()
    {
        // Arrange：这条对话已经被关闭
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Cancelled)]);
        var service = CreateService(context, carRepo);

        // Act + Assert
        await Assert.ThrowsAsync<OrderStatusException>(() => service.CompleteAsync(1, 10));
    }

    [Theory]
    [InlineData(CarStatus.Draft)]
    [InlineData(CarStatus.Sold)]
    [InlineData(CarStatus.Deleted)]
    public async Task CompleteAsync_WhenCarNotPublished_ShouldThrowAndLeaveConversationPending(CarStatus carStatus)
    {
        // Arrange：车辆已被撤下、卖出或删除，对话还没来得及关闭
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [NewCar(1, 10, carStatus)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context, carRepo);

        // Act + Assert
        await Assert.ThrowsAsync<CarNotAvailableException>(() => service.CompleteAsync(1, 10));

        context.ChangeTracker.Clear();
        var order = await context.Orders.SingleAsync();
        Assert.Equal(OrderStatus.Pending, order.Status);
    }

    // ===== 订单列表的测试 =====

    [Fact]
    public async Task GetMyPurchasesAsync_ShouldReturnCoverImageReviewFlagAndLastMessage()
    {
        // Arrange：一辆有两张图片的车，买家对它有两笔已完成订单，其中一笔已评价；
        // 订单 1 有两条消息（卖家的回复是较新的一条），订单 2 没有消息
        var context = CreateDbContext();
        var now = DateTime.UtcNow;
        context.Users.AddRange(NewUser(2, "buyer"), NewUser(10, "seller"));
        context.Cars.Add(new Car
        {
            Id = 1, SellerId = 10, Price = 9500, Status = CarStatus.Sold,
            Title = "2015 Kia Cerato", Brand = "Kia", Model = "Cerato", Year = 2015, Mileage = 102000,
            CreatedAt = now, UpdatedAt = now,
            Images =
            [
                new CarImage { Id = 1, ImageUrl = "https://img.test/second.jpg", SortOrder = 1 },
                new CarImage { Id = 2, ImageUrl = "https://img.test/cover.jpg", SortOrder = 0 }
            ]
        });
        context.Orders.AddRange(
            new Order { Id = 1, CarId = 1, BuyerId = 2, SellerId = 10, Price = 9500, Status = OrderStatus.Completed, CreatedAt = now.AddDays(-2), UpdatedAt = now },
            new Order { Id = 2, CarId = 1, BuyerId = 2, SellerId = 10, Price = 9500, Status = OrderStatus.Completed, CreatedAt = now.AddDays(-1), UpdatedAt = now });
        context.Reviews.Add(new Review { Id = 1, OrderId = 1, ReviewerId = 2, RevieweeId = 10, Rating = 5, CreatedAt = now, UpdatedAt = now });
        context.Messages.AddRange(
            new Message { Id = 1, OrderId = 1, SenderId = 10, Body = "Reply from seller", CreatedAt = now.AddDays(-1) },
            new Message { Id = 2, OrderId = 1, SenderId = 2, Body = "First message", CreatedAt = now.AddDays(-2) });
        await context.SaveChangesAsync();

        var service = CreateService(context);

        // Act
        var result = await service.GetMyPurchasesAsync(2, new OrderQueryRequest { Page = 1, PageSize = 10 });

        // Assert：封面图取排序第一的图片；只有订单 1 标记为已评价
        Assert.Equal(2, result.Items.Count);
        Assert.All(result.Items, o => Assert.Equal("https://img.test/cover.jpg", o.CarCoverImageUrl));
        Assert.All(result.Items, o => Assert.Equal(CarStatus.Sold.ToString(), o.CarStatus));
        Assert.True(result.Items.Single(o => o.Id == 1).HasReview);
        Assert.False(result.Items.Single(o => o.Id == 2).HasReview);

        // 最新消息取每个订单里创建时间最晚的一条；没有消息的订单为 null
        var first = result.Items.Single(o => o.Id == 1);
        Assert.Equal("Reply from seller", first.LastMessage);
        Assert.NotNull(first.LastMessageAt);
        Assert.Equal(10, first.LastMessageSenderId); // 最新一条是卖家发的
        var second = result.Items.Single(o => o.Id == 2);
        Assert.Null(second.LastMessage);
        Assert.Null(second.LastMessageSenderId);
        Assert.Null(second.LastMessageAt);
    }

    [Fact]
    public async Task GetMyPurchasesAndSalesAsync_WithCompletedStatus_ShouldReturnOnlyCompletedOrders()
    {
        // Arrange：买家 2 对卖家 10 的三辆车有三个对话：未关闭、已成交、已关闭
        var context = CreateDbContext();
        await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(10, "seller")],
            [
                NewCar(1, 10, CarStatus.Published),
                NewCar(2, 10, CarStatus.Sold),
                NewCar(3, 10, CarStatus.Published)
            ],
            [
                NewOrder(1, 1, 2, 10, OrderStatus.Pending),
                NewOrder(2, 2, 2, 10, OrderStatus.Completed),
                NewOrder(3, 3, 2, 10, OrderStatus.Cancelled)
            ]);
        var service = CreateService(context);

        // Act：不传状态返回全部（和以前一致），传 Completed 只返回已成交的
        var allPurchases = await service.GetMyPurchasesAsync(2, new OrderQueryRequest());
        var completedPurchases = await service.GetMyPurchasesAsync(
            2, new OrderQueryRequest { Status = OrderStatus.Completed });
        var completedSales = await service.GetMySalesAsync(
            10, new OrderQueryRequest { Status = OrderStatus.Completed });

        // Assert
        Assert.Equal(3, allPurchases.TotalCount);
        Assert.Equal(2, Assert.Single(completedPurchases.Items).Id);
        Assert.Equal(1, completedPurchases.TotalCount);
        Assert.Equal(2, Assert.Single(completedSales.Items).Id);
    }

    [Fact]
    public async Task GetByIdAsync_ShouldShowCurrentCarPriceOnlyWhileConversationIsOpen()
    {
        // Arrange：两个对话开始时车价是 26000，之后卖家把车价改为 24000
        var context = CreateDbContext();
        var carRepo = await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(3, "other"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published, price: 24000)],
            [
                NewOrder(1, 1, 2, 10, OrderStatus.Pending, 26000),
                NewOrder(2, 1, 3, 10, OrderStatus.Cancelled, 26000)
            ]);
        var service = CreateService(context, carRepo);

        // Act
        var open = await service.GetByIdAsync(1, 2);
        var closed = await service.GetByIdAsync(2, 3);

        // Assert
        Assert.Equal(24000, open.Price);
        Assert.Equal(26000, closed.Price);
    }

    [Fact]
    public async Task GetMyConversationsAsync_ShouldFilterByRoleAndSortByLatestMessage()
    {
        // Arrange：用户 2 既是买家又是卖家
        //   订单 1：用户 2 买用户 10 的车 1，最新消息在 5 分钟前
        //   订单 2：用户 3 买用户 2 的车 2，最新消息在 1 分钟前
        //   订单 3：用户 2 买用户 10 的车 3，还没有消息，创建于 10 天前
        //   订单 4：用户 3 和用户 10 之间的对话，和用户 2 无关
        var context = CreateDbContext();
        var now = DateTime.UtcNow;
        await ArrangeAsync(
            context,
            [NewUser(2, "both"), NewUser(3, "other"), NewUser(10, "seller")],
            [
                NewCar(1, 10, CarStatus.Published), NewCar(2, 2, CarStatus.Published),
                NewCar(3, 10, CarStatus.Published), NewCar(4, 10, CarStatus.Published)
            ],
            [
                NewOrder(1, 1, 2, 10, OrderStatus.Pending),
                NewOrder(2, 2, 3, 2, OrderStatus.Pending),
                new Order
                {
                    Id = 3, CarId = 3, BuyerId = 2, SellerId = 10, Price = 260000, Status = OrderStatus.Pending,
                    CreatedAt = now.AddDays(-10), UpdatedAt = now.AddDays(-10)
                },
                NewOrder(4, 4, 3, 10, OrderStatus.Pending)
            ]);
        context.Messages.AddRange(
            new Message { Id = 1, OrderId = 1, SenderId = 2, Body = "m1", CreatedAt = now.AddMinutes(-5) },
            new Message { Id = 2, OrderId = 2, SenderId = 3, Body = "m2", CreatedAt = now.AddMinutes(-1) },
            new Message { Id = 3, OrderId = 4, SenderId = 3, Body = "m3", CreatedAt = now });
        await context.SaveChangesAsync();
        var service = CreateService(context);

        // Act
        var all = await service.GetMyConversationsAsync(2, new ConversationQueryRequest());
        var buying = await service.GetMyConversationsAsync(
            2, new ConversationQueryRequest { Role = ConversationRoles.Buying });
        var selling = await service.GetMyConversationsAsync(
            2, new ConversationQueryRequest { Role = ConversationRoles.Selling });

        // Assert：全部 = 买家的两个加卖家的一个，和用户 2 无关的订单 4 不出现；
        // 按最新消息的时间排序（订单 2 在 1 分钟前，订单 1 在 5 分钟前），没有消息的订单 3 排在最后
        Assert.Equal(new[] { 2, 1, 3 }, all.Items.Select(o => o.Id).ToArray());
        Assert.Equal(3, all.TotalCount);
        Assert.Equal(new[] { 1, 3 }, buying.Items.Select(o => o.Id).OrderBy(id => id).ToArray());
        Assert.Equal(2, Assert.Single(selling.Items).Id);

        // 每一行带上最新消息，没有消息的对话为 null
        Assert.Equal("m2", all.Items[0].LastMessage);
        Assert.Null(all.Items[2].LastMessage);
    }

    [Fact]
    public async Task GetMySalesAsync_ShouldReturnBuyerAndLastMessage()
    {
        // Arrange：卖家 10 收到买家 2 的一个对话
        var context = CreateDbContext();
        var now = DateTime.UtcNow;
        context.Users.AddRange(NewUser(2, "buyer"), NewUser(10, "seller"));
        context.Cars.Add(NewCar(1, 10, CarStatus.Published));
        context.Orders.Add(NewOrder(1, 1, 2, 10, OrderStatus.Pending));
        context.Messages.Add(new Message
            { Id = 1, OrderId = 1, SenderId = 2, Body = "Can I view it on Saturday?", CreatedAt = now });
        await context.SaveChangesAsync();

        var service = CreateService(context);

        // Act
        var result = await service.GetMySalesAsync(10, new OrderQueryRequest { Page = 1, PageSize = 10 });

        // Assert
        var item = Assert.Single(result.Items);
        Assert.Equal("buyer", item.BuyerUsername);
        Assert.Equal(OrderStatus.Pending.ToString(), item.Status);
        Assert.Equal(CarStatus.Published.ToString(), item.CarStatus);
        Assert.Equal("Can I view it on Saturday?", item.LastMessage);
    }

    [Fact]
    public async Task GetMyListsAsync_ShouldCountOnlyTheOtherPartysUnreadMessages()
    {
        // Arrange：对话 1 里有四条消息
        //   买家发的两条未读、一条已读，卖家发的一条未读
        // 所以卖家有 2 条未读（买家发的未读），买家有 1 条未读（卖家发的未读）
        var context = CreateDbContext();
        var now = DateTime.UtcNow;
        context.Users.AddRange(NewUser(2, "buyer"), NewUser(10, "seller"));
        context.Cars.Add(NewCar(1, 10, CarStatus.Published));
        context.Orders.Add(NewOrder(1, 1, 2, 10, OrderStatus.Pending));
        context.Messages.AddRange(
            new Message { Id = 1, OrderId = 1, SenderId = 2, Body = "m1", CreatedAt = now.AddMinutes(-4) },
            new Message { Id = 2, OrderId = 1, SenderId = 10, Body = "m2", CreatedAt = now.AddMinutes(-3) },
            new Message { Id = 3, OrderId = 1, SenderId = 2, Body = "m3", CreatedAt = now.AddMinutes(-2), ReadAt = now },
            new Message { Id = 4, OrderId = 1, SenderId = 2, Body = "m4", CreatedAt = now.AddMinutes(-1) });
        await context.SaveChangesAsync();

        var service = CreateService(context);
        var query = new OrderQueryRequest { Page = 1, PageSize = 10 };

        // Act
        var sales = await service.GetMySalesAsync(10, query);
        var purchases = await service.GetMyPurchasesAsync(2, query);

        // Assert
        Assert.Equal(2, Assert.Single(sales.Items).UnreadCount);
        Assert.Equal(1, Assert.Single(purchases.Items).UnreadCount);
    }

    [Fact]
    public async Task GetByIdAsync_AsParticipant_ShouldReturnConversationWithLastMessageAndUnreadCount()
    {
        // Arrange：买家的第一条消息还没有被卖家读过
        var context = CreateDbContext();
        var now = DateTime.UtcNow;
        context.Users.AddRange(NewUser(2, "buyer"), NewUser(10, "seller"));
        context.Cars.Add(NewCar(1, 10, CarStatus.Published));
        context.Orders.Add(NewOrder(1, 1, 2, 10, OrderStatus.Pending));
        context.Messages.Add(new Message
            { Id = 1, OrderId = 1, SenderId = 2, Body = "Is it still available?", CreatedAt = now });
        await context.SaveChangesAsync();

        var service = CreateService(context);

        // Act
        var asSeller = await service.GetByIdAsync(1, 10);
        var asBuyer = await service.GetByIdAsync(1, 2);

        // Assert：双方看到同一个对话；卖家有 1 条未读，买家没有（那是买家自己发的）
        Assert.Equal("buyer", asSeller.BuyerUsername);
        Assert.Equal("seller", asSeller.SellerUsername);
        Assert.Equal("Is it still available?", asSeller.LastMessage);
        Assert.Equal(1, asSeller.UnreadCount);
        Assert.Equal(0, asBuyer.UnreadCount);
    }

    [Fact]
    public async Task GetByIdAsync_WhenNotParticipant_ShouldThrowForbiddenException()
    {
        // Arrange：用户 3 既不是买家也不是卖家
        var context = CreateDbContext();
        await ArrangeAsync(
            context,
            [NewUser(2, "buyer"), NewUser(3, "stranger"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published)],
            [NewOrder(1, 1, 2, 10, OrderStatus.Pending)]);
        var service = CreateService(context);

        // Act + Assert
        await Assert.ThrowsAsync<ForbiddenException>(() => service.GetByIdAsync(1, 3));
    }

    [Fact]
    public async Task GetByIdAsync_WhenOrderNotFound_ShouldThrowOrderNotFoundException()
    {
        var context = CreateDbContext();
        var service = CreateService(context);

        await Assert.ThrowsAsync<OrderNotFoundException>(() => service.GetByIdAsync(999, 2));
    }

    [Fact]
    public async Task GetOpenConversationIdAsync_ShouldReturnOnlyMyOpenConversationOnThatCar()
    {
        // Arrange：车辆 1 上，买家 2 有一个未关闭的对话（Id 1），买家 3 的对话已关闭（Id 2）；
        // 车辆 2 上，买家 2 的对话已成交（Id 3）
        var context = CreateDbContext();
        await ArrangeAsync(
            context,
            [NewUser(2, "buyer2"), NewUser(3, "buyer3"), NewUser(10, "seller")],
            [NewCar(1, 10, CarStatus.Published), NewCar(2, 10, CarStatus.Sold)],
            [
                NewOrder(1, 1, 2, 10, OrderStatus.Pending),
                NewOrder(2, 1, 3, 10, OrderStatus.Cancelled),
                NewOrder(3, 2, 2, 10, OrderStatus.Completed)
            ]);
        var service = CreateService(context);

        // Act + Assert
        // 参数顺序：车辆 Id，买家 Id
        Assert.Equal(1, await service.GetOpenConversationIdAsync(1, 2)); // 我的未关闭对话
        Assert.Null(await service.GetOpenConversationIdAsync(1, 3)); // 已关闭的不算
        Assert.Null(await service.GetOpenConversationIdAsync(2, 2)); // 已成交的不算
        Assert.Null(await service.GetOpenConversationIdAsync(1, 10)); // 卖家自己没有
        Assert.Null(await service.GetOpenConversationIdAsync(999, 2)); // 车辆不存在也只是没有
    }

    [Fact]
    public async Task GetUnreadMessageCountAsync_ShouldCountUnreadMessagesAcrossAllMyConversations()
    {
        // Arrange：卖家 10 有两个对话
        //   对话 1（买家 2）：买家发了一条未读，卖家发了一条未读
        //   对话 2（买家 3）：买家 3 发了一条未读，另一条已读
        //   对话 3（买家 3 和卖家 4 之间）：和用户 2、10 都无关，有一条未读
        var context = CreateDbContext();
        var now = DateTime.UtcNow;
        await ArrangeAsync(
            context,
            [NewUser(2, "buyer2"), NewUser(3, "buyer3"), NewUser(4, "seller4"), NewUser(10, "seller")],
            [
                NewCar(1, 10, CarStatus.Published), NewCar(2, 10, CarStatus.Published),
                NewCar(3, 4, CarStatus.Published)
            ],
            [
                NewOrder(1, 1, 2, 10, OrderStatus.Pending),
                NewOrder(2, 2, 3, 10, OrderStatus.Pending),
                NewOrder(3, 3, 3, 4, OrderStatus.Pending)
            ]);
        context.Messages.AddRange(
            new Message { Id = 1, OrderId = 1, SenderId = 2, Body = "m1", CreatedAt = now.AddMinutes(-5) },
            new Message { Id = 2, OrderId = 1, SenderId = 10, Body = "m2", CreatedAt = now.AddMinutes(-4) },
            new Message { Id = 3, OrderId = 2, SenderId = 3, Body = "m3", CreatedAt = now.AddMinutes(-3) },
            new Message { Id = 4, OrderId = 2, SenderId = 3, Body = "m4", CreatedAt = now.AddMinutes(-2), ReadAt = now },
            new Message { Id = 5, OrderId = 3, SenderId = 3, Body = "m5", CreatedAt = now.AddMinutes(-1) });
        await context.SaveChangesAsync();
        var service = CreateService(context);

        // Act + Assert：卖家 10 有 2 条未读（m1、m3），买家 2 有 1 条（m2），买家 3 一条也没有
        Assert.Equal(2, await service.GetUnreadMessageCountAsync(10));
        Assert.Equal(1, await service.GetUnreadMessageCountAsync(2));
        Assert.Equal(0, await service.GetUnreadMessageCountAsync(3));
        // 卖家 4 在对话 3 里有 1 条未读，不受别的对话影响
        Assert.Equal(1, await service.GetUnreadMessageCountAsync(4));
    }
}
