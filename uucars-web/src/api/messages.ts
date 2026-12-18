import apiClient from "./client";
import type { ApiResponse, Message } from "@/types";

// 对话里的消息：路径都挂在 /orders/{orderId}/messages 下面。
// 只有这个对话的买家和卖家可以访问，其他人会得到 403
export const messagesApi = {
  // 一个对话里的全部消息，按发送时间从早到晚
  list: async (orderId: number): Promise<Message[]> => {
    const response = await apiClient.get<ApiResponse<Message[]>>(
      `/orders/${orderId}/messages`
    );
    return response.data.data!;
  },

  send: async (orderId: number, body: string): Promise<Message> => {
    const response = await apiClient.post<ApiResponse<Message>>(
      `/orders/${orderId}/messages`,
      { body }
    );
    return response.data.data!;
  },

  // 把对方发给我、我还没读的消息标记为已读
  markRead: async (orderId: number): Promise<void> => {
    await apiClient.post(`/orders/${orderId}/messages/read`);
  },
};
