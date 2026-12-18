import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ordersApi } from "@/api";
import MessagesMenu from "@/components/MessagesMenu";
import { useChatStore } from "@/stores/chatStore";
import type { Order, PagedResponse } from "@/types";

vi.mock("@/api", () => ({
  ordersApi: { getUnreadCount: vi.fn(), getMyConversations: vi.fn() },
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { user: { id: number } }) => unknown) =>
    selector({ user: { id: 2 } }),
}));

const conversation: Order = {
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
  lastMessageAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  lastMessageSenderId: 10,
  unreadCount: 1,
};

const page = (items: Order[]): PagedResponse<Order> => ({
  items,
  totalCount: items.length,
  page: 1,
  pageSize: 8,
  totalPages: 1,
});

const renderMenu = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <MessagesMenu />
      </MemoryRouter>
    </QueryClientProvider>,
  );

// 同一个组件会渲染两个图标：小屏幕上的链接和大屏幕上的按钮（靠样式切换显示）。
// jsdom 不执行样式，所以这里按角色分别取：按钮是大屏幕的下拉入口
const menuButton = () => screen.getByRole("button", { name: /^Messages/ });

// 点击对话时，宽屏在右下角小窗里打开；jsdom 没有 matchMedia，这里模拟宽屏
const setWideScreen = (isWide: boolean) =>
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: isWide ? () => ({ matches: true }) : undefined,
  });

describe("MessagesMenu", () => {
  afterEach(() => setWideScreen(false));

  beforeEach(() => {
    useChatStore.setState({ openConversationId: null });
    setWideScreen(true);
    vi.mocked(ordersApi.getUnreadCount).mockReset().mockResolvedValue(3);
    vi.mocked(ordersApi.getMyConversations).mockReset().mockResolvedValue(page([conversation]));
  });

  it("图标上显示未读消息总数，读屏软件读出 Messages (3 unread)", async () => {
    renderMenu();

    expect(await screen.findByRole("button", { name: "Messages (3 unread)" })).toBeInTheDocument();
    // 小屏幕的链接和大屏幕的按钮都带这个红标
    expect(screen.getByRole("link", { name: "Messages (3 unread)" })).toHaveAttribute(
      "href",
      "/messages",
    );
  });

  it("没有未读消息时没有红标", async () => {
    vi.mocked(ordersApi.getUnreadCount).mockResolvedValue(0);
    renderMenu();

    await waitFor(() => expect(ordersApi.getUnreadCount).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Messages" })).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("未读超过 99 条显示 99+", async () => {
    vi.mocked(ordersApi.getUnreadCount).mockResolvedValue(150);
    renderMenu();

    // 红标在两个图标上各有一份，显示的都是 99+
    expect((await screen.findAllByText("99+")).length).toBeGreaterThan(0);
  });

  it("打开之前不请求对话列表，点开后显示最近的对话和进入完整页面的链接", async () => {
    const user = userEvent.setup();
    renderMenu();

    await screen.findByRole("button", { name: "Messages (3 unread)" });
    expect(ordersApi.getMyConversations).not.toHaveBeenCalled();

    await user.click(menuButton());

    expect(await screen.findByText("seller1 · 2015 Kia Cerato")).toBeInTheDocument();
    expect(screen.getByText("Yes it is.")).toBeInTheDocument();
    expect(ordersApi.getMyConversations).toHaveBeenCalledWith("all", 1, 8);
    expect(screen.getByRole("link", { name: "See all in Messages" })).toHaveAttribute(
      "href",
      "/messages",
    );
  });

  it("没有对话时显示空状态", async () => {
    vi.mocked(ordersApi.getMyConversations).mockResolvedValue(page([]));
    const user = userEvent.setup();
    renderMenu();

    await user.click(menuButton());

    expect(await screen.findByText("No messages yet")).toBeInTheDocument();
  });

  it("按 Esc 关闭面板", async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.click(menuButton());
    expect(await screen.findByText("seller1 · 2015 Kia Cerato")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByText("seller1 · 2015 Kia Cerato")).not.toBeInTheDocument(),
    );
  });

  it("点击一个对话：关闭面板，并在右下角小窗里打开这个对话", async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.click(menuButton());
    await user.click(await screen.findByText("seller1 · 2015 Kia Cerato"));

    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "See all in Messages" })).not.toBeInTheDocument(),
    );
    expect(useChatStore.getState().openConversationId).toBe(7);
  });
});
