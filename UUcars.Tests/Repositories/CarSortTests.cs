using System.ComponentModel.DataAnnotations;
using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.DTOs.Requests;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Repositories;
using UUcars.API.Services.Cache;

namespace UUcars.Tests.Repositories;

// 公开车辆列表的排序：仓储的排序结果、缓存 Key 和请求验证
public class CarSortTests
{
    private static async Task<EfCarRepository> CreateRepositoryWithCarsAsync()
    {
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;
        var context = new AppDbContext(options);

        var now = DateTime.UtcNow;
        context.Users.Add(new User
        {
            Id = 10, Username = "seller", Email = "seller@test.com", PasswordHash = "hash",
            CreatedAt = now, UpdatedAt = now
        });
        // 三辆已发布的车：发布时间、价格、年份的先后顺序各不相同
        context.Cars.AddRange(
            NewCar(1, price: 9000, year: 2015, createdAt: now.AddDays(-3)),
            NewCar(2, price: 5000, year: 2018, createdAt: now.AddDays(-1)),
            NewCar(3, price: 12000, year: 2012, createdAt: now.AddDays(-2)));
        await context.SaveChangesAsync();

        return new EfCarRepository(context);
    }

    // 卖家 10 的一辆已发布车辆，只有价格、年份和发布时间不同
    private static Car NewCar(int id, decimal price, int year, DateTime createdAt)
    {
        return new Car
        {
            Id = id, SellerId = 10, Status = CarStatus.Published, Title = $"Car {id}",
            Brand = "Toyota", Model = "Corolla", Price = price, Year = year, Mileage = 100000,
            CreatedAt = createdAt, UpdatedAt = createdAt
        };
    }

    [Theory]
    [InlineData(CarSortOptions.Newest, new[] { 2, 3, 1 })]
    [InlineData(CarSortOptions.PriceAsc, new[] { 2, 1, 3 })]
    [InlineData(CarSortOptions.PriceDesc, new[] { 3, 1, 2 })]
    [InlineData(CarSortOptions.YearDesc, new[] { 2, 1, 3 })]
    public async Task GetPagedAsync_ShouldOrderBySortOption(string sort, int[] expectedIds)
    {
        var repository = await CreateRepositoryWithCarsAsync();

        var (cars, _) = await repository.GetPagedAsync(
            CarStatus.Published,
            new CarQueryRequest { Page = 1, PageSize = 10, Sort = sort });

        Assert.Equal(expectedIds, cars.Select(c => c.Id));
    }

    [Fact]
    public void PublishedCarsCacheKey_ShouldDifferBySort()
    {
        // 同样的筛选条件、不同的排序，必须是两份独立的缓存
        var newest = CacheKeys.PublishedCars(1, 6, null, null, null, null, null, CarSortOptions.Newest);
        var priceAsc = CacheKeys.PublishedCars(1, 6, null, null, null, null, null, CarSortOptions.PriceAsc);

        Assert.NotEqual(newest, priceAsc);
    }

    [Theory]
    [InlineData(CarSortOptions.PriceAsc, true)]
    [InlineData("title", false)] // 白名单以外的字段
    public void Sort_ShouldOnlyAcceptWhitelistedValues(string sort, bool expectedValid)
    {
        // 与 ASP.NET Core 模型验证使用同一套 DataAnnotations 规则
        var request = new CarQueryRequest { Sort = sort };

        var isValid = Validator.TryValidateObject(
            request, new ValidationContext(request), [], validateAllProperties: true);

        Assert.Equal(expectedValid, isValid);
    }
}
