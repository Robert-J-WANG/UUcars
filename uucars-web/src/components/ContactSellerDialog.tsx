// src/components/ContactSellerDialog.tsx
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm, useWatch } from "react-hook-form";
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
import { useOpenConversation } from "@/hooks/useOpenConversation";
import { formatPrice } from "@/lib/format";

// 与后端 OrderCreateRequest 的校验保持一致：消息必填，最多 1000 字。
// 前端校验只为了即时提示；车辆是否在售、是不是自己的车、是否已有进行中的对话仍由 API 判断
const MESSAGE_MAX_LENGTH = 1000;

const messageSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, "Please write a message to the seller")
    .max(MESSAGE_MAX_LENGTH, `Message must not exceed ${MESSAGE_MAX_LENGTH} characters`),
});

type MessageFormValues = z.infer<typeof messageSchema>;

interface ContactSellerDialogProps {
  car: Pick<CarDetail, "id" | "title" | "price" | "sellerUsername">;
  onClose: () => void;
}

// 买家对一辆在售的车联系卖家：发送第一条消息，开始一个对话。
// 发起对话不会改变车辆，车辆继续在售，其他买家也可以联系卖家；成交由卖家决定。
// 由父组件在点击 "Contact seller" 时渲染、关闭时卸载：每次打开都是一个新表单，不需要手动重置
export default function ContactSellerDialog({ car, onClose }: ContactSellerDialogProps) {
  const queryClient = useQueryClient();
  const openConversation = useOpenConversation();

  const {
    register,
    handleSubmit,
    control,
    formState: { errors },
  } = useForm<MessageFormValues>({
    resolver: zodResolver(messageSchema),
    defaultValues: { message: "" },
  });

  const messageLength = (useWatch({ control, name: "message" }) ?? "").length;

  const sendMutation = useMutation({
    mutationFn: (values: MessageFormValues) =>
      ordersApi.create({ carId: car.id, message: values.message }),
    onSuccess: (conversation) => {
      toast.success("Message sent. The seller has been notified.");
      queryClient.invalidateQueries({ queryKey: ["my-conversations"] });
      // 车辆详情页上的 Contact seller 要变成 View conversation
      queryClient.invalidateQueries({ queryKey: ["open-conversation"] });
      onClose();
      // 宽屏在右下角的小窗里打开刚开始的对话，买家留在当前车辆页，可以接着聊；窄屏进入对话页
      openConversation(conversation.id);
    },
    // 出错时保留对话框和已写的内容，买家可以修改后重试，或者取消
    onError: (error) => toast.error(error.message),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          onSubmit={handleSubmit((values) => sendMutation.mutate(values))}
          className="space-y-5"
        >
          <DialogHeader>
            <DialogTitle>Contact seller</DialogTitle>
            <DialogDescription>
              Message {car.sellerUsername} about the{" "}
              <span className="font-semibold">{car.title}</span> (
              {formatPrice(car.price)}). The car stays available to other
              buyers until the seller confirms a sale. Your email address is not
              shared with the seller.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="contact-message">Message</Label>
            <textarea
              id="contact-message"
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
              disabled={sendMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="accent"
              disabled={sendMutation.isPending}
            >
              {sendMutation.isPending ? "Sending..." : "Send message"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
