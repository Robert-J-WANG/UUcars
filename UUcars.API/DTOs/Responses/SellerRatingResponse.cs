namespace UUcars.API.DTOs.Responses;

// 卖家评价汇总：平均分 + 评价列表
public class SellerRatingResponse
{
    public int SellerId { get; set; }

    // 卖家主页的页头信息：直接打开 /sellers/{id} 时，页面需要知道卖家是谁
    public string SellerUsername { get; set; } = string.Empty;
    public DateTime MemberSince { get; set; }
    public double AverageRating { get; set; }
    public int TotalReviews { get; set; }
    public List<ReviewResponse> Reviews { get; set; } = [];
}