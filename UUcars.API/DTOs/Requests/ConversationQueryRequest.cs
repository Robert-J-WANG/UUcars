using System.ComponentModel.DataAnnotations;
using UUcars.API.Entities.Enums;

namespace UUcars.API.DTOs.Requests;

// 当前用户的对话列表（Messages 收件箱）的查询参数
public class ConversationQueryRequest
{
    // 页码，默认第 1 页
    [Range(1, int.MaxValue)]
    public int Page { get; set; } = 1;

    // 每页条数，默认 20 条；服务层还会把上限限制在 50
    [Range(1, 1000)]
    public int PageSize { get; set; } = 20;

    // 按我在对话里的角色筛选：all（全部）、buying（我是买家）、selling（我是卖家）。
    // 白名单以外的值由模型验证直接返回 400
    [AllowedValues(ConversationRoles.All, ConversationRoles.Buying, ConversationRoles.Selling,
        ErrorMessage = "Role must be all, buying or selling.")]
    public string Role { get; set; } = ConversationRoles.All;
}
