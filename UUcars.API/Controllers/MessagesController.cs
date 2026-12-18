using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Extensions;
using UUcars.API.Services;

namespace UUcars.API.Controllers;

// 对话里的消息：买家和卖家在同一个对话里来回发送的文字。
// 路径挂在对话下面，只有这个对话的买家和卖家可以访问
[ApiController]
[Route("orders/{orderId:int}/messages")]
[Authorize]
public class MessagesController : ControllerBase
{
    private readonly CurrentUserService _currentUserService;
    private readonly MessageService _messageService;

    public MessagesController(MessageService messageService, CurrentUserService currentUserService)
    {
        _messageService = messageService;
        _currentUserService = currentUserService;
    }

    // GET /orders/{orderId}/messages
    [HttpGet]
    public async Task<IActionResult> GetMessages(int orderId, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var messages = await _messageService.GetMessagesAsync(orderId, currentUserId.Value, cancellationToken);

        return Ok(ApiResponse<List<MessageResponse>>.Ok(messages));
    }

    // POST /orders/{orderId}/messages
    [HttpPost]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Send(
        int orderId,
        [FromBody] MessageCreateRequest request,
        CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var message = await _messageService.SendAsync(orderId, currentUserId.Value, request, cancellationToken);

        return StatusCode(StatusCodes.Status201Created,
            ApiResponse<MessageResponse>.Ok(message, "Message sent successfully."));
    }

    // POST /orders/{orderId}/messages/read
    // 把对方发给我、我还没读的消息标记为已读。放在 POST 里：它会修改数据，不适合用 GET
    [HttpPost("read")]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> MarkRead(int orderId, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        await _messageService.MarkReadAsync(orderId, currentUserId.Value, cancellationToken);

        return Ok(ApiResponse<object>.Ok(null, "Messages marked as read."));
    }
}
