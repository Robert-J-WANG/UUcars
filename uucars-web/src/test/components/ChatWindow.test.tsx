import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { messagesApi, ordersApi } from "@/api";
import ChatWindow from "@/components/ChatWindow";
import { useChatStore } from "@/stores/chatStore";
import type { Message, Order } from "@/types";

vi.mock("@/api", () => ({
  ordersApi: { getById: vi.fn() },
  messagesApi: { list: vi.fn(), send: vi.fn(), markRead: vi.fn() },
}));

// 当前登录的用户：userId 为 null 表示已退出登录
const authState = vi.hoisted(() => ({ userId: 2 as number | null }));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { user: { id: number } | null }) => unknown) =>
    selector({ user: authState.userId === null ? null : { id: authState.userId } }),
}));

const order: Order = {
  id: 7,
  carId: 3,
  carTitle: "2015 Kia Cerato",
  carCoverImageUrl: null,
  carStatus: "Published",
  buyerId: 2,
  buyerUsername: "me",
  sellerId: 10,
  sellerUsername: "seller1",
  price: 9500,
  status: "Pending",
  createdAt: "2026-12-10T00:30:00Z",
  updatedAt: "2026-12-10T00:30:00Z",
  hasReview: false,
  lastMessage: "Yes it is.",
  lastMessageAt: "2026-12-12T01:00:00Z",
  lastMessageSenderId: 10,
  unreadCount: 0,
};

const message: Message = {
  id: 1,
  orderId: 7,
  senderId: 10,
  senderUsername: "seller1",
  body: "Yes it is. Come and see it.",
  createdAt: "2026-12-12T01:00:00Z",
  readAt: "2026-12-12T01:05:00Z",
};

// 显示当前地址和路由状态，用来确认"展开"带上了展开之前的页面
function CurrentLocation() {
  const location = useLocation();
  return (
    <p data-testid="location">
      {location.pathname} {JSON.stringify(location.state)}
    </p>
  );
}

const renderWindow = (initialEntry = "/") =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <ChatWindow />
        <CurrentLocation />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("ChatWindow", () => {
  beforeEach(() => {
    authState.userId = 2;
    useChatStore.setState({ openConversationId: null });
    vi.mocked(ordersApi.getById).mockReset().mockResolvedValue(order);
    vi.mocked(messagesApi.list).mockReset().mockResolvedValue([message]);
    vi.mocked(messagesApi.send).mockReset();
    vi.mocked(messagesApi.markRead).mockReset().mockResolvedValue(undefined);
  });

  it("没有打开的对话时什么也不显示，也不请求数据", () => {
    renderWindow();

    expect(screen.queryByRole("region", { name: "Conversation" })).not.toBeInTheDocument();
    expect(ordersApi.getById).not.toHaveBeenCalled();
  });

  it("显示对方、车辆标题和消息，并提供进入完整对话页的链接", async () => {
    useChatStore.setState({ openConversationId: 7 });
    renderWindow();

    // 买家看到的对方是卖家
    expect(await screen.findByText("seller1")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "2015 Kia Cerato" })).toHaveAttribute("href", "/cars/3");
    expect(await screen.findByText("Yes it is. Come and see it.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/messages/7",
    );
    expect(ordersApi.getById).toHaveBeenCalledWith(7);
    // 小窗只用来阅读和回复，不提供关闭对话和成交
    expect(screen.queryByRole("button", { name: /Close conversation/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sell to/ })).not.toBeInTheDocument();
  });

  it("点击展开进入完整对话页，并记下展开之前所在的页面", async () => {
    useChatStore.setState({ openConversationId: 7 });
    const user = userEvent.setup();
    renderWindow("/cars/3?tab=photos");

    await user.click(await screen.findByRole("link", { name: "Open full conversation" }));

    expect(screen.getByTestId("location")).toHaveTextContent(
      '/messages/7 {"from":"/cars/3?tab=photos"}',
    );
  });

  it("点击关闭按钮关闭小窗", async () => {
    useChatStore.setState({ openConversationId: 7 });
    const user = userEvent.setup();
    renderWindow();

    await user.click(await screen.findByRole("button", { name: "Close chat window" }));

    expect(useChatStore.getState().openConversationId).toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Conversation" })).not.toBeInTheDocument(),
    );
  });

  it("在小窗里发送消息", async () => {
    useChatStore.setState({ openConversationId: 7 });
    vi.mocked(messagesApi.send).mockResolvedValue(message);
    const user = userEvent.setup();
    renderWindow();

    await user.type(await screen.findByLabelText("Write a message"), "See you Saturday");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(messagesApi.send).toHaveBeenCalledWith(7, "See you Saturday"));
  });

  it("已关闭的对话在小窗里只读", async () => {
    useChatStore.setState({ openConversationId: 7 });
    vi.mocked(ordersApi.getById).mockResolvedValue({ ...order, status: "Cancelled" });
    renderWindow();

    expect(await screen.findByRole("status")).toHaveTextContent("This conversation is closed");
    expect(screen.queryByLabelText("Write a message")).not.toBeInTheDocument();
  });

  it("对话不存在或不是参与者时显示 Conversation not found", async () => {
    useChatStore.setState({ openConversationId: 7 });
    vi.mocked(ordersApi.getById).mockRejectedValue(new Error("Forbidden"));
    renderWindow();

    expect(await screen.findByText("Conversation not found.")).toBeInTheDocument();
  });

  it("退出登录后自动关闭小窗", async () => {
    authState.userId = null;
    useChatStore.setState({ openConversationId: 7 });
    renderWindow();

    await waitFor(() => expect(useChatStore.getState().openConversationId).toBeNull());
    expect(ordersApi.getById).not.toHaveBeenCalled();
  });
});
