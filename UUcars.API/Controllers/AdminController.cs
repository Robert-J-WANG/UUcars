using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using UUcars.API.DTOs;
using UUcars.API.DTOs.Requests;
using UUcars.API.DTOs.Responses;
using UUcars.API.Entities.Enums;
using UUcars.API.Services;

namespace UUcars.API.Controllers;

[ApiController]
[Route("admin")]
[Authorize(Roles = "Admin")] // Controller 级别：所有 Admin 接口都需要 Admin 角色
public class AdminController : ControllerBase
{
    private readonly AdminCarService _adminCarService;
    private readonly AdminStatsService _adminStatsService;

    public AdminController(AdminCarService adminCarService, AdminStatsService adminStatsService)
    {
        _adminCarService = adminCarService;
        _adminStatsService = adminStatsService;
    }

    // POST /admin/cars/{id}/approve
    [HttpPost("cars/{id:int}/approve")]
    public async Task<IActionResult> ApproveCar(int id, CancellationToken cancellationToken)
    {
        var car = await _adminCarService.ApproveAsync(id, cancellationToken);
        return Ok(ApiResponse<CarResponse>.Ok(car, "Car approved and published successfully."));
    }

    // POST /admin/cars/{id}/reject
    [HttpPost("cars/{id:int}/reject")]
    public async Task<IActionResult> RejectCar(int id, [FromBody] AdminReasonRequest request,
        CancellationToken cancellationToken)
    {
        var car = await _adminCarService.RejectAsync(id, request.Reason, cancellationToken);
        return Ok(ApiResponse<CarResponse>.Ok(car, "Car rejected and returned to seller for revision."));
    }

    // POST /admin/cars/{id}/take-down
    [HttpPost("cars/{id:int}/take-down")]
    public async Task<IActionResult> TakeDownCar(int id, [FromBody] AdminReasonRequest request,
        CancellationToken cancellationToken)
    {
        var car = await _adminCarService.TakeDownAsync(id, request.Reason, cancellationToken);
        return Ok(ApiResponse<CarResponse>.Ok(car, "Car taken down and returned to seller."));
    }

    // GET /admin/cars?status=Published
    [HttpGet("cars")]
    public async Task<IActionResult> GetCars(
        [FromQuery] CarStatus? status,
        [FromQuery] CarQueryRequest query,
        CancellationToken cancellationToken)
    {
        var result = await _adminCarService.GetCarsByStatusAsync(
            status ?? CarStatus.Published, query, cancellationToken);
        return Ok(ApiResponse<PagedResponse<CarResponse>>.Ok(result));
    }

    // GET /admin/cars/pending
// 注意路由顺序：/admin/cars/pending 是固定路径，
// 必须在 /admin/cars/{id:int}/approve 等参数路由之前定义，
// 避免 "pending" 被误匹配为 {id}（虽然 :int 约束已经能保护，但显式顺序更清晰）
    [HttpGet("cars/pending")]
    public async Task<IActionResult> GetPendingCars(
        [FromQuery] CarQueryRequest query,
        CancellationToken cancellationToken)
    {
        var result = await _adminCarService.GetPendingCarsAsync(query, cancellationToken);
        return Ok(ApiResponse<PagedResponse<CarResponse>>.Ok(result));
    }

    // GET /admin/audit-logs
    [HttpGet("audit-logs")]
    public async Task<IActionResult> GetAuditLogs(
        [FromQuery] int page = 1,
        [FromQuery] int pageSize = 20,
        CancellationToken cancellationToken = default)
    {
        var result = await _adminCarService.GetAuditLogsAsync(page, pageSize, cancellationToken);
        return Ok(ApiResponse<PagedResponse<AuditLogResponse>>.Ok(result));
    }

    // DELETE /admin/cars/{id}
    [HttpDelete("cars/{id:int}")]
    public async Task<IActionResult> DeleteCar(int id, CancellationToken cancellationToken)
    {
        await _adminCarService.AdminDeleteAsync(id, cancellationToken);
        return NoContent();
    }

    // 新增统计数据接口
    // GET /admin/stats
    [HttpGet("stats")]
    public async Task<IActionResult> GetStats(CancellationToken cancellationToken)
    {
        var stats = await _adminStatsService.GetStatsAsync(cancellationToken);
        return Ok(ApiResponse<AdminStatsResponse>.Ok(stats));
    }
}