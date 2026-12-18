// src/stores/chatStore.ts
import { create } from "zustand";

interface ChatState {
  // 右下角小窗里正在显示的对话 Id；null 表示小窗关闭。同一时间只开一个小窗
  openConversationId: number | null;
  open: (conversationId: number) => void;
  close: () => void;
}

// 小窗的开关是整个应用共用的界面状态：顶栏下拉列表、车辆详情页和发送第一条消息的对话框
// 都要打开它，而小窗本身挂在 Layout 里，不在它们的组件树之内，所以放在 store 里。
// 不持久化：刷新页面后小窗自然关闭
export const useChatStore = create<ChatState>()((set) => ({
  openConversationId: null,
  open: (conversationId) => set({ openConversationId: conversationId }),
  close: () => set({ openConversationId: null }),
}));
