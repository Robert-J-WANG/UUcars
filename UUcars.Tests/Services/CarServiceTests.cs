using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using UUcars.API.DTOs.Requests;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Services;
using UUcars.API.Services.Cache;
using UUcars.Tests.Fakes;

namespace UUcars.Tests.Services;

public class CarServiceTests
{
    private static CarService CreateService(
        FakeCarRepository carRepo,
        FakeCarImageRepository? imageRepo = null,
        FakeStorageService? storageService = null, // ← 新增可选参数
        FakeCacheService? cache = null,
        FakeOrderRepository? orderRepo = null,
        FakeNotificationService? notificationService = null)
    {
        return new CarService(
            cache ?? new FakeCacheService(),
            imageRepo ?? new FakeCarImageRepository(),
            carRepo,
            new ListingConversationCloser(
                orderRepo ?? new FakeOrderRepository(),
                notificationService ?? new FakeNotificationService()),
            NullLogger<CarService>.Instance,
            storageService ?? new FakeStorageService() // ← 新增传入
        );
    }

    // ===== 创建车辆草稿的测试 =====

    [Fact]
    public async Task CreateAsync_ShouldSetStatusToDraftAndAssignSeller()
    {
        // Arrange
        var repo = new FakeCarRepository();
        var service = CreateService(repo);

        var request = new CarCreateRequest
        {
            Title = "2020 BMW 3 Series",
            Brand = "BMW",
            Model = "3 Series",
            Year = 2020,
            Price = 260000,
            Mileage = 15000
        };

        // Act
        var result = await service.CreateAsync(10, request);

        // Assert
        Assert.NotNull(result);
        // 无论客户端传什么，Status 必须强制为 Draft
        // 这是核心安全规则：客户端不能绕过审核直接创建 Published 的车辆
        Assert.Equal("Draft", result.Status);
        // SellerId 必须是当前登录用户，不能是客户端传入的值
        Assert.Equal(10, result.SellerId);
    }

    // ===== 修改车辆的测试 =====

    [Fact]
    public async Task UpdateAsync_WhenDraftAndOwner_ShouldUpdateFields()
    {
        // Arrange
        var repo = new FakeCarRepository();
        repo.Seed(new Car
        {
            Id = 1,
            SellerId = 10,
            Status = CarStatus.Draft,
            Title = "2020 BMW 3 Series",
            Brand = "BMW",
            Model = "3 Series",
            Year = 2020,
            Price = 260000,
            Mileage = 15000,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        });
        var service = CreateService(repo);

        var request = new CarUpdateRequest
        {
            Title = "New 2020 BMW 3 Series",
            Brand = "BMW",
            Model = "3 Series",
            Year = 2020,
            Price = 260000,
            Mileage = 15000
        };

        // Act
        var result = await service.UpdateAsync(1, 10, request);

        // Assert
        Assert.Equal("New 2020 BMW 3 Series", result.Title);
        Assert.Equal(260000, result.Price);
        // 修改后状态仍是 Draft，修改操作不会改变状态
        Assert.Equal("Draft", result.Status);
    }

    [Fact]
    public async Task UpdateAsync_WhenPendingReview_ShouldThrowCarStatusException()
    {
        // Arrange：已提交审核的车不能修改
        // 原因：审核中改信息会导致 Admin 看到的和最终上架的内容不一致
        var repo = new FakeCarRepository();
        repo.Seed(new Car
        {
            Id = 1,
            SellerId = 10,
            Status = CarStatus.PendingReview,
            Title = "2020 BMW 3 Series",
            Brand = "BMW",
            Model = "3 Series",
            Year = 2020,
            Price = 260000,
            Mileage = 15000,
            CreatedAt = DateTime.UtcNow,
            UpdatedAt = DateTime.UtcNow
        });
        var service = CreateService(repo);

        var request = new CarUpdateRequest
        {
            Title = "New 2020 BMW 3 Series",
            Brand = "BMW",
            Model = "3 Series",
            Year = 2020,
            Price = 260000,
            Mileage = 15000
        };


        // Act + Assert
        await Assert.ThrowsAsync<CarStatusException>(() => service.UpdateAsync(1, 10, request));
    }

