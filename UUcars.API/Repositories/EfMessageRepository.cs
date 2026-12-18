using Microsoft.EntityFrameworkCore;
using UUcars.API.Data;
using UUcars.API.Entities;

namespace UUcars.API.Repositories;

public class EfMessageRepository : IMessageRepository
{
    private readonly AppDbContext _context;

    public EfMessageRepository(AppDbContext context)
    {
        _context = context;
    }

    public async Task<List<Message>> GetByOrderAsync(
        int orderId,
        CancellationToken cancellationToken = default)
    {
        return await _context.Messages
            .AsNoTracking() // 只读
            .Where(m => m.OrderId == orderId)
            .OrderBy(m => m.CreatedAt)
            .ThenBy(m => m.Id)
            .Select(m => new Message // 投影：只取需要的字段，发送人只取 Id 和用户名
            {
                Id = m.Id,
                OrderId = m.OrderId,
                SenderId = m.SenderId,
                Body = m.Body,
                CreatedAt = m.CreatedAt,
                ReadAt = m.ReadAt,
                Sender = new User
                {
                    Id = m.Sender.Id,
                    Username = m.Sender.Username
                }
            })
            .ToListAsync(cancellationToken);
    }

    public async Task<Message> AddAsync(Message message, CancellationToken cancellationToken = default)
    {
        _context.Messages.Add(message);
        await _context.SaveChangesAsync(cancellationToken);
        return message;
    }

    public async Task<int> MarkReadAsync(
        int orderId,
        int readerId,
        DateTime readAt,
        CancellationToken cancellationToken = default)
    {
        // 一个对话里的消息很少，先读出再逐条设置 ReadAt，一次保存
        var unread = await _context.Messages
            .Where(m => m.OrderId == orderId && m.SenderId != readerId && m.ReadAt == null)
            .ToListAsync(cancellationToken);

        foreach (var message in unread)
            message.ReadAt = readAt;

        if (unread.Count > 0)
            await _context.SaveChangesAsync(cancellationToken);

        return unread.Count;
    }
}
