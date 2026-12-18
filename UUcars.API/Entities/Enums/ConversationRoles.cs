namespace UUcars.API.Entities.Enums;

// 按我在对话里的角色筛选收件箱时允许的取值。
// 放在 Entities 层：请求校验（DTO）、仓储的查询和测试都要用，让它们使用同一份，不会各写各的字符串，
// 也不需要仓储去引用请求 DTO
public static class ConversationRoles
{
    public const string All = "all";
    public const string Buying = "buying";
    public const string Selling = "selling";
}
