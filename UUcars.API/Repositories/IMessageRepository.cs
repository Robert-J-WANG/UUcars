using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public interface IMessageRepository
{
    // 某个询盘的全部消息，按发送时间从早到晚；每条消息带上发送人的 Id 和用户名
    Task<List<Message>> GetByOrderAsync(
        int orderId,
        CancellationToken cancellationToken = default);

    Task<Message> AddAsync(Message message, CancellationToken cancellationToken = default);

    // 把这个询盘里"不是 readerId 发送"且还没读的消息标记为已读，返回标记的条数
    Task<int> MarkReadAsync(
        int orderId,
        int readerId,
        DateTime readAt,
        CancellationToken cancellationToken = default);
}
