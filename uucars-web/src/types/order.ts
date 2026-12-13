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
  buyerId: number;
  buyerUsername: string;
  sellerId: number;
  sellerUsername: string;
  price: number;
  status: OrderStatus;
  createdAt: string;
  updatedAt: string;
  hasReview: boolean; // 买家是否已评价这笔订单
}

// 对应后端 OrderCreateRequest
export interface OrderCreateRequest {
  carId: number;
}
