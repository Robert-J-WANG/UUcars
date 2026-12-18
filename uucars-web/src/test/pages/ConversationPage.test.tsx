import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { messagesApi, ordersApi } from "@/api";
import ConversationPage from "@/pages/ConversationPage";
import { useChatStore } from "@/stores/chatStore";
import type { Message, Order } from "@/types";

vi.mock("@/api", () => ({
  ordersApi: { getById: vi.fn(), cancel: vi.fn(), close: vi.fn(), complete: vi.fn() },
  messagesApi: { list: vi.fn(), send: vi.fn(), markRead: vi.fn() },
}));

// 当前登录的用户：测试里通过修改 authState.userId 切换成买家或卖家
const authState = vi.hoisted(() => ({ userId: 2 }));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { user: { id: number } }) => unknown) =>
    selector({ user: { id: authState.userId } }),
}));

const BUYER_ID = 2;
const SELLER_ID = 10;

const order: Order = {
  id: 7,
  carId: 3,
  carTitle: "2015 Kia Cerato",
  carCoverImageUrl: null,
  carStatus: "Published",
  buyerId: BUYER_ID,
  buyerUsername: "buyer1",
  sellerId: SELLER_ID,
  sellerUsername: "seller1",
  price: 9500,
  status: "Pending",
  createdAt: "2026-12-12T00:30:00Z",
  updatedAt: "2026-12-12T00:30:00Z",
  hasReview: false,
  lastMessage: "Yes it is. Come and see it.",
  lastMessageAt: "2026-12-12T01:00:00Z",
  lastMessageSenderId: 10,
  unreadCount: 0,
};

const buyerMessage: Message = {
  id: 1,
  orderId: 7,
  senderId: BUYER_ID,
  senderUsername: "buyer1",
  body: "Is it still available?",
  createdAt: "2026-12-12T00:30:00Z",
  readAt: null,
};

const sellerReply: Message = {
  id: 2,
  orderId: 7,
  senderId: SELLER_ID,
  senderUsername: "seller1",
  body: "Yes it is. Come and see it.",
  createdAt: "2026-12-12T01:00:00Z",
  readAt: null,
};

