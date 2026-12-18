using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using UUcars.API.Data;
using UUcars.API.DTOs.Requests;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services;

namespace UUcars.Tests.Services;

// 对话里的消息：参与者权限、已关闭的对话只读、标记已读
public class MessageServiceTests
{
    private const int BuyerId = 2;
    private const int SellerId = 10;
    private const int StrangerId = 3;

    // 每个测试用一个独立的 InMemory 数据库
    private static AppDbContext CreateDbContext()
    {
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;
        return new AppDbContext(options);
    }

    private static MessageService CreateService(AppDbContext context)
    {
        return new MessageService(
            new EfOrderRepository(context),
            new EfMessageRepository(context),
            NullLogger<MessageService>.Instance);
    }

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

    // 一个买家 2、卖家 10 之间的对话（订单 1），另有一个与它无关的用户 3
    private static async Task<AppDbContext> ArrangeAsync(OrderStatus status = OrderStatus.Pending)
    {
        var context = CreateDbContext();
        var now = DateTime.UtcNow;

        context.Users.AddRange(
            NewUser(BuyerId, "buyer"), NewUser(SellerId, "seller"), NewUser(StrangerId, "stranger"));
        context.Cars.Add(new Car
        {
            Id = 1, SellerId = SellerId, Price = 260000, Status = CarStatus.Published,
            Title = "BMW 3 Series", Brand = "BMW", Model = "3 Series", Year = 2020, Mileage = 15000,
            CreatedAt = now, UpdatedAt = now
        });
        context.Orders.Add(new Order
        {
            Id = 1, CarId = 1, BuyerId = BuyerId, SellerId = SellerId, Price = 260000,
            Status = status, CreatedAt = now, UpdatedAt = now
        });
        await context.SaveChangesAsync();
        return context;
    }

    private static Message NewMessage(int id, int senderId, string body, DateTime createdAt, DateTime? readAt = null)
    {
        return new Message
        {
            Id = id, OrderId = 1, SenderId = senderId, Body = body, CreatedAt = createdAt, ReadAt = readAt
        };
    }

    // ===== 读取消息 =====

    [Theory]
    [InlineData(BuyerId)]
    [InlineData(SellerId)]
    public async Task GetMessagesAsync_AsParticipant_ShouldReturnMessagesOldestFirstWithSenderNames(int userId)
    {
        // Arrange：故意先放入较晚的一条，验证返回时按发送时间排序
        var context = await ArrangeAsync();
        var now = DateTime.UtcNow;
        context.Messages.AddRange(
            NewMessage(1, SellerId, "Yes, it is.", now.AddMinutes(-1)),
            NewMessage(2, BuyerId, "Is it still available?", now.AddMinutes(-5)));
        await context.SaveChangesAsync();
        var service = CreateService(context);

        // Act
        var result = await service.GetMessagesAsync(1, userId);

        // Assert
        Assert.Equal(2, result.Count);
        Assert.Equal("Is it still available?", result[0].Body);
        Assert.Equal("buyer", result[0].SenderUsername);
        Assert.Equal(BuyerId, result[0].SenderId);
        Assert.Equal("Yes, it is.", result[1].Body);
        Assert.Equal("seller", result[1].SenderUsername);
    }

    [Fact]
    public async Task GetMessagesAsync_WhenNotParticipant_ShouldThrowForbiddenException()
    {
        // Arrange：用户 3 既不是买家也不是卖家（Admin 同理，不是参与者）
        var context = await ArrangeAsync();
        var service = CreateService(context);

        // Act + Assert
        await Assert.ThrowsAsync<ForbiddenException>(() => service.GetMessagesAsync(1, StrangerId));
    }

    [Fact]
    public async Task GetMessagesAsync_WhenOrderNotFound_ShouldThrowOrderNotFoundException()
    {
        var context = await ArrangeAsync();
        var service = CreateService(context);

        await Assert.ThrowsAsync<OrderNotFoundException>(() => service.GetMessagesAsync(999, BuyerId));
    }

    // ===== 发送消息 =====

    [Theory]
    [InlineData(BuyerId, "buyer")]
    [InlineData(SellerId, "seller")]
    public async Task SendAsync_AsParticipant_ShouldSaveTrimmedMessageFromTheCurrentUser(
        int userId, string expectedUsername)
    {
        // Arrange
        var context = await ArrangeAsync();
        var service = CreateService(context);

        // Act
        var result = await service.SendAsync(1, userId, new MessageCreateRequest { Body = "  Hello there  " });

        // Assert：发送人是当前登录的用户，正文去掉了首尾空白，接收方还没读
        Assert.Equal(userId, result.SenderId);
        Assert.Equal(expectedUsername, result.SenderUsername);
        Assert.Equal("Hello there", result.Body);
        Assert.Null(result.ReadAt);

        var saved = await context.Messages.SingleAsync();
        Assert.Equal(1, saved.OrderId);
        Assert.Equal(userId, saved.SenderId);
        Assert.Equal("Hello there", saved.Body);
        Assert.Null(saved.ReadAt);
    }

