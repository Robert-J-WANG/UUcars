namespace UUcars.API.DTOs.Responses;

// 当前用户在某辆车上未关闭的对话；没有时 ConversationId 为 null
public class OpenConversationResponse
{
    public int? ConversationId { get; set; }
}
