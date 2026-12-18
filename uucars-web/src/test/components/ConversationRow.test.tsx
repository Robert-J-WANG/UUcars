import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import ConversationRow from "@/components/ConversationRow";
import { OrderList } from "@/components/OrderRow";
import type { Order } from "@/types";

const BUYER_ID = 2;
const SELLER_ID = 10;

// 最新消息是卖家发的，一天前
const mockOrder: Order = {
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
  createdAt: "2026-12-10T00:30:00Z",
  updatedAt: "2026-12-10T00:30:00Z",
  hasReview: false,
  lastMessage: "Could I see it on Saturday?",
  lastMessageAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  lastMessageSenderId: SELLER_ID,
  unreadCount: 0,
};

// 显示当前地址，用来确认点击有没有触发页面跳转
function CurrentPath() {
  return <p data-testid="path">{useLocation().pathname}</p>;
}

const renderRow = (
  order: Order = mockOrder,
  currentUserId = BUYER_ID,
  props: Partial<Parameters<typeof ConversationRow>[0]> = {},
) =>
  render(
    <MemoryRouter>
      <OrderList>
        <ConversationRow order={order} currentUserId={currentUserId} {...props} />
      </OrderList>
      <CurrentPath />
    </MemoryRouter>,
  );

describe("ConversationRow", () => {
  it("整行是进入对话页的链接；第一行是对方的名字加车辆标题，第二行是最新消息和多久之前", () => {
    renderRow();

    expect(screen.getByRole("link")).toHaveAttribute("href", "/messages/7");
    // 买家看到的对方是卖家
    expect(screen.getByText("seller1 · 2015 Kia Cerato")).toBeInTheDocument();
    expect(screen.getByText("Could I see it on Saturday?")).toBeInTheDocument();
    expect(screen.getByText("· 2 h")).toBeInTheDocument();
  });

  it("卖家看到的对方是买家", () => {
    renderRow(mockOrder, SELLER_ID);

    expect(screen.getByText("buyer1 · 2015 Kia Cerato")).toBeInTheDocument();
  });

  it("最新一条是自己发的，预览前面加 You:", () => {
    const { unmount } = renderRow({ ...mockOrder, lastMessageSenderId: BUYER_ID }, BUYER_ID);
    expect(screen.getByText("You: Could I see it on Saturday?")).toBeInTheDocument();
    unmount();

    // 同一条消息，对方看到的没有前缀
    renderRow({ ...mockOrder, lastMessageSenderId: BUYER_ID }, SELLER_ID);
    expect(screen.getByText("Could I see it on Saturday?")).toBeInTheDocument();
  });

  it("有未读消息时显示圆点（条数只给读屏软件读），没有时不显示", () => {
    const { unmount } = renderRow({ ...mockOrder, unreadCount: 3 });
    expect(screen.getByText("3 unread")).toBeInTheDocument();
    unmount();

    renderRow();
    expect(screen.queryByText(/unread/)).not.toBeInTheDocument();
  });

  it("完整样式显示角色和状态：买家 Buying，成交后 Purchased；卖家 Selling 和 Sold；关闭 Closed", () => {
    const completed: Order = { ...mockOrder, status: "Completed" };
    const { unmount } = renderRow(completed, BUYER_ID);
    expect(screen.getByText("Buying")).toBeInTheDocument();
    expect(screen.getByText("Purchased")).toBeInTheDocument();
    unmount();

    const sellerView = renderRow(completed, SELLER_ID);
    expect(screen.getByText("Selling")).toBeInTheDocument();
    expect(screen.getByText("Sold")).toBeInTheDocument();
    sellerView.unmount();

    renderRow({ ...mockOrder, status: "Cancelled" });
    expect(screen.getByText("Closed")).toBeInTheDocument();
  });

  it("紧凑样式（顶栏下拉面板）不显示角色和状态", () => {
    renderRow(mockOrder, BUYER_ID, { compact: true });

    expect(screen.getByText("seller1 · 2015 Kia Cerato")).toBeInTheDocument();
    expect(screen.queryByText("Buying")).not.toBeInTheDocument();
    expect(screen.queryByText("Open")).not.toBeInTheDocument();
  });

  it("传入 onOpen 时，点击整行调用它，并且不跳转页面", async () => {
    const onOpen = vi.fn();
    const user = userEvent.setup();
    renderRow(mockOrder, BUYER_ID, { compact: true, onOpen });

    await user.click(screen.getByRole("link"));

    expect(onOpen).toHaveBeenCalledWith(7);
    // 地址仍然是起始的 "/"，没有跳转到对话页
    expect(screen.getByTestId("path").textContent).toBe("/");
  });

  it("没有传 onOpen 时，点击整行是普通的链接跳转", async () => {
    const user = userEvent.setup();
    renderRow();

    await user.click(screen.getByRole("link"));

    expect(screen.getByTestId("path")).toHaveTextContent("/messages/7");
  });

  it("按住 Ctrl 点击时保持链接的默认行为，不调用 onOpen（用于在新标签页打开）", () => {
    const onOpen = vi.fn();
    render(
      <MemoryRouter>
        {/* 父元素取消默认行为，避免 jsdom 报告"未实现导航" */}
        <div onClick={(event) => event.preventDefault()}>
          <OrderList>
            <ConversationRow order={mockOrder} currentUserId={BUYER_ID} onOpen={onOpen} />
          </OrderList>
        </div>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("link"), { ctrlKey: true });

    expect(onOpen).not.toHaveBeenCalled();
  });

  it("还没有消息的旧对话不显示预览，仍可以进入", () => {
    renderRow({ ...mockOrder, lastMessage: null, lastMessageAt: null, lastMessageSenderId: null });

    expect(screen.queryByText("Could I see it on Saturday?")).not.toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/messages/7");
  });
});
