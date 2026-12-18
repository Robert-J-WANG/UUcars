// src/components/ListingActions.tsx
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle, MessageSquare, Pencil, Send, Trash2, Undo2 } from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { carsApi } from "@/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useOpenConversation } from "@/hooks/useOpenConversation";
import { cn } from "@/lib/utils";

type ListingAction = "submit" | "delete" | "withdraw" | "sold";
// 提交审核直接执行；删除、撤回和标记售出先让卖家确认
type ConfirmedAction = Exclude<ListingAction, "submit">;

const CONFIRMATIONS: Record<
  ConfirmedAction,
  { title: string; description: string; confirmLabel: string }
> = {
  delete: {
    title: "Delete this draft?",
    description: "The listing is removed from My Listings. This cannot be undone.",
    confirmLabel: "Delete draft",
  },
  withdraw: {
    title: "Withdraw this listing?",
    description:
      "It goes back to draft and buyers can no longer see it. Open conversations about it will be closed. To publish it again you need to submit it for review.",
    confirmLabel: "Withdraw listing",
  },
  sold: {
    title: "Mark as sold elsewhere?",
    description:
      "Use this if the car was sold outside UUcars. Open conversations about it will be closed and no buyer can leave a review. This cannot be undone.",
    confirmLabel: "Mark as sold",
  },
};

const SUCCESS_MESSAGES: Record<ListingAction, string> = {
  submit: "Submitted for review!",
  delete: "Car deleted.",
  withdraw: "Listing withdrawn.",
  sold: "Listing marked as sold.",
};

// 车辆变化后要重新读取的数据：我的车辆、车辆详情、公开列表，以及被关闭的对话
const AFFECTED_QUERIES = [
  "my-listings",
  "car",
  "cars",
  "my-conversations",
  "conversation",
  "open-conversation",
];

function runAction(action: ListingAction, carId: number) {
  switch (action) {
    case "submit":
      return carsApi.submit(carId);
    case "delete":
      return carsApi.delete(carId);
    case "withdraw":
      return carsApi.withdraw(carId);
    case "sold":
      return carsApi.markSoldElsewhere(carId);
  }
}

interface ListingActionsProps {
  carId: number;
  // 草稿、已发布和已售的车可做的操作不同
  status: "Draft" | "Published" | "Sold";
  // 已售车辆的成交对话；在别处售出的车没有
  saleConversationId?: number | null;
  // 放在车辆卡片里时空间较小，用更矮、内边距更窄的按钮和更短的文字
  inCard?: boolean;
  // 删除成功后调用。车辆详情页用它离开已经删除的车辆
  onDeleted?: () => void;
}

// 车主对自己车辆的操作。草稿：修改、提交审核、删除；已发布：修改、撤回、在别处售出；
// 已售：查看成交的对话。各状态的按钮用同一套样式
export default function ListingActions({
  carId,
  status,
  saleConversationId,
  inCard = false,
  onDeleted,
}: ListingActionsProps) {
  const queryClient = useQueryClient();
  const openConversation = useOpenConversation();
  const [pendingAction, setPendingAction] = useState<ConfirmedAction | null>(null);

  const mutation = useMutation({
    mutationFn: async (action: ListingAction) => {
      await runAction(action, carId);
    },
    onSuccess: (_result, action) => {
      toast.success(SUCCESS_MESSAGES[action]);
      setPendingAction(null);
      for (const key of AFFECTED_QUERIES) {
        // 删掉的车再请求会得到 404：车辆详情只标记为过期，不立即重新请求
        const refetchType = action === "delete" && key === "car" ? "none" : "active";
        queryClient.invalidateQueries({ queryKey: [key], refetchType });
      }
      if (action === "delete") onDeleted?.();
    },
    onError: (error) => {
      toast.error(error.message);
      setPendingAction(null);
    },
  });

  // 三个按钮等宽、铺满一行。卡片里缩小左右内边距，窄屏上仍能放在一行
  const buttonClassName = cn("flex-1 gap-1.5", inCard ? "px-2" : "h-9");
  const confirmation = pendingAction ? CONFIRMATIONS[pendingAction] : null;

  // 已售车辆不能修改或删除（成交记录和评价都指向它），只能回看和买家的对话
  if (status === "Sold") {
    if (saleConversationId == null) return null;
    return (
      <div className="flex">
        <Button
          variant="outline"
          size="sm"
          className={buttonClassName}
          onClick={() => openConversation(saleConversationId)}
        >
          <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
          View conversation
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap gap-2">
      <Button asChild variant="outline" size="sm" className={buttonClassName}>
        <Link to={`/cars/${carId}/edit`}>
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          Edit
        </Link>
      </Button>

      {status === "Draft" ? (
        <>
          <Button
            variant="accent"
            size="sm"
            className={buttonClassName}
            onClick={() => mutation.mutate("submit")}
            disabled={mutation.isPending}
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            {inCard ? "Submit" : "Submit for Review"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className={cn(buttonClassName, "text-danger hover:bg-danger-light hover:text-danger")}
            onClick={() => setPendingAction("delete")}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Delete
          </Button>
        </>
      ) : (
        <>
          <Button
            variant="outline"
            size="sm"
            className={buttonClassName}
            onClick={() => setPendingAction("withdraw")}
          >
            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
            Withdraw
          </Button>
          <Button
            variant="outline"
            size="sm"
            className={buttonClassName}
            onClick={() => setPendingAction("sold")}
          >
            <CheckCircle className="h-3.5 w-3.5" aria-hidden="true" />
            Mark sold
          </Button>
        </>
      )}

      {confirmation && pendingAction && (
        <Dialog open onOpenChange={(open) => !open && setPendingAction(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{confirmation.title}</DialogTitle>
              <DialogDescription>{confirmation.description}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setPendingAction(null)}
                disabled={mutation.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="accent"
                onClick={() => mutation.mutate(pendingAction)}
                disabled={mutation.isPending}
              >
                {confirmation.confirmLabel}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
