using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;
using UUcars.API.Services.Cache;
using UUcars.API.Services.Notifications;

namespace UUcars.API.Services;

// 订单表同时承担"询盘"：
//   买家发起询盘 = 创建一条 Pending 订单（车辆保持 Published，不受影响）
//   卖家确认成交 = 订单 Completed + 车辆 Sold + 同一辆车的其他 Pending 询盘 Cancelled
//   买家撤回或卖家关闭 = 订单 Cancelled（车辆不变）
public class OrderService
{
    private readonly ICacheService _cache;

    private readonly ICarRepository _carRepository;
    private readonly AppDbContext _context;
    private readonly ILogger<OrderService> _logger;
    private readonly IOrderRepository _orderRepository;
    private readonly INotificationService _notificationService;

    public OrderService(ICacheService cache, ICarRepository carRepository, AppDbContext context,
        ILogger<OrderService> logger, IOrderRepository orderRepository, INotificationService notificationService)
    {
        _cache = cache;
        _carRepository = carRepository;
        _context = context;
        _logger = logger;
        _orderRepository = orderRepository;
        _notificationService = notificationService;
    }

    // =============================================
    // 买家发起询盘
    // =============================================
    public async Task<OrderResponse> CreateAsync(
        int buyerId,
        OrderCreateRequest request,
        CancellationToken cancellationToken = default)
    {
        // 1. 验证车辆存在
        var car = await _carRepository.GetByIdAsync(request.CarId, cancellationToken);
        if (car == null)
            throw new CarNotFoundException(request.CarId);

        // 2. 只有 Published 的车才能被询盘
        if (car.Status != CarStatus.Published)
            throw new CarNotAvailableException(request.CarId);

        // 3. 买家不能对自己的车发起询盘
        if (car.SellerId == buyerId)
            throw new CannotOrderOwnCarException();

        // 4. 同一个买家对同一辆车，同一时间只能有一个未关闭的询盘
        if (await _orderRepository.HasOpenEnquiryAsync(car.Id, buyerId, cancellationToken))
            throw new EnquiryAlreadyExistsException(car.Id);

        // 5. 创建询盘（订单）和它的第一条消息
        // Price 从车辆当前挂牌价复制；SellerId 从车辆冗余存储，方便"我卖出的"查询
        var now = DateTime.UtcNow;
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

        // 消息的发送人由服务端写入买家自己的 Id；正文去掉首尾空白
        var firstMessage = new Message
        {
            Order = order,
            SenderId = buyerId,
            Body = request.Message.Trim(),
            CreatedAt = now
        };

        // 询盘不会改变车辆：车辆保持 Published，所以不需要清缓存。
        // 订单和消息在同一次 SaveChangesAsync 里提交，要么都成功，要么都回滚
        _context.Orders.Add(order);
        _context.Messages.Add(firstMessage);
        try
        {
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException)
        {
            // 同一个买家的两次请求同时到达时，服务层的检查都通过了，
            // 后到的那次会被数据库的筛选唯一索引拦住。
            // 这里重新检查一次：确实已有未关闭的询盘，就返回和上面一样的 409；
            // 否则是别的数据库错误，原样抛出
            if (await _orderRepository.HasOpenEnquiryAsync(car.Id, buyerId, cancellationToken))
            {
                _logger.LogWarning(
                    "Duplicate enquiry blocked by the database: buyer {BuyerId}, car {CarId}",
                    buyerId, car.Id);
                throw new EnquiryAlreadyExistsException(car.Id);
            }

            throw;
        }

        // 通知卖家有新询盘（类型沿用 NewOrder，只是文字改成询盘）
        await _notificationService.SendNotificationAsync(
            car.SellerId,
            NotificationTypes.NewOrder,
            $"You have a new enquiry about \"{car.Title}\".",
            order.Id,
            cancellationToken);

        _logger.LogInformation(
            "Enquiry {OrderId} created: buyer {BuyerId} asked about car {CarId} from seller {SellerId}",
            order.Id, buyerId, car.Id, car.SellerId);

        // 重新查一次，加载 Car / Buyer / Seller 导航属性，才能映射出标题和用户名
        var created = await _orderRepository.GetByIdAsync(order.Id, cancellationToken);
        return MapToResponse(created!, firstMessage: firstMessage.Body);
    }

