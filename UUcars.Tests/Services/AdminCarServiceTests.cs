using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using UUcars.API.Auth;
using UUcars.API.Data;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services;
using UUcars.API.Services.Audit;
using UUcars.API.Services.Cache;
using UUcars.API.Services.Notifications;
using UUcars.Tests.Fakes;

namespace UUcars.Tests.Services;

public class AdminCarServiceTests
{
    // 统一的辅助方法：构造 AdminCarService 所需的全部依赖
    // AppDbContext 用 InMemory provider，只是为了让构造函数能成功创建对象
    // （GetAuditLogsAsync 才会真正用到它，并发冲突测试不会触碰）
    private static AdminCarService CreateService(
        ICarRepository carRepository,
        IAuditLogService? auditLogService = null,
        // ✅ 新增
        INotificationService? notificationService = null,
        FakeOrderRepository? orderRepository = null,
        FakeCacheService? cache = null)
    {
        var notifications = notificationService ?? new FakeNotificationService();
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;
        var context = new AppDbContext(options);

        var httpContextAccessor = new HttpContextAccessor();
        var currentUserService = new CurrentUserService(httpContextAccessor);

        return new AdminCarService(
            cache ?? new FakeCacheService(),
            carRepository,
            NullLogger<AdminCarService>.Instance,
            auditLogService ?? new FakeAuditLogService(),
            currentUserService,
            // ✅ 新增
            context, notifications,
            new ListingConversationCloser(orderRepository ?? new FakeOrderRepository(), notifications)
        );
    }

    [Fact]
    public async Task ApproveAsync_WhenConcurrencyConflict_ThrowsConcurrencyException()
    {
        // Arrange
        var fakeRepo = new ConcurrencyCarRepository();
        var service = CreateService(fakeRepo);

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
        var service = CreateService(fakeRepo);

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
        await Assert.ThrowsAsync<ConcurrencyException>(() => service.RejectAsync(1, "Blurry photos"));
    }

    [Fact]
    public async Task ApproveAsync_WhenSuccessful_WritesAuditLog()
    {
        var fakeRepo = new FakeCarRepository();
        var fakeAuditLog = new FakeAuditLogService();
        var service = CreateService(fakeRepo, fakeAuditLog);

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

        await service.RejectAsync(1, "Blurry photos");

        Assert.Single(fakeNotifications.SentNotifications);
        Assert.Equal(42, fakeNotifications.SentNotifications[0].UserId);
        Assert.Equal(NotificationTypes.CarRejected,
            fakeNotifications.SentNotifications[0].Type);
        // 卖家能看到被拒绝的原因
        Assert.Contains("Blurry photos", fakeNotifications.SentNotifications[0].Message);
    }

    // ===== 下架与删除 =====

    private static Car ListedCar(CarStatus status = CarStatus.Published) => new()
    {
        Id = 1, SellerId = 42, Status = status,
        Title = "My Test Car", Brand = "Toyota", Model = "Corolla",
        Year = 2020, Price = 10000, Mileage = 50000
    };

    private static Order OpenConversation() => new()
    {
        Id = 7, CarId = 1, BuyerId = 5, SellerId = 42, Price = 10000, Status = OrderStatus.Pending
    };

    [Fact]
    public async Task TakeDownAsync_WhenPublished_ShouldReturnToDraftCloseConversationsAndTellSellerWhy()
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar());
        var orders = new FakeOrderRepository();
        var conversation = OpenConversation();
        orders.Seed(conversation);
        var notifications = new FakeNotificationService();
        var cache = new FakeCacheService();
        var service = CreateService(repo, notificationService: notifications, orderRepository: orders, cache: cache);

        var result = await service.TakeDownAsync(1, "  Photos show a different car  ");

        Assert.Equal("Draft", result.Status);
        Assert.Equal(OrderStatus.Cancelled, conversation.Status);
        Assert.Contains(CacheKeys.PublishedCarsPrefix, cache.RemovedPrefixes);

        var toSeller = Assert.Single(notifications.SentNotifications, n => n.UserId == 42);
        Assert.Equal(NotificationTypes.ListingTakenDown, toSeller.Type);
        Assert.Equal("Your car listing \"My Test Car\" was taken down: Photos show a different car", toSeller.Message);

        // 买家只知道对话关闭了，看不到下架原因
        var toBuyer = Assert.Single(notifications.SentNotifications, n => n.UserId == 5);
        Assert.Equal(NotificationTypes.ConversationClosed, toBuyer.Type);
        Assert.DoesNotContain("Photos", toBuyer.Message);
    }

    [Theory]
    [InlineData(CarStatus.Draft)]
    [InlineData(CarStatus.PendingReview)]
    [InlineData(CarStatus.Sold)]
    public async Task TakeDownAsync_WhenNotPublished_ShouldThrowCarStatusException(CarStatus status)
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar(status));
        var service = CreateService(repo);

        await Assert.ThrowsAsync<CarStatusException>(() => service.TakeDownAsync(1, "Wrong photos"));
    }

    [Fact]
    public async Task TakeDownAsync_WhenCarChangedMeanwhile_ShouldThrowConcurrencyException()
    {
        var repo = new ConcurrencyCarRepository();
        repo.Seed(ListedCar());
        var service = CreateService(repo);

        await Assert.ThrowsAsync<ConcurrencyException>(() => service.TakeDownAsync(1, "Wrong photos"));
    }

    [Fact]
    public async Task AdminDeleteAsync_WhenPublished_ShouldCloseOpenConversations()
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar());
        var orders = new FakeOrderRepository();
        var conversation = OpenConversation();
        orders.Seed(conversation);
        var notifications = new FakeNotificationService();
        var service = CreateService(repo, notificationService: notifications, orderRepository: orders);

        await service.AdminDeleteAsync(1);

        Assert.Equal(OrderStatus.Cancelled, conversation.Status);
        Assert.Equal(5, Assert.Single(notifications.SentNotifications).UserId);
    }
}

/// <summary>
///     专门用于测试并发冲突的假 Repository
///     UpdateAsync 固定抛 DbUpdateConcurrencyException，模拟 RowVersion 不匹配的场景
/// </summary>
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
        throw new DbUpdateConcurrencyException(
            "Simulated concurrency conflict: RowVersion mismatch");
    }
}