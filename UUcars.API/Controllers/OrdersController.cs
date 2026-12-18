using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Extensions;
using UUcars.API.Services;

namespace UUcars.API.Controllers;

[ApiController]
[Route("orders")]
[Authorize] // 订单系统所有接口都需要登录
public class OrdersController : ControllerBase
{
    private readonly CurrentUserService _currentUserService;
    private readonly OrderService _orderService;

    public OrdersController(OrderService orderService, CurrentUserService currentUserService)
    {
        _orderService = orderService;
        _currentUserService = currentUserService;
    }

    // POST /orders
    [HttpPost]
    // 限流
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Create(
        [FromBody] OrderCreateRequest request,
        CancellationToken cancellationToken)
    {
        var buyerId = _currentUserService.GetCurrentUserId();
        if (buyerId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var order = await _orderService.CreateAsync(buyerId.Value, request, cancellationToken);

        return StatusCode(StatusCodes.Status201Created,
            ApiResponse<OrderResponse>.Ok(order, "Enquiry sent successfully."));
    }

    // POST /orders/{id}/cancel（买家撤回自己的询盘）
    [HttpPost("{id:int}/cancel")]
    // 限流
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Cancel(int id, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var order = await _orderService.CancelAsync(id, currentUserId.Value, cancellationToken);
        return Ok(ApiResponse<OrderResponse>.Ok(order, "Enquiry withdrawn successfully."));
    }

    // POST /orders/{id}/close（卖家关闭一条询盘）
    [HttpPost("{id:int}/close")]
    [EnableRateLimiting(RateLimitPolicies.Write)]
    public async Task<IActionResult> Close(int id, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var order = await _orderService.CloseAsync(id, currentUserId.Value, cancellationToken);
        return Ok(ApiResponse<OrderResponse>.Ok(order, "Enquiry closed successfully."));
    }

    // POST /orders/{id}/complete（卖家确认把车卖给这位买家，路径沿用原来的）
    [HttpPost("{id:int}/complete")]
    public async Task<IActionResult> Complete(int id, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var order = await _orderService.CompleteAsync(
            id, currentUserId.Value, cancellationToken);

        return Ok(ApiResponse<OrderResponse>.Ok(order,
            "Sale confirmed successfully."));
    }

    // GET /orders/my-purchases
// 注意：必须放在 GET /orders/{id:int} 之前定义（如果以后有这个接口）
// 原因和 Step 20 里 /cars/my-listings 的路由顺序问题一样：
// 固定路径要优先于参数路径，:int 约束虽然能保护，但显式顺序更清晰
    [HttpGet("my-purchases")]
    public async Task<IActionResult> GetMyPurchases(
        [FromQuery] CarQueryRequest query,
        CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var result = await _orderService.GetMyPurchasesAsync(
            currentUserId.Value, query, cancellationToken);

        return Ok(ApiResponse<PagedResponse<OrderResponse>>.Ok(result));
    }

// GET /orders/my-sales
    [HttpGet("my-sales")]
    public async Task<IActionResult> GetMySales(
        [FromQuery] CarQueryRequest query,
        CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var result = await _orderService.GetMySalesAsync(
            currentUserId.Value, query, cancellationToken);

        return Ok(ApiResponse<PagedResponse<OrderResponse>>.Ok(result));
    }

    // GET /orders/{id}（询盘详情，只有买家和卖家可以查看）
    // 固定路径 my-purchases / my-sales 在前，参数路径在后
    [HttpGet("{id:int}")]
    public async Task<IActionResult> GetById(int id, CancellationToken cancellationToken)
    {
        var currentUserId = _currentUserService.GetCurrentUserId();
        if (currentUserId == null)
            return Unauthorized(ApiResponse<object>.Fail("Invalid token."));

        var order = await _orderService.GetByIdAsync(id, currentUserId.Value, cancellationToken);

        return Ok(ApiResponse<OrderResponse>.Ok(order));
    }
}