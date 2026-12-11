using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using UUcars.API.Data;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services;

namespace UUcars.Tests.Services;

public class ReviewServiceTests
{
    // 每个测试使用独立的 InMemory 数据库；
    // 评价查询依赖 Include（评价人、订单、车辆），所以用真实的 EF 仓储
    private static AppDbContext CreateDbContext()
    {
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;
        return new AppDbContext(options);
    }

    private static ReviewService CreateService(AppDbContext context) =>
        new(
            new EfReviewRepository(context),
            new EfOrderRepository(context),
            new EfUserRepository(context),
            NullLogger<ReviewService>.Instance);

    private static readonly DateTime SellerJoinedAt = new(2026, 8, 1, 0, 0, 0, DateTimeKind.Utc);

    // 卖家 10、买家 2，以及卖家的一辆车
    private static async Task SeedSellerBuyerAndCarAsync(AppDbContext context)
    {
        var now = DateTime.UtcNow;
        context.Users.AddRange(
            new User { Id = 10, Username = "seller", Email = "seller@test.com", PasswordHash = "hash", CreatedAt = SellerJoinedAt, UpdatedAt = SellerJoinedAt },
            new User { Id = 2, Username = "buyer", Email = "buyer@test.com", PasswordHash = "hash", CreatedAt = now, UpdatedAt = now });
        context.Cars.Add(new Car
        {
            Id = 1, SellerId = 10, Price = 9500, Status = CarStatus.Sold,
            Title = "2015 Kia Cerato", Brand = "Kia", Model = "Cerato", Year = 2015, Mileage = 102000,
            CreatedAt = now, UpdatedAt = now
        });
        await context.SaveChangesAsync();
    }

    [Fact]
    public async Task GetSellerRatingAsync_WithReviews_ShouldReturnSummarySellerInfoAndCarTitles()
    {
        // Arrange：同一个卖家的两笔已完成订单，分别得到 5 星和 4 星
        var context = CreateDbContext();
        await SeedSellerBuyerAndCarAsync(context);
        var now = DateTime.UtcNow;
        context.Orders.AddRange(
            new Order { Id = 1, CarId = 1, BuyerId = 2, SellerId = 10, Price = 9500, Status = OrderStatus.Completed, CreatedAt = now, UpdatedAt = now },
            new Order { Id = 2, CarId = 1, BuyerId = 2, SellerId = 10, Price = 9500, Status = OrderStatus.Completed, CreatedAt = now, UpdatedAt = now });
        context.Reviews.AddRange(
            new Review { Id = 1, OrderId = 1, ReviewerId = 2, RevieweeId = 10, Rating = 5, Comment = "Great seller", CreatedAt = now.AddDays(-1), UpdatedAt = now },
            new Review { Id = 2, OrderId = 2, ReviewerId = 2, RevieweeId = 10, Rating = 4, CreatedAt = now, UpdatedAt = now });
        await context.SaveChangesAsync();

        var service = CreateService(context);

        // Act
        var result = await service.GetSellerRatingAsync(10);

        // Assert：汇总、卖家信息，以及每条评价对应的车名
        Assert.Equal("seller", result.SellerUsername);
        Assert.Equal(SellerJoinedAt, result.MemberSince);
        Assert.Equal(4.5, result.AverageRating);
        Assert.Equal(2, result.TotalReviews);
        Assert.All(result.Reviews, r =>
        {
            Assert.Equal("buyer", r.ReviewerUsername);
            Assert.Equal("2015 Kia Cerato", r.CarTitle);
        });
        // 最新的评价排在前面
        Assert.Equal(2, result.Reviews[0].Id);
    }

    [Fact]
    public async Task GetSellerRatingAsync_WithoutReviews_ShouldReturnZeroRating()
    {
        var context = CreateDbContext();
        await SeedSellerBuyerAndCarAsync(context);
        var service = CreateService(context);

        var result = await service.GetSellerRatingAsync(10);

        Assert.Equal("seller", result.SellerUsername);
        Assert.Equal(0, result.AverageRating);
        Assert.Equal(0, result.TotalReviews);
        Assert.Empty(result.Reviews);
    }

    [Fact]
    public async Task GetSellerRatingAsync_WhenSellerNotFound_ShouldThrowUserNotFoundException()
    {
        var service = CreateService(CreateDbContext());

        await Assert.ThrowsAsync<UserNotFoundException>(
            () => service.GetSellerRatingAsync(999));
    }
}
