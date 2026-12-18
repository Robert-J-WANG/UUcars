import type { CarStatus } from "./car";

// 订单表同时承担"对话"：Pending 是进行中的对话，Completed 是卖家确认成交，Cancelled 是已关闭。
// 界面上分别显示为 Open、Sold、Closed（见 StatusBadge）
export const OrderStatus = {
  Pending: "Pending",
  Completed: "Completed",
  Cancelled: "Cancelled",
} as const;

export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

// Messages 收件箱的角色筛选，对应后端 ConversationRoles
export type ConversationRole = "all" | "buying" | "selling";

// 对应后端 OrderResponse
export interface Order {
  id: number;
  carId: number;
  carTitle: string;
  carCoverImageUrl: string | null; // 车辆封面图，没有图片时为 null
  carStatus: CarStatus; // 车辆当前状态：只有 Published 的车辆详情页对所有人可见
  buyerId: number;
  buyerUsername: string;
  sellerId: number;
  sellerUsername: string;
  price: number; // 挂牌价：发起对话时是当时的挂牌价，成交时更新为成交时的挂牌价
  status: OrderStatus;
  createdAt: string;
  updatedAt: string;
  hasReview: boolean; // 买家是否已评价这笔订单
  lastMessage: string | null; // 对话里最新的一条消息；没有消息时为 null
  lastMessageAt: string | null; // 最新消息的发送时间
  lastMessageSenderId: number | null; // 最新消息的发送人；和当前用户相同时，预览里显示 "You:"
  unreadCount: number; // 这个对话里，我还没读的消息条数（对方发的）；只有列表和详情会返回
}

// 对应后端 OrderCreateRequest：买家对一辆车发起对话，并写下第一条消息
export interface OrderCreateRequest {
  carId: number;
  message: string;
}
