using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Entities;
using UUcars.API.Entities.Enums;
using UUcars.API.Exceptions;
using UUcars.API.Repositories;

namespace UUcars.API.Services;

// 对话里的消息：买家和卖家在同一个对话里来回沟通。
// 规则：
//   只有这个对话的买家和卖家可以读写（Admin 不是参与者，同样不能读）；
//   已关闭（Cancelled）的对话只读，不能再发新消息；
//   已成交（Completed）的对话仍可以发消息，成交后双方还要沟通交接
public class MessageService
{
    private readonly ILogger<MessageService> _logger;
    private readonly IMessageRepository _messageRepository;
    private readonly IOrderRepository _orderRepository;

    public MessageService(
        IOrderRepository orderRepository,
        IMessageRepository messageRepository,
        ILogger<MessageService> logger)
    {
        _orderRepository = orderRepository;
        _messageRepository = messageRepository;
        _logger = logger;
    }

    public async Task<List<MessageResponse>> GetMessagesAsync(
        int orderId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        await LoadParticipantOrderAsync(orderId, currentUserId, cancellationToken);

        var messages = await _messageRepository.GetByOrderAsync(orderId, cancellationToken);

        return messages.Select(m => MapToResponse(m, m.Sender.Username)).ToList();
    }

    public async Task<MessageResponse> SendAsync(
        int orderId,
        int currentUserId,
        MessageCreateRequest request,
        CancellationToken cancellationToken = default)
    {
        var order = await LoadParticipantOrderAsync(orderId, currentUserId, cancellationToken);

        // 已关闭的对话只读
        if (order.Status == OrderStatus.Cancelled)
            throw new ConversationClosedException(orderId);

        // 发送人是登录的用户本人，所属对话来自路径；客户端无法指定这两项
        var message = new Message
        {
            OrderId = orderId,
            SenderId = currentUserId,
            Body = request.Body.Trim(),
            CreatedAt = DateTime.UtcNow
        };

        var created = await _messageRepository.AddAsync(message, cancellationToken);

        // 发送人的用户名从对话里取（对话已加载了买家和卖家）
        var senderUsername = order.BuyerId == currentUserId ? order.Buyer.Username : order.Seller.Username;

        // 日志里只记 Id，不记消息正文
        _logger.LogInformation(
            "Message {MessageId} sent in conversation {OrderId} by user {SenderId}",
            created.Id, orderId, currentUserId);

        return MapToResponse(created, senderUsername);
    }

    // 把对方发给我、我还没读的消息标记为已读。已关闭的对话也可以标记已读
    public async Task MarkReadAsync(
        int orderId,
        int currentUserId,
        CancellationToken cancellationToken = default)
    {
        await LoadParticipantOrderAsync(orderId, currentUserId, cancellationToken);

        await _messageRepository.MarkReadAsync(orderId, currentUserId, DateTime.UtcNow, cancellationToken);
    }

    // 读取对话并检查参与者身份：对话不存在返回 404，不是买家也不是卖家返回 403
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

    private static MessageResponse MapToResponse(Message message, string senderUsername)
    {
        return new MessageResponse
        {
            Id = message.Id,
            OrderId = message.OrderId,
            SenderId = message.SenderId,
            SenderUsername = senderUsername,
            Body = message.Body,
            CreatedAt = message.CreatedAt,
            ReadAt = message.ReadAt
        };
    }
}