    // ===== 提交审核的测试 =====

    [Fact]
    public async Task SubmitForReviewAsync_WhenDraftAndOwner_ShouldChangeToPendingReview()
    {
        // Arrange
        var repo = new FakeCarRepository();
        repo.Seed(new Car { Id = 1, SellerId = 10, Status = CarStatus.Draft });
        var service = CreateService(repo);

        // Act
        var result = await service.SubmitForReviewAsync(1, 10);

        // Assert
        Assert.Equal("PendingReview", result.Status);
    }

    [Fact]
    public async Task SubmitForReviewAsync_WhenNotOwner_ShouldThrowForbiddenException()
    {
        // Arrange
        var repo = new FakeCarRepository();
        repo.Seed(new Car { Id = 1, SellerId = 10, Status = CarStatus.Draft });
        var service = CreateService(repo);

        // Act + Assert：用不同的 userId（99）操作
        await Assert.ThrowsAsync<ForbiddenException>(() => service.SubmitForReviewAsync(1, 99));
    }

    [Fact]
    public async Task SubmitForReviewAsync_WhenAlreadyPendingReview_ShouldThrowCarStatusException()
    {
        // Arrange：车辆已经是 PendingReview 状态
        var repo = new FakeCarRepository();
        repo.Seed(new Car { Id = 1, SellerId = 10, Status = CarStatus.PendingReview });
        var service = CreateService(repo);

        // Act + Assert：不能重复提交
        await Assert.ThrowsAsync<CarStatusException>(() => service.SubmitForReviewAsync(1, 10));
    }

    // ===== 车辆详情权限的测试 =====

    [Fact]
    public async Task GetDetailAsync_WhenPublished_ShouldBeVisibleToAnyone()
    {
        // Arrange：Published 状态，未登录用户（currentUserId = null）
        var repo = new FakeCarRepository();
        repo.Seed(new Car
        {
            Id = 1,
            SellerId = 10,
            Status = CarStatus.Published,
            Seller = new User { Id = 10, Username = "seller" },
            Images = []
        });
        var service = CreateService(repo);

        // Act：未登录（null），不是 Admin（false）
        var result = await service.GetDetailAsync(1, null, false);

        // Assert：Published 的车任何人都能看到
        Assert.NotNull(result);
        Assert.Equal("Published", result.Status);
    }

    [Fact]
    public async Task GetDetailAsync_WhenDraftAndOwner_ShouldBeVisible()
    {
        // Arrange：Draft 状态，车主查看
        var repo = new FakeCarRepository();
        repo.Seed(new Car
        {
            Id = 1,
            SellerId = 10,
            Status = CarStatus.Draft,
            Seller = new User { Id = 10, Username = "seller" },
            Images = []
        });
        var service = CreateService(repo);

        // Act：车主（currentUserId = 10）查看自己的草稿
        var result = await service.GetDetailAsync(1, 10, false);

        Assert.NotNull(result);
        Assert.Equal("Draft", result.Status);
    }

    [Fact]
    public async Task GetDetailAsync_WhenDraftAndNotOwner_ShouldThrowCarNotFoundException()
    {
        // Arrange：Draft 状态，非车主查看
        var repo = new FakeCarRepository();
        repo.Seed(new Car
        {
            Id = 1,
            SellerId = 10,
            Status = CarStatus.Draft,
            Seller = new User { Id = 10, Username = "seller" },
            Images = []
        });
        var service = CreateService(repo);

        // Act + Assert：非车主看不到 Draft 车辆，返回 404（而不是 403）
        await Assert.ThrowsAsync<CarNotFoundException>(() => service.GetDetailAsync(1, 99, false));
    }

