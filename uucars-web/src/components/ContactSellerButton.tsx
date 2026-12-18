// src/components/ContactSellerButton.tsx
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MessageSquare } from "lucide-react";
import { ordersApi } from "@/api";
import ContactSellerDialog from "@/components/ContactSellerDialog";
import { Button } from "@/components/ui/button";
import { useOpenConversation } from "@/hooks/useOpenConversation";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";
import type { CarDetail } from "@/types";

interface ContactSellerButtonProps {
  car: Pick<CarDetail, "id" | "title" | "price" | "sellerUsername">;
  // 放在车辆卡片里时空间较小，用更矮、内边距更窄的按钮
  inCard?: boolean;
}

// 买家对一辆在售车辆的按钮：还没聊过是 Contact seller（打开对话框发第一条消息），
// 已经有未结束的对话是 View conversation。车辆详情页和收藏页共用。
// 是否显示由父组件决定：车主和 Admin 不能联系卖家，不在售的车也不能
export default function ContactSellerButton({ car, inCard = false }: ContactSellerButtonProps) {
  const userId = useAuthStore((state) => state.user?.id);
  const openConversation = useOpenConversation();
  const [dialogOpen, setDialogOpen] = useState(false);

  // 当前用户在这辆车上是否已有未关闭的对话：有的话换成 View conversation，
  // 避免再发起一个对话被后端拒绝。车辆接口只返回车辆本身的信息，所以单独查询
  const { data: openConversationId, isLoading } = useQuery({
    // key 里带用户 Id：结果是当前用户自己的对话，不能被换账号后的用户复用
    queryKey: ["open-conversation", userId, car.id],
    queryFn: () => ordersApi.getOpenConversationId(car.id),
    enabled: userId !== undefined,
  });

  return (
    <>
      <Button
        variant="accent"
        size="sm"
        className={cn("flex-1 gap-1.5", inCard ? "px-2" : "h-9")}
        // 查询结果到达之前先禁用，避免已有对话的买家又打开发送对话框
        disabled={isLoading}
        onClick={() =>
          openConversationId != null
            ? openConversation(openConversationId)
            : setDialogOpen(true)
        }
      >
        <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
        {openConversationId != null ? "View conversation" : "Contact seller"}
      </Button>

      {/* 联系卖家（发起对话）：打开时渲染、关闭时卸载 */}
      {dialogOpen && <ContactSellerDialog car={car} onClose={() => setDialogOpen(false)} />}
    </>
  );
}
