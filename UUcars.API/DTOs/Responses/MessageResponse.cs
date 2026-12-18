namespace UUcars.API.DTOs.Responses;

public class MessageResponse
{
    public int Id { get; set; }
    public int OrderId { get; set; }

    // 发送人。前端用 SenderId 和自己的 Id 比较，决定气泡显示在左边还是右边
    public int SenderId { get; set; }
    public string SenderUsername { get; set; } = string.Empty;

    public string Body { get; set; } = string.Empty;
    public DateTime CreatedAt { get; set; }

    // 接收方读取的时间，null 表示对方还没有读
    public DateTime? ReadAt { get; set; }
}