    // =============================================
    // 买家撤回询盘
    // =============================================
    public async Task<OrderResponse> CancelAsync(
        int orderId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

        if (order == null)
            throw new OrderNotFoundException(orderId);

        // 只有买家可以撤回自己的询盘；卖家想结束询盘要用"关闭"
        if (order.BuyerId != currentUserId)
            throw new ForbiddenException();

        // 只有 Pending 状态可以撤回
        if (order.Status != OrderStatus.Pending)
            throw new OrderStatusException(orderId, order.Status, OrderStatus.Pending);

        // 撤回只改询盘：车辆在询盘期间一直是 Published，不需要恢复
        order.Status = OrderStatus.Cancelled;
        order.UpdatedAt = DateTime.UtcNow;

        // 询盘是用同一个 DbContext 读出来的，EF 会自己检测到变更，不需要再调用 Update
        await _context.SaveChangesAsync(cancellationToken);

        await _notificationService.SendNotificationAsync(
            order.SellerId,
            NotificationTypes.OrderCancelled,
            $"The enquiry about \"{order.Car.Title}\" has been withdrawn by the buyer.",
            order.Id,
            cancellationToken);

        _logger.LogInformation(
            "Enquiry {OrderId} withdrawn by buyer {BuyerId}", orderId, currentUserId);

        return MapToResponse(order);
    }

    // =============================================
    // 卖家关闭一条询盘
    // =============================================
    public async Task<OrderResponse> CloseAsync(
        int orderId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

        if (order == null)
            throw new OrderNotFoundException(orderId);

        // 只有这条询盘对应车辆的卖家可以关闭
        if (order.SellerId != currentUserId)
            throw new ForbiddenException();

        if (order.Status != OrderStatus.Pending)
            throw new OrderStatusException(orderId, order.Status, OrderStatus.Pending);

        // 关闭只改这一条询盘，车辆保持 Published，继续接受其他买家的询盘
        order.Status = OrderStatus.Cancelled;
        order.UpdatedAt = DateTime.UtcNow;

        await _context.SaveChangesAsync(cancellationToken);

        await _notificationService.SendNotificationAsync(
            order.BuyerId,
            NotificationTypes.EnquiryClosed,
            $"The seller has closed your enquiry about \"{order.Car.Title}\".",
            order.Id,
            cancellationToken);

        _logger.LogInformation(
            "Enquiry {OrderId} closed by seller {SellerId}", orderId, currentUserId);

        return MapToResponse(order);
    }

    // =============================================
    // 卖家确认把车卖给这位买家（路由仍是 /orders/{id}/complete）
    // =============================================
    public async Task<OrderResponse> CompleteAsync(
        int orderId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

        if (order == null)
            throw new OrderNotFoundException(orderId);

        // 只有卖家可以选择买家
        if (order.SellerId != currentUserId)
            throw new ForbiddenException();

        // 只有 Pending 状态的询盘可以成交
        if (order.Status != OrderStatus.Pending)
            throw new OrderStatusException(orderId, order.Status, OrderStatus.Pending);

        // 车辆必须仍是 Published：已经卖掉、被撤下或被删除的车不能再成交
        var car = await _carRepository.GetByIdAsync(order.CarId, cancellationToken);
        if (car == null)
            throw new CarNotFoundException(order.CarId);
        if (car.Status != CarStatus.Published)
            throw new CarNotAvailableException(car.Id);

        var now = DateTime.UtcNow;

        // 被选中的询盘：完成，价格更新为成交时车辆的挂牌价
        order.Status = OrderStatus.Completed;
        order.Price = car.Price;
        order.UpdatedAt = now;

        // 车辆：已售出
        car.Status = CarStatus.Sold;
        car.UpdatedAt = now;

        // 同一辆车其他未关闭的询盘：全部关闭
        // 被选中的询盘在数据库里仍是 Pending，所以要按 Id 排除
        var otherEnquiries = (await _orderRepository.GetOpenByCarAsync(car.Id, cancellationToken))
            .Where(o => o.Id != order.Id)
            .ToList();
        foreach (var other in otherEnquiries)
        {
            other.Status = OrderStatus.Cancelled;
            other.UpdatedAt = now;
        }

        // 同一次保存：询盘、车辆、其他询盘要么都成功，要么都回滚。
        // 它们都是用同一个 DbContext 读出来的，EF 会自己检测到变更。
        // 车辆有 RowVersion：卖家操作期间车辆被别人改过（比如 Admin 下架），这里会触发并发异常
        try
        {
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            _logger.LogWarning(
                "Concurrency conflict when selling car {CarId} through enquiry {OrderId}", car.Id, orderId);
            throw new ConcurrencyException();
        }

        // 车辆变 Sold，从公开列表消失，清缓存（保存成功之后才清）
        await _cache.RemoveByPrefixAsync(CacheKeys.PublishedCarsPrefix, cancellationToken);

        await _notificationService.SendNotificationAsync(
            order.BuyerId,
            NotificationTypes.SaleConfirmed,
            $"The seller has confirmed the sale of \"{car.Title}\" to you.",
            order.Id,
            cancellationToken);

        foreach (var other in otherEnquiries)
            await _notificationService.SendNotificationAsync(
                other.BuyerId,
                NotificationTypes.EnquiryClosed,
                $"\"{car.Title}\" has been sold to another buyer. Your enquiry is closed.",
                other.Id,
                cancellationToken);

        _logger.LogInformation(
            "Car {CarId} sold through enquiry {OrderId} by seller {SellerId}; {ClosedCount} other enquiries closed",
            car.Id, orderId, currentUserId, otherEnquiries.Count);

        return MapToResponse(order);
    }

