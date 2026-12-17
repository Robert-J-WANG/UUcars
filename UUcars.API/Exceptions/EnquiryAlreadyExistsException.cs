namespace UUcars.API.Exceptions;

// 买家对同一辆车已经有一个未关闭的询盘，不能重复发起
public class EnquiryAlreadyExistsException : AppException
{
    public EnquiryAlreadyExistsException(int carId)
        : base(StatusCodes.Status409Conflict,
            $"You already have an open enquiry for car '{carId}'.")
    {
    }
}
