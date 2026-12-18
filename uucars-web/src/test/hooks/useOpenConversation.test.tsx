import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { useOpenConversation } from "@/hooks/useOpenConversation";
import { useChatStore } from "@/stores/chatStore";

// jsdom 没有 matchMedia：这里按需模拟宽屏和窄屏
const setScreen = (isWide: boolean | undefined) =>
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: isWide === undefined ? undefined : () => ({ matches: isWide }),
  });

// 同时返回 hook 的结果和当前地址，用来确认有没有跳转
const renderOpenHook = () =>
  renderHook(
    () => ({ open: useOpenConversation(), path: useLocation().pathname }),
    { wrapper: ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter> },
  );

describe("useOpenConversation", () => {
  beforeEach(() => useChatStore.setState({ openConversationId: null }));
  afterEach(() => setScreen(undefined));

  it("宽屏：在小窗里打开对话，页面保持不动", () => {
    setScreen(true);
    const { result } = renderOpenHook();

    act(() => result.current.open(7));

    expect(useChatStore.getState().openConversationId).toBe(7);
    expect(result.current.path).toBe("/");
  });

  it("窄屏：放不下小窗，直接进入对话页", () => {
    setScreen(false);
    const { result } = renderOpenHook();

    act(() => result.current.open(7));

    expect(useChatStore.getState().openConversationId).toBeNull();
    expect(result.current.path).toBe("/messages/7");
  });
});
