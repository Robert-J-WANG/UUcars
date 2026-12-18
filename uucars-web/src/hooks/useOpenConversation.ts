// src/hooks/useOpenConversation.ts
import { useNavigate } from "react-router-dom";
import { useChatStore } from "@/stores/chatStore";

// 和 Tailwind 的 md 断点一致：宽度达到 768px 才有地方放右下角的小窗
const WIDE_SCREEN_QUERY = "(min-width: 768px)";

// 打开一个对话：宽屏在右下角的小窗里打开，当前页面原样保留；
// 窄屏放不下小窗，直接进入完整的对话页。
// 顶栏下拉列表、车辆详情页和发送第一条消息的对话框共用这个判断
export function useOpenConversation() {
  const navigate = useNavigate();
  const openChat = useChatStore((state) => state.open);

  return (conversationId: number) => {
    // 测试环境（jsdom）没有 matchMedia，按窄屏处理
    const isWide = window.matchMedia?.(WIDE_SCREEN_QUERY).matches ?? false;
    if (isWide) {
      openChat(conversationId);
    } else {
      navigate(`/messages/${conversationId}`);
    }
  };
}
