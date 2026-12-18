using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Repositories;
using UUcars.API.Services.Notifications;

namespace UUcars.API.Services;

// 车辆不再出售时（撤回、在别处售出、下架、删除），关闭这辆车所有未结束的对话。
// 卖家和 Admin 两边的操作都用它，保证规则一致。
// 分成两步：先改对话状态（和车辆的变更一起保存），保存成功之后再通知买家
public class ListingConversationCloser
{
    private readonly INotificationService _notificationService;
    private readonly IOrderRepository _orderRepository;

    public ListingConversationCloser(IOrderRepository orderRepository, INotificationService notificationService)
    {
        _orderRepository = orderRepository;
        _notificationService = notificationService;
    }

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

    public async Task NotifyBuyersAsync(
        List<Order> closedConversations,
        string notificationType,
        string message,
        CancellationToken cancellationToken = default)
    {
        foreach (var conversation in closedConversations)
            await _notificationService.SendNotificationAsync(
                conversation.BuyerId,
                notificationType,
                message,
                conversation.Id,
                cancellationToken);
    }
}
