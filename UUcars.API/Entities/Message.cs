namespace UUcars.API.Entities;

/// <summary>
///     对话里的一条消息。买家发起对话时写的第一句话，就是这个对话的第一条消息。
/// </summary>
public class Message
{
    // 消息正文的最大长度：请求校验和数据库列使用同一个值
    public const int BodyMaxLength = 1000;

    public int Id { get; set; }

    // 所属的对话（对话沿用 Order 表）
    public int OrderId { get; set; }
    public Order Order { get; set; } = null!;

    // 发送人：对话的买家或卖家，由服务端根据登录身份写入，不接受客户端传入
    public int SenderId { get; set; }
    public User Sender { get; set; } = null!;

    public string Body { get; set; } = string.Empty;

    public DateTime CreatedAt { get; set; }

    // 接收方读取这条消息的时间，null 表示未读
    public DateTime? ReadAt { get; set; }
}
