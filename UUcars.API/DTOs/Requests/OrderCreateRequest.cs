using System.ComponentModel.DataAnnotations;
// 属性名 Message 会遮住实体类型 Message，所以给实体起一个别名来引用它的常量
using MessageEntity = UUcars.API.Entities.Message;

namespace UUcars.API.DTOs.Requests;

// 订单表同时承担"对话"：买家对一辆车发起对话，就是创建一条 Pending 的订单
public class OrderCreateRequest
{
    // 买家只需要传 CarId 和第一条消息，其他信息（Price、SellerId）由服务端从车辆信息里取
    // 不让客户端传 Price，防止客户端篡改价格
    [Required(ErrorMessage = "CarId is required.")]
    public int CarId { get; set; }

    // 买家写给卖家的第一句话，保存为这个对话的第一条消息
    [Required(ErrorMessage = "Message is required.")]
    [MaxLength(MessageEntity.BodyMaxLength, ErrorMessage = "Message must not exceed 1000 characters.")]
    public string Message { get; set; } = string.Empty;
}