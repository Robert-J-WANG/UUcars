namespace UUcars.API.Exceptions;

// 对话已关闭（Cancelled），不能再发送新消息，只能阅读
public class ConversationClosedException : AppException
{
    public ConversationClosedException(int orderId)
        : base(StatusCodes.Status409Conflict,
            $"Conversation '{orderId}' is closed. New messages can no longer be sent.")
    {
    }
}
