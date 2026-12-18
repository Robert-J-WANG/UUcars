using System.ComponentModel.DataAnnotations;
using UUcars.API.Entities;

namespace UUcars.API.DTOs.Requests;

// 在一个对话里发送一条消息。发送人和所属对话由服务端根据登录身份和路径确定，
// 客户端只能提供正文
public class MessageCreateRequest
{
    [Required(ErrorMessage = "Message is required.")]
    [MaxLength(Message.BodyMaxLength, ErrorMessage = "Message must not exceed 1000 characters.")]
    public string Body { get; set; } = string.Empty;
}
