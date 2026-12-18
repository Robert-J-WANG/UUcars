// src/components/EnquiryDialog.tsx
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm, useWatch } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { z } from "zod";
import { ordersApi } from "@/api";
import type { CarDetail } from "@/types";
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
import { formatPrice } from "@/lib/format";

// 与后端 OrderCreateRequest 的校验保持一致：消息必填，最多 1000 字。
// 前端校验只为了即时提示；车辆是否在售、是不是自己的车、是否已有未关闭的询盘仍由 API 判断
const MESSAGE_MAX_LENGTH = 1000;

const enquirySchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, "Please write a message to the seller")
    .max(MESSAGE_MAX_LENGTH, `Message must not exceed ${MESSAGE_MAX_LENGTH} characters`),
});

type EnquiryFormValues = z.infer<typeof enquirySchema>;

interface EnquiryDialogProps {
  car: Pick<CarDetail, "id" | "title" | "price" | "sellerUsername">;
  onClose: () => void;
}

// 买家对一辆在售的车联系卖家：发起询盘并写下第一条消息。
// 询盘不会改变车辆，车辆继续在售，其他买家也可以询盘；成交由卖家决定。
// 由父组件在点击 "Contact seller" 时渲染、关闭时卸载：每次打开都是一个新表单，不需要手动重置
export default function EnquiryDialog({ car, onClose }: EnquiryDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const {
    register,
    handleSubmit,
    control,
    formState: { errors },
  } = useForm<EnquiryFormValues>({
    resolver: zodResolver(enquirySchema),
    defaultValues: { message: "" },
  });

  const messageLength = (useWatch({ control, name: "message" }) ?? "").length;

  const enquiryMutation = useMutation({
    mutationFn: (values: EnquiryFormValues) =>
      ordersApi.create({ carId: car.id, message: values.message }),
    onSuccess: () => {
      toast.success("Enquiry sent. The seller has been notified.");
      queryClient.invalidateQueries({ queryKey: ["my-purchases"] });
      onClose();
      navigate("/profile/purchases");
    },
    // 出错时保留对话框和已写的内容，买家可以修改后重试，或者取消
    onError: (error) => toast.error(error.message),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          onSubmit={handleSubmit((values) => enquiryMutation.mutate(values))}
          className="space-y-5"
        >
          <DialogHeader>
            <DialogTitle>Contact seller</DialogTitle>
            <DialogDescription>
              Ask {car.sellerUsername} about the{" "}
              <span className="font-semibold">{car.title}</span> (
              {formatPrice(car.price)}). The car stays available to other
              buyers until the seller confirms a sale. Your email address is not
              shared with the seller.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="enquiry-message">Message</Label>
            <textarea
              id="enquiry-message"
              rows={5}
              maxLength={MESSAGE_MAX_LENGTH}
              placeholder="Is it still available? When could I come and see it?"
              // 与 ui/input.tsx 的边框、背景和焦点样式保持一致
              className="w-full rounded-md border border-border-strong bg-surface px-3.5 py-2 text-sm text-text-primary
                         placeholder:text-text-muted focus-visible:border-primary focus-visible:outline-none
                         focus-visible:ring-2 focus-visible:ring-primary"
              {...register("message")}
            />
            <div className="flex items-start justify-between gap-3">
              {errors.message ? (
                <p className="text-sm text-danger">{errors.message.message}</p>
              ) : (
                <span />
              )}
              <p className="shrink-0 text-xs text-text-secondary">
                {messageLength}/{MESSAGE_MAX_LENGTH}
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={enquiryMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="accent"
              disabled={enquiryMutation.isPending}
            >
              {enquiryMutation.isPending ? "Sending..." : "Send enquiry"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
