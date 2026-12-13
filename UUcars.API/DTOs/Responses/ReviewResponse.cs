namespace UUcars.API.DTOs.Responses;

public class ReviewResponse
{
    public int Id { get; set; }
    public int OrderId { get; set; }
    public int ReviewerId { get; set; }
    public string ReviewerUsername { get; set; } = string.Empty;

    // 这条评价对应哪辆车（通过订单取得），让读者知道评价的是哪一笔交易
    public string CarTitle { get; set; } = string.Empty;
    public int Rating { get; set; }
    public string? Comment { get; set; }
    public DateTime CreatedAt { get; set; }
}