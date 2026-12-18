using System.ComponentModel.DataAnnotations;
using UUcars.API.Entities.Enums;

namespace UUcars.API.DTOs.Requests;

// 我的购买和我的销售列表的查询参数。
// 路径和原来一样；page、pageSize 的含义不变，新增可选的 status：
// 不传时返回全部状态（和以前一致，旧版前端不受影响），前端传 Completed 时只返回已完成的交易
public class OrderQueryRequest
{
    // 页码，默认第 1 页
    [Range(1, int.MaxValue)]
    public int Page { get; set; } = 1;

    // 每页条数，默认 20 条；服务层还会把上限限制在 50
    [Range(1, 1000)]
    public int PageSize { get; set; } = 20;

    // 只返回这个状态的订单；不传表示不过滤
    public OrderStatus? Status { get; set; }
}
