import type { CarStatus } from "./car";

// 订单表同时承担"询盘"：Pending 是未关闭的询盘，Completed 是卖家确认成交，Cancelled 是已关闭。
// 界面上分别显示为 Open、Sold、Closed（见 StatusBadge）
export const OrderStatus = {
  Pending: "Pending",
  Completed: "Completed",
  Cancelled: "Cancelled",
} as const;

export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

// 对应后端 OrderResponse
export interface Order {
  id: number;
  carId: number;
  carTitle: string;
  carCoverImageUrl: string | null; // 车辆封面图，没有图片时为 null
  carStatus: CarStatus; // 车辆当前状态：只有 Published 的车辆详情页对所有人可见
  firstMessage: string | null; // 买家发起询盘时写的第一条消息；只有订单列表会返回
  buyerId: number;
  buyerUsername: string;
  sellerId: number;
  sellerUsername: string;
  price: number; // 挂牌价：发起询盘时是当时的挂牌价，成交时更新为成交时的挂牌价
  status: OrderStatus;
  createdAt: string;
  updatedAt: string;
  hasReview: boolean; // 买家是否已评价这笔订单
}

// 对应后端 OrderCreateRequest：买家对一辆车发起询盘，并写下第一条消息
export interface OrderCreateRequest {
  carId: number;
  message: string;
}
