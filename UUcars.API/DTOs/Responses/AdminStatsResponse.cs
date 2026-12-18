namespace UUcars.API.DTOs.Responses;

public class AdminStatsResponse
{
    // 核心指标（统计卡片用）
    public int TotalCars { get; set; }
    public int PendingCars { get; set; }
    public int PublishedCars { get; set; }
    public int TotalUsers { get; set; }
    // 本月成交（Completed）的订单数；字段名沿用 MonthlyOrders
    public int MonthlyOrders { get; set; }

    // 本月成交的车辆在成交时的挂牌价合计（平台不经手交易款项）
    public decimal MonthlyRevenue { get; set; }

    // 趋势数据 （折线图用）
    public List<DailyCountDto> DailyNewCars { get; set; } = [];
    public List<DailyRevenueDto> DailyRevenue { get; set; } = [];

    // 品牌分布 （饼图用）
    public List<BrandCountDto> BrandDistribution { get; set; } = [];
}

public class DailyCountDto
{
    public DateOnly Date { get; set; }
    public int Count { get; set; }
}

public class DailyRevenueDto
{
    public DateOnly Date { get; set; }
    public decimal Revenue { get; set; }
}

public class BrandCountDto
{
    public string Brand { get; set; } = string.Empty;
    public int Count { get; set; }
}