    [Fact]
    public async Task SendAsync_WhenNotParticipant_ShouldThrowForbiddenExceptionAndSaveNothing()
    {
        var context = await ArrangeAsync();
        var service = CreateService(context);

        await Assert.ThrowsAsync<ForbiddenException>(() =>
            service.SendAsync(1, StrangerId, new MessageCreateRequest { Body = "Hi" }));

        Assert.Equal(0, await context.Messages.CountAsync());
    }

    [Fact]
    public async Task SendAsync_WhenConversationClosed_ShouldThrowConversationClosedExceptionAndSaveNothing()
    {
        // Arrange：对话已关闭（Cancelled）
        var context = await ArrangeAsync(OrderStatus.Cancelled);
        var service = CreateService(context);

        // Act + Assert
        await Assert.ThrowsAsync<ConversationClosedException>(() =>
            service.SendAsync(1, BuyerId, new MessageCreateRequest { Body = "Hi" }));

        Assert.Equal(0, await context.Messages.CountAsync());
    }

    [Fact]
    public async Task SendAsync_WhenSaleConfirmed_ShouldStillAcceptMessages()
    {
        // Arrange：卖家已确认成交（Completed），双方还要沟通交接
        var context = await ArrangeAsync(OrderStatus.Completed);
        var service = CreateService(context);

        // Act
        var result = await service.SendAsync(1, SellerId, new MessageCreateRequest { Body = "When can you pick it up?" });

        // Assert
        Assert.Equal("When can you pick it up?", result.Body);
        Assert.Equal(1, await context.Messages.CountAsync());
    }

    [Fact]
    public async Task SendAsync_WhenOrderNotFound_ShouldThrowOrderNotFoundException()
    {
        var context = await ArrangeAsync();
        var service = CreateService(context);

        await Assert.ThrowsAsync<OrderNotFoundException>(() =>
            service.SendAsync(999, BuyerId, new MessageCreateRequest { Body = "Hi" }));
    }

    // ===== 标记已读 =====

    [Fact]
    public async Task MarkReadAsync_ShouldMarkOnlyTheOtherPartysUnreadMessages()
    {
        // Arrange：买家发了两条，卖家发了一条；卖家打开对话
        var context = await ArrangeAsync();
        var now = DateTime.UtcNow;
        context.Messages.AddRange(
            NewMessage(1, BuyerId, "First", now.AddMinutes(-3)),
            NewMessage(2, SellerId, "Reply", now.AddMinutes(-2)),
            NewMessage(3, BuyerId, "Second", now.AddMinutes(-1)));
        await context.SaveChangesAsync();
        var service = CreateService(context);

        // Act：卖家标记已读
        await service.MarkReadAsync(1, SellerId);

        // Assert：买家发的两条被标记，卖家自己发的那条不变
        context.ChangeTracker.Clear();
        var messages = await context.Messages.OrderBy(m => m.Id).ToListAsync();
        Assert.NotNull(messages[0].ReadAt);
        Assert.Null(messages[1].ReadAt);
        Assert.NotNull(messages[2].ReadAt);
    }

    [Fact]
    public async Task MarkReadAsync_WhenCalledAgain_ShouldKeepTheOriginalReadTime()
    {
        // Arrange：这条消息已经在更早的时候被读过
        var context = await ArrangeAsync();
        var firstReadAt = DateTime.UtcNow.AddHours(-1);
        context.Messages.Add(NewMessage(1, BuyerId, "Hello", DateTime.UtcNow.AddHours(-2), firstReadAt));
        await context.SaveChangesAsync();
        var service = CreateService(context);

        // Act
        await service.MarkReadAsync(1, SellerId);

        // Assert：已读的消息不会被改写读取时间
        context.ChangeTracker.Clear();
        var message = await context.Messages.SingleAsync();
        Assert.Equal(firstReadAt, message.ReadAt);
    }

    [Fact]
    public async Task MarkReadAsync_WhenConversationClosed_ShouldStillMarkMessagesRead()
    {
        // Arrange：已关闭的对话只读，但仍可以阅读并清除未读标记
        var context = await ArrangeAsync(OrderStatus.Cancelled);
        context.Messages.Add(NewMessage(1, BuyerId, "Hello", DateTime.UtcNow.AddMinutes(-1)));
        await context.SaveChangesAsync();
        var service = CreateService(context);

        // Act
        await service.MarkReadAsync(1, SellerId);

        // Assert
        context.ChangeTracker.Clear();
        Assert.NotNull((await context.Messages.SingleAsync()).ReadAt);
    }

    [Fact]
    public async Task MarkReadAsync_WhenNotParticipant_ShouldThrowForbiddenException()
    {
        var context = await ArrangeAsync();
        var service = CreateService(context);

        await Assert.ThrowsAsync<ForbiddenException>(() => service.MarkReadAsync(1, StrangerId));
    }
}