// 通过真实的路由参数 /messages/7 渲染页面；关闭查询失败重试，错误场景不用等待
const renderPage = (entry: string | { pathname: string; state?: unknown } = "/messages/7") =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/messages/:id" element={<ConversationPage />} />
          {/* Minimise 之后到达的页面 */}
          <Route path="/cars/:id" element={<p>Car page</p>} />
          <Route path="/messages" element={<p>Inbox page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("ConversationPage", () => {
  beforeEach(() => {
    authState.userId = BUYER_ID;
    useChatStore.setState({ openConversationId: null });
    vi.mocked(ordersApi.getById).mockReset().mockResolvedValue(order);
    vi.mocked(ordersApi.cancel).mockReset().mockResolvedValue(order);
    vi.mocked(ordersApi.close).mockReset().mockResolvedValue(order);
    vi.mocked(ordersApi.complete).mockReset().mockResolvedValue(order);
    vi.mocked(messagesApi.list).mockReset().mockResolvedValue([buyerMessage, sellerReply]);
    vi.mocked(messagesApi.send).mockReset();
    vi.mocked(messagesApi.markRead).mockReset().mockResolvedValue(undefined);
  });

  it("显示车辆、交易对方、状态和每一条消息，自己发的显示 You", async () => {
    renderPage();

    expect(
      await screen.findByRole("heading", { name: "2015 Kia Cerato" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Seller: seller1")).toBeInTheDocument();
    expect(screen.getByText("Open")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Back to Messages/ })).toHaveAttribute(
      "href",
      "/messages",
    );

    expect(await screen.findByText("Is it still available?")).toBeInTheDocument();
    expect(screen.getByText("Yes it is. Come and see it.")).toBeInTheDocument();
    expect(screen.getByText(/^You ·/)).toBeInTheDocument();
    expect(screen.getByText(/^seller1 ·/)).toBeInTheDocument();
  });

  it("打开完整的对话页时，关闭右下角同一个对话的小窗；别的对话的小窗保留", async () => {
    useChatStore.setState({ openConversationId: 7 });
    const { unmount } = renderPage();
    await screen.findByRole("heading", { name: "2015 Kia Cerato" });
    expect(useChatStore.getState().openConversationId).toBeNull();
    unmount();

    useChatStore.setState({ openConversationId: 99 });
    renderPage();
    await screen.findByRole("heading", { name: "2015 Kia Cerato" });
    expect(useChatStore.getState().openConversationId).toBe(99);
  });

  it("从小窗展开进入时，Minimise 打开小窗并回到展开之前的页面", async () => {
    const user = userEvent.setup();
    renderPage({ pathname: "/messages/7", state: { from: "/cars/3" } });

    await user.click(await screen.findByRole("button", { name: "Minimise" }));

    expect(await screen.findByText("Car page")).toBeInTheDocument();
    expect(useChatStore.getState().openConversationId).toBe(7);
  });

  it("不是从小窗展开进入时，Minimise 打开小窗并回到收件箱", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Minimise" }));

    expect(await screen.findByText("Inbox page")).toBeInTheDocument();
    expect(useChatStore.getState().openConversationId).toBe(7);
  });

  it("对方发来未读消息时，打开页面就把它们标记为已读", async () => {
    renderPage();

    // 买家看到卖家的回复还没读
    await waitFor(() => expect(messagesApi.markRead).toHaveBeenCalledWith(7));
  });

  it("只有自己发的消息未读时，不调用标记已读", async () => {
    vi.mocked(messagesApi.list).mockResolvedValue([buyerMessage]);
    renderPage();

    await screen.findByText("Is it still available?");
    expect(messagesApi.markRead).not.toHaveBeenCalled();
  });

  it("发送消息：提交去掉首尾空白的正文，成功后清空输入框", async () => {
    vi.mocked(messagesApi.send).mockResolvedValue(sellerReply);
    const user = userEvent.setup();
    renderPage();

    const textbox = await screen.findByLabelText("Write a message");
    await user.type(textbox, "  Could I see it on Saturday?  ");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(messagesApi.send).toHaveBeenCalledWith(7, "Could I see it on Saturday?"),
    );
    await waitFor(() => expect(textbox).toHaveValue(""));
  });

  it("没有写消息时不发送，并提示写消息", async () => {
    const user = userEvent.setup();
    renderPage();

    await screen.findByLabelText("Write a message");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("Please write a message")).toBeInTheDocument();
    expect(messagesApi.send).not.toHaveBeenCalled();
  });

  it("买家只有 Close conversation，卖家还有 Sell to this buyer", async () => {
    const { unmount } = renderPage();
    expect(await screen.findByRole("button", { name: "Close conversation" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sell to this buyer" })).not.toBeInTheDocument();
    unmount();

    authState.userId = SELLER_ID;
    renderPage();
    expect(await screen.findByRole("button", { name: "Close conversation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sell to this buyer" })).toBeInTheDocument();
  });

  it("买家关闭对话：先确认，再调用买家的接口", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Close conversation" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Close this conversation?")).toBeInTheDocument();
    // 确认之前不会调用接口
    expect(ordersApi.cancel).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Close conversation" }));

    await waitFor(() => expect(ordersApi.cancel).toHaveBeenCalledWith(7));
    expect(ordersApi.close).not.toHaveBeenCalled();
  });

  it("卖家关闭对话：调用卖家的接口", async () => {
    authState.userId = SELLER_ID;
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Close conversation" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Close conversation" }));

    await waitFor(() => expect(ordersApi.close).toHaveBeenCalledWith(7));
    expect(ordersApi.cancel).not.toHaveBeenCalled();
  });

  it("卖家确认成交：先说明后果，确认后调用成交接口", async () => {
    authState.userId = SELLER_ID;
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Sell to this buyer" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Sell to buyer1?")).toBeInTheDocument();
    expect(within(dialog).getByText(/every other open conversation/)).toBeInTheDocument();
    expect(ordersApi.complete).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Confirm sale" }));

    await waitFor(() => expect(ordersApi.complete).toHaveBeenCalledWith(7));
  });

  it("已关闭的对话只读：显示说明，没有输入框和操作按钮", async () => {
    vi.mocked(ordersApi.getById).mockResolvedValue({ ...order, status: "Cancelled" });
    renderPage();

    expect(await screen.findByText(/This conversation is closed/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Write a message")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close conversation" })).not.toBeInTheDocument();
    // 仍然可以阅读已有的消息
    expect(await screen.findByText("Yes it is. Come and see it.")).toBeInTheDocument();
  });

  it("已成交的对话仍可以发消息，但没有关闭和成交按钮；卖家看到的对方是买家", async () => {
    authState.userId = SELLER_ID;
    vi.mocked(ordersApi.getById).mockResolvedValue({ ...order, status: "Completed" });
    renderPage();

    expect(await screen.findByText("Buyer: buyer1")).toBeInTheDocument();
    expect(screen.getByText("Sold")).toBeInTheDocument();
    expect(screen.getByLabelText("Write a message")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sell to this buyer" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close conversation" })).not.toBeInTheDocument();
  });

  it("读取对话失败（不是参与者或不存在）时显示 Conversation not found", async () => {
    vi.mocked(ordersApi.getById).mockRejectedValue(new Error("Forbidden"));
    renderPage();

    expect(await screen.findByText("Conversation not found.")).toBeInTheDocument();
    expect(messagesApi.list).not.toHaveBeenCalled();
  });
});
