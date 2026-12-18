using System.ComponentModel.DataAnnotations;

namespace UUcars.API.DTOs.Requests;

// Admin 拒绝审核或下架车辆时给出的原因，会写进给卖家的通知和审计日志
public class AdminReasonRequest
{
    // 通知内容列最长 300：车辆标题最多 100 个字符，原因限制在 150 以内才放得下
    public const int ReasonMaxLength = 150;

    [Required(ErrorMessage = "Reason is required.")]
    [MaxLength(ReasonMaxLength, ErrorMessage = "Reason must not exceed 150 characters.")]
    public string Reason { get; set; } = string.Empty;
}
