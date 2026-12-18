using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using UUcars.API.Entities;

namespace UUcars.API.Configurations;

public class MessageConfiguration : IEntityTypeConfiguration<Message>
{
    public void Configure(EntityTypeBuilder<Message> builder)
    {
        builder.HasKey(m => m.Id);

        builder.Property(m => m.Body)
            .IsRequired()
            .HasMaxLength(Message.BodyMaxLength);

        builder.Property(m => m.CreatedAt)
            .IsRequired();

        // ReadAt 允许为 null：null 表示接收方还没有读过
        builder.Property(m => m.ReadAt);

        // 订单（对话）和用户都不会被物理删除，用 Restrict 避免出现多条级联删除路径
        builder.HasOne(m => m.Order)
            .WithMany()
            .HasForeignKey(m => m.OrderId)
            .OnDelete(DeleteBehavior.Restrict);

        builder.HasOne(m => m.Sender)
            .WithMany()
            .HasForeignKey(m => m.SenderId)
            .OnDelete(DeleteBehavior.Restrict);

        // 最常见的查询：某个对话的消息，按时间排序
        builder.HasIndex(m => new { m.OrderId, m.CreatedAt })
            .HasDatabaseName("IX_Messages_OrderId_CreatedAt");
    }
}
