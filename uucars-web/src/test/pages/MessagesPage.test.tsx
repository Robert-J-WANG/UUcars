import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { ordersApi } from "@/api";
import MessagesPage from "@/pages/MessagesPage";
import type { Order, PagedResponse } from "@/types";

vi.mock("@/api", () => ({
  ordersApi: { getMyConversations: vi.fn() },
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { user: { id: number } }) => unknown) =>
    selector({ user: { id: 2 } }),
}));

const buying: Order = {
  id: 1,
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
  unreadCount: 2,
};

const selling: Order = {
  ...buying,
  id: 2,
  carTitle: "2013 Mazda 6",
  buyerId: 3,
  buyerUsername: "buyer2",
  sellerId: 2,
  sellerUsername: "me",
  lastMessage: "Can I view it?",
  unreadCount: 0,
};

const page = (items: Order[]): PagedResponse<Order> => ({
  items,
  totalCount: items.length,
  page: 1,
  pageSize: 10,
  totalPages: 1,
});

const renderPage = (initialEntry = "/messages") =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <MessagesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("MessagesPage", () => {
  beforeEach(() => {
    vi.mocked(ordersApi.getMyConversations).mockReset();
  });

  it("显示我参与的全部对话：买家的和卖家的在同一个列表里", async () => {
    vi.mocked(ordersApi.getMyConversations).mockResolvedValue(page([buying, selling]));
    renderPage();

    // 每行是"对方的名字 · 车辆标题"：我买的车对方是卖家，我卖的车对方是买家
    expect(await screen.findByText("seller1 · 2015 Kia Cerato")).toBeInTheDocument();
    expect(screen.getByText("buyer2 · 2013 Mazda 6")).toBeInTheDocument();
    expect(screen.getByText("2 conversations")).toBeInTheDocument();
    // 默认请求全部角色的第 1 页
    expect(ordersApi.getMyConversations).toHaveBeenCalledWith("all", 1, 10);
  });

  it("点击 Selling 筛选后，按 selling 重新请求，并标记按钮为选中", async () => {
    vi.mocked(ordersApi.getMyConversations).mockResolvedValue(page([buying, selling]));
    const user = userEvent.setup();
    renderPage();

    await screen.findByText("seller1 · 2015 Kia Cerato");
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "Selling" }));

    await waitFor(() =>
      expect(ordersApi.getMyConversations).toHaveBeenCalledWith("selling", 1, 10),
    );
    expect(screen.getByRole("button", { name: "Selling" })).toHaveAttribute("aria-pressed", "true");
  });

  it("地址里的 role 参数决定初始筛选；不认识的值按 all 处理", async () => {
    vi.mocked(ordersApi.getMyConversations).mockResolvedValue(page([selling]));
    const { unmount } = renderPage("/messages?role=buying");
    await waitFor(() =>
      expect(ordersApi.getMyConversations).toHaveBeenCalledWith("buying", 1, 10),
    );
    unmount();

    renderPage("/messages?role=admin");
    await waitFor(() =>
      expect(ordersApi.getMyConversations).toHaveBeenLastCalledWith("all", 1, 10),
    );
  });

  it("没有对话时显示空状态", async () => {
    vi.mocked(ordersApi.getMyConversations).mockResolvedValue(page([]));
    renderPage();

    expect(await screen.findByText("No messages yet")).toBeInTheDocument();
  });

  it("直接打开收件箱时没有站内的上一页，返回入口是指向车辆列表的 Browse cars 链接", async () => {
    vi.mocked(ordersApi.getMyConversations).mockResolvedValue(page([buying]));
    renderPage();

    expect(await screen.findByRole("link", { name: "Browse cars" })).toHaveAttribute(
      "href",
      "/cars",
    );
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
  });

  it("从站内的另一个页面进入时，Back 回到那个页面", async () => {
    vi.mocked(ordersApi.getMyConversations).mockResolvedValue(page([buying]));
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/cars/7"]}>
          <Routes>
            <Route
              path="/cars/:id"
              element={
                <>
                  <p>Car page</p>
                  <Link to="/messages">Open messages</Link>
                </>
              }
            />
            <Route path="/messages" element={<MessagesPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // 通过站内链接进入收件箱，这样就有了上一页
    await user.click(screen.getByRole("link", { name: "Open messages" }));
    await user.click(await screen.findByRole("button", { name: "Back" }));

    expect(await screen.findByText("Car page")).toBeInTheDocument();
  });
});
