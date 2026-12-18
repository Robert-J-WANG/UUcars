// 对应后端 MessageResponse：对话里的一条消息
export interface Message {
  id: number;
  orderId: number;
  senderId: number;
  senderUsername: string;
  body: string;
  createdAt: string;
  readAt: string | null; // 接收方读取的时间，null 表示对方还没有读
}
