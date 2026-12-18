namespace UUcars.API.Exceptions;

// 询盘已关闭（Cancelled），不能再发送新消息，只能阅读
public class EnquiryClosedException : AppException
{
    public EnquiryClosedException(int orderId)
        : base(StatusCodes.Status409Conflict,
            $"Enquiry '{orderId}' is closed. New messages can no longer be sent.")
    {
    }
}
