namespace UUcars.API.Exceptions;

// 买家对同一辆车已经有一个未关闭的对话，不能重复发起
public class ConversationAlreadyExistsException : AppException
{
    public ConversationAlreadyExistsException(int carId)
        : base(StatusCodes.Status409Conflict,
            $"You already have an open conversation about car '{carId}'.")
    {
    }
}
