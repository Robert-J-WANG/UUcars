// src/components/ReviewDialog.tsx
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Star } from "lucide-react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { reviewsApi } from "@/api";
import type { Order } from "@/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

// 与后端 CreateReviewRequest 的校验保持一致：评分 1–5，评论可选、最多 500 字。
// 前端校验只为了即时提示；“买家本人、订单已完成、每单一次”仍由 API 判断
// 评分来自一组 radio：react-hook-form 的 valueAsNumber 对 radio 不生效，
// 表单里拿到的是字符串 "1"–"5"，所以在这里按字符串校验，提交时再转成数字
const reviewSchema = z.object({
  rating: z.enum(["1", "2", "3", "4", "5"], { error: "Please choose a rating" }),
  comment: z.string().max(500, "Comment must not exceed 500 characters").optional(),
});

type ReviewFormValues = z.infer<typeof reviewSchema>;

const RATINGS = ["1", "2", "3", "4", "5"] as const;

interface ReviewDialogProps {
  order: Order;
  onClose: () => void;
}

// 评价卖家（参照 Trade Me：评价记在会员身上，每条对应一笔已完成的交易）。
// 目前只有买家评价卖家；车名只用来说明是哪一笔交易。
// 由父组件在选中订单时渲染、关闭时卸载：每次打开都是一个新表单，不需要手动重置
export default function ReviewDialog({ order, onClose }: ReviewDialogProps) {
  const queryClient = useQueryClient();

  const {
    register,
    handleSubmit,
    control,
    formState: { errors },
  } = useForm<ReviewFormValues>({
    resolver: zodResolver(reviewSchema),
  });

  // 当前选中的星级，用来决定哪些星星显示为实心。
  // 用 useWatch 而不是 watch()：useWatch 是普通的 Hook，React Compiler 可以分析它
  const selectedRating = Number(useWatch({ control, name: "rating" }) ?? 0);

  const reviewMutation = useMutation({
    mutationFn: (values: ReviewFormValues) =>
      reviewsApi.create({
        orderId: order.id,
        rating: Number(values.rating),
        // 空字符串不发送，后端保存为 null
        comment: values.comment?.trim() || undefined,
      }),
    onSuccess: () => {
      toast.success("Thanks for your review!");
      // 订单行的 hasReview 变为 true（评价按钮消失），卖家的平均分也随之变化
      queryClient.invalidateQueries({ queryKey: ["my-purchases"] });
      queryClient.invalidateQueries({ queryKey: ["seller-rating", order.sellerId] });
      onClose();
    },
    onError: (error) => toast.error(error.message),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          onSubmit={handleSubmit((values) => reviewMutation.mutate(values))}
          className="space-y-5"
        >
          <DialogHeader>
            <DialogTitle>Review seller {order.sellerUsername}</DialogTitle>
            <DialogDescription>
              How was your experience buying the {order.carTitle} from this
              seller? Your rating is shown with their listings to help other
              buyers.
            </DialogDescription>
          </DialogHeader>

          {/* 星级：用原生 radio 实现，方向键切换、读屏软件朗读都不需要额外代码。
              radio 本身视觉上隐藏（sr-only），显示的是对应的星星图标 */}
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Rating</legend>
            <div className="flex gap-1">
              {RATINGS.map((value) => (
                <label
                  key={value}
                  className="cursor-pointer rounded-sm p-0.5 focus-within:ring-2 focus-within:ring-primary"
                >
                  <input
                    type="radio"
                    value={value}
                    className="sr-only"
                    {...register("rating")}
                  />
                  <Star
                    aria-hidden="true"
                    className={cn(
                      "h-7 w-7 transition-colors",
                      Number(value) <= selectedRating
                        ? "fill-warning text-warning"
                        : "text-border-strong",
                    )}
                  />
                  <span className="sr-only">
                    {value} star{value === "1" ? "" : "s"}
                  </span>
                </label>
              ))}
            </div>
            {errors.rating && (
              <p className="text-sm text-danger">{errors.rating.message}</p>
            )}
          </fieldset>

          <div className="space-y-2">
            <Label htmlFor="review-comment">Comment (optional)</Label>
            <textarea
              id="review-comment"
              rows={4}
              placeholder="What went well? Anything other buyers should know?"
              className="w-full rounded-md border border-border-strong bg-surface px-3.5 py-2 text-sm text-text-primary
                         placeholder:text-text-muted focus-visible:border-primary focus-visible:outline-none
                         focus-visible:ring-2 focus-visible:ring-primary"
              {...register("comment")}
            />
            {errors.comment && (
              <p className="text-sm text-danger">{errors.comment.message}</p>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" disabled={reviewMutation.isPending}>
              {reviewMutation.isPending ? "Submitting..." : "Submit review"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