    // =============================================
    // 询盘详情：对话页用它显示车辆、交易双方和状态。只有买家和卖家可以查看
    // =============================================
    public async Task<OrderResponse> GetByIdAsync(
        int orderId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        var order = await _orderRepository.GetByIdAsync(orderId, cancellationToken);

        if (order == null)
            throw new OrderNotFoundException(orderId);

        if (order.BuyerId != currentUserId && order.SellerId != currentUserId)
            throw new ForbiddenException();

        // 沿用列表的映射：已评价、第一条消息、未读数都在这里补全
        var items = await MapPageAsync([order], currentUserId, cancellationToken);
        return items.Single();
    }

    public async Task<PagedResponse<OrderResponse>> GetMyPurchasesAsync(int buyerId, CarQueryRequest request,
        CancellationToken cancellationToken = default)
    {
        var page = request.Page < 1 ? 1 : request.Page;
        var pageSize = Math.Min(50, request.PageSize);

        var (orders, totalCount) = await _orderRepository.GetByBuyerAsync(buyerId, page, pageSize, cancellationToken);

        var items = await MapPageAsync(orders, buyerId, cancellationToken);

        return PagedResponse<OrderResponse>.Create(items, totalCount, page, pageSize);
    }

    public async Task<PagedResponse<OrderResponse>> GetMySalesAsync(int sellerId, CarQueryRequest request,
        CancellationToken cancellationToken = default)
    {
        var page = request.Page < 1 ? 1 : request.Page;
        var pageSize = Math.Min(50, request.PageSize);

        var (orders, totalCount) = await _orderRepository.GetBySellerAsync(sellerId, page, pageSize, cancellationToken);

        var items = await MapPageAsync(orders, sellerId, cancellationToken);

        return PagedResponse<OrderResponse>.Create(items, totalCount, page, pageSize);
    }


    // 订单列表的映射：用三次批量查询取回这一页订单的"是否已评价"、"第一条消息"和"当前用户的未读数"，
    // 再逐条映射，不会为每一条订单各查一次
    private async Task<List<OrderResponse>> MapPageAsync(
        List<Order> orders,
        int viewerId,
        CancellationToken cancellationToken)
    {
        var orderIds = orders.Select(o => o.Id).ToList();

        var reviewedOrderIds = await _orderRepository.GetReviewedOrderIdsAsync(orderIds, cancellationToken);
        var firstMessages = await _orderRepository.GetFirstMessagesAsync(orderIds, cancellationToken);
        var unreadCounts = await _orderRepository.GetUnreadCountsAsync(orderIds, viewerId, cancellationToken);

        return orders
            .Select(o => MapToResponse(
                o,
                reviewedOrderIds.Contains(o.Id),
                firstMessages.GetValueOrDefault(o.Id),
                unreadCounts.GetValueOrDefault(o.Id)))
            .ToList();
    }

    // hasReview 默认 false：创建、撤回、关闭、成交时返回的订单都不可能已有评价
    // firstMessage 默认 null、unreadCount 默认 0：只有订单列表和询盘详情会带上这两项
    internal static OrderResponse MapToResponse(
        Order order,
        bool hasReview = false,
        string? firstMessage = null,
        int unreadCount = 0)
    {
        return new OrderResponse
        {
            Id = order.Id,
            CarId = order.CarId,
            CarTitle = order.Car?.Title ?? string.Empty,
            // 与 CarService 一致：封面图是 SortOrder 最小的图片。
            // 列表查询加载了图片；创建、撤回、关闭、成交时没有加载图片，这里为 null
            CarCoverImageUrl = order.Car?.Images.OrderBy(i => i.SortOrder).FirstOrDefault()?.ImageUrl,
            CarStatus = order.Car?.Status.ToString() ?? string.Empty,
            BuyerId = order.BuyerId,
            BuyerUsername = order.Buyer?.Username ?? string.Empty,
            SellerId = order.SellerId,
            SellerUsername = order.Seller?.Username ?? string.Empty,
            Price = order.Price,
            Status = order.Status.ToString(),
            CreatedAt = order.CreatedAt,
            UpdatedAt = order.UpdatedAt,
            HasReview = hasReview,
            FirstMessage = firstMessage,
            UnreadCount = unreadCount
        };
    }
}