    [Fact]
    public async Task GetDetailAsync_WhenDraftAndAdmin_ShouldBeVisible()
    {
        // Arrange：Draft 状态，Admin 查看
        var repo = new FakeCarRepository();
        repo.Seed(new Car
        {
            Id = 1,
            SellerId = 10,
            Status = CarStatus.Draft,
            Seller = new User { Id = 10, Username = "seller" },
            Images = []
        });
        var service = CreateService(repo);

        // Act：Admin（isAdmin = true）可以看任何状态的车辆
        var result = await service.GetDetailAsync(1, 99, true);

        Assert.NotNull(result);
    }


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

        await Assert.ThrowsAsync<AppException>(() => service.AddImagesBatchAsync(1, 10, request));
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
        await Assert.ThrowsAsync<ForbiddenException>(() => service.AddImagesBatchAsync(1, 99, request));
    }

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

        await Assert.ThrowsAsync<CarImageNotFoundException>(() => service.ReorderImagesAsync(1, 10, request));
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

    // ===== 已上架车源的生命周期 =====

    private static Car ListedCar(CarStatus status = CarStatus.Published) => new()
    {
        Id = 1, SellerId = 10, Status = status,
        Title = "2020 BMW 3 Series", Brand = "BMW", Model = "3 Series",
        Year = 2020, Price = 26000, Mileage = 15000
    };

    private static Order Conversation(int id, int buyerId, OrderStatus status) => new()
    {
        Id = id, CarId = 1, BuyerId = buyerId, SellerId = 10, Price = 26000, Status = status
    };

    private static CarUpdateRequest NewDetails() => new()
    {
        Title = "2020 BMW 320i", Brand = "BMW", Model = "3 Series",
        Year = 2020, Price = 24500, Mileage = 16000
    };

    [Fact]
    public async Task UpdateAsync_WhenPublishedAndOwner_ShouldUpdateAndClearPublishedCache()
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar());
        var cache = new FakeCacheService();
        var service = CreateService(repo, cache: cache);

        var result = await service.UpdateAsync(1, 10, NewDetails());

        // 改完仍然是 Published，不需要重新审核
        Assert.Equal("Published", result.Status);
        Assert.Equal(24500, result.Price);
        Assert.Contains(CacheKeys.PublishedCarsPrefix, cache.RemovedPrefixes);
    }

    [Fact]
    public async Task UpdateAsync_WhenCarChangedMeanwhile_ShouldThrowConcurrencyException()
    {
        var repo = new ConcurrencyCarRepository();
        repo.Seed(ListedCar());
        var service = CreateService(repo);

        await Assert.ThrowsAsync<ConcurrencyException>(() => service.UpdateAsync(1, 10, NewDetails()));
    }

    [Fact]
    public async Task WithdrawAsync_WhenPublished_ShouldReturnToDraftAndCloseOpenConversations()
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar());
        var orders = new FakeOrderRepository();
        var open = Conversation(1, 2, OrderStatus.Pending);
        orders.Seed(open);
        orders.Seed(Conversation(2, 3, OrderStatus.Cancelled));
        var notifications = new FakeNotificationService();
        var cache = new FakeCacheService();
        var service = CreateService(repo, cache: cache, orderRepo: orders, notificationService: notifications);

        var result = await service.WithdrawAsync(1, 10);

        Assert.Equal("Draft", result.Status);
        Assert.Equal(OrderStatus.Cancelled, open.Status);
        // 只通知对话还开着的买家
        var notification = Assert.Single(notifications.SentNotifications);
        Assert.Equal(2, notification.UserId);
        Assert.Equal(NotificationTypes.ListingWithdrawn, notification.Type);
        Assert.Equal(1, notification.RelatedId);
        Assert.Contains(CacheKeys.PublishedCarsPrefix, cache.RemovedPrefixes);
    }

    [Fact]
    public async Task MarkSoldElsewhereAsync_WhenPublished_ShouldMarkSoldWithoutCompletingAConversation()
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar());
        var orders = new FakeOrderRepository();
        var open = Conversation(1, 2, OrderStatus.Pending);
        orders.Seed(open);
        var notifications = new FakeNotificationService();
        var service = CreateService(repo, orderRepo: orders, notificationService: notifications);

        var result = await service.MarkSoldElsewhereAsync(1, 10);

        Assert.Equal("Sold", result.Status);
        // 没有买家：对话是关闭而不是完成，之后也就没有可评价的成交
        Assert.Equal(OrderStatus.Cancelled, open.Status);
        Assert.Equal(NotificationTypes.ConversationClosed, Assert.Single(notifications.SentNotifications).Type);
    }

    [Theory]
    [InlineData(CarStatus.Draft)]
    [InlineData(CarStatus.PendingReview)]
    [InlineData(CarStatus.Sold)]
    public async Task WithdrawAsync_WhenNotPublished_ShouldThrowCarStatusException(CarStatus status)
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar(status));
        var service = CreateService(repo);

        await Assert.ThrowsAsync<CarStatusException>(() => service.WithdrawAsync(1, 10));
    }

    [Fact]
    public async Task WithdrawAsync_WhenNotOwner_ShouldThrowForbiddenException()
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar());
        var service = CreateService(repo);

        await Assert.ThrowsAsync<ForbiddenException>(() => service.WithdrawAsync(1, 99));
    }

    [Fact]
    public async Task ReorderImagesAsync_WhenPublished_ShouldSucceedAndClearPublishedCache()
    {
        var repo = new FakeCarRepository();
        repo.Seed(ListedCar());
        var images = new FakeCarImageRepository();
        images.Seed(new CarImage { Id = 1, CarId = 1, ImageUrl = "https://example.test/cars/a.jpg", SortOrder = 0 });
        var cache = new FakeCacheService();
        var service = CreateService(repo, images, cache: cache);

        var result = await service.ReorderImagesAsync(1, 10, new CarImageReorderRequest
        {
            Items = [new CarImageOrderItem { ImageId = 1, SortOrder = 3 }]
        });

        Assert.Equal(3, Assert.Single(result).SortOrder);
        Assert.Contains(CacheKeys.PublishedCarsPrefix, cache.RemovedPrefixes);
    }

    // ===== 已售车辆的成交对话 =====

    [Fact]
    public async Task GetDetailAsync_WhenSold_ShouldReturnSaleConversationToOwnerOnly()
    {
        var repo = new FakeCarRepository();
        var car = ListedCar(CarStatus.Sold);
        car.Orders =
        [
            Conversation(1, 2, OrderStatus.Cancelled),
            Conversation(2, 3, OrderStatus.Completed)
        ];
        repo.Seed(car);
        var service = CreateService(repo);

        var forOwner = await service.GetDetailAsync(1, 10, false);
        var forAdmin = await service.GetDetailAsync(1, 99, true);

        Assert.Equal(2, forOwner.SaleConversationId);
        Assert.Null(forAdmin.SaleConversationId);
    }

    [Fact]
    public async Task GetSellerCarsAsync_WhenSoldElsewhere_ShouldHaveNoSaleConversation()
    {
        var repo = new FakeCarRepository();
        var car = ListedCar(CarStatus.Sold);
        car.Orders = [Conversation(1, 2, OrderStatus.Cancelled)];
        repo.Seed(car);
        var service = CreateService(repo);

        var result = await service.GetSellerCarsAsync(10, new CarQueryRequest());

        Assert.Null(Assert.Single(result.Items).SaleConversationId);
    }
}

// IFormFileCollection 的测试用实现
// ASP.NET Core 没有提供开箱即用的空实现，包一层 List<IFormFile> 即可
internal class FakeFormFileCollection : List<IFormFile>, IFormFileCollection
{
    public FakeFormFileCollection(params IFormFile[] files) : base(files)
    {
    }

    public IFormFile? GetFile(string name)
    {
        return this.FirstOrDefault(f => f.Name == name);
    }

    public IReadOnlyList<IFormFile> GetFiles(string name)
    {
        return this.Where(f => f.Name == name).ToList();
    }

    IFormFile? IFormFileCollection.this[string name] => GetFile(name);
}