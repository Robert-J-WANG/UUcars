import apiClient from "./client";
import type {
  ConversationRole,
  Order,
  OrderCreateRequest,
  PagedResponse,
  ApiResponse,
} from "@/types";

export const ordersApi = {
  // 买家对一辆车发起对话：创建订单和第一条消息，返回新的对话
  create: async (data: OrderCreateRequest): Promise<Order> => {
    const response = await apiClient.post<ApiResponse<Order>>("/orders", data);
    return response.data.data!;
  },

  // 对话详情：对话页用它显示车辆、交易双方和状态；只有买家和卖家可以查看
  getById: async (id: number): Promise<Order> => {
    const response = await apiClient.get<ApiResponse<Order>>(`/orders/${id}`);
    return response.data.data!;
  },

  // 买家关闭自己发起的对话
  cancel: async (id: number): Promise<Order> => {
    const response = await apiClient.post<ApiResponse<Order>>(
      `/orders/${id}/cancel`
    );
    return response.data.data!;
  },

  // 卖家关闭对话，车辆保持在售
  close: async (id: number): Promise<Order> => {
    const response = await apiClient.post<ApiResponse<Order>>(
      `/orders/${id}/close`
    );
    return response.data.data!;
  },

  // 卖家确认把车卖给这位买家：车辆变为已售，同一辆车的其他对话自动关闭
  complete: async (id: number): Promise<Order> => {
    const response = await apiClient.post<ApiResponse<Order>>(
      `/orders/${id}/complete`
    );
    return response.data.data!;
  },

  // Messages 收件箱：我参与的全部对话，按最近一条消息的时间排序
  getMyConversations: async (
    role: ConversationRole = "all",
    page = 1,
    pageSize = 20
  ): Promise<PagedResponse<Order>> => {
    const response = await apiClient.get<ApiResponse<PagedResponse<Order>>>(
      "/orders/my-conversations",
      { params: { role, page, pageSize } }
    );
    return response.data.data!;
  },

  // 我在这辆车上未关闭的对话 Id，没有则为 null。车辆详情页据此显示 View conversation 或 Contact seller
  getOpenConversationId: async (carId: number): Promise<number | null> => {
    const response = await apiClient.get<ApiResponse<{ conversationId: number | null }>>(
      "/orders/open-conversation",
      { params: { carId } }
    );
    return response.data.data!.conversationId;
  },

  // 我还没读的消息总数：顶栏 Messages 图标上的红标
  getUnreadCount: async (): Promise<number> => {
    const response = await apiClient.get<ApiResponse<{ count: number }>>(
      "/orders/unread-count"
    );
    return response.data.data!.count;
  },

  // 我的购买和我的销售只展示已完成的交易，所以传 status=Completed
  getMyPurchases: async (
    page = 1,
    pageSize = 20
  ): Promise<PagedResponse<Order>> => {
    const response = await apiClient.get<ApiResponse<PagedResponse<Order>>>(
      "/orders/my-purchases",
      { params: { page, pageSize, status: "Completed" } }
    );
    return response.data.data!;
  },

  getMySales: async (
    page = 1,
    pageSize = 20
  ): Promise<PagedResponse<Order>> => {
    const response = await apiClient.get<ApiResponse<PagedResponse<Order>>>(
      "/orders/my-sales",
      { params: { page, pageSize, status: "Completed" } }
    );
    return response.data.data!;
  },
};
