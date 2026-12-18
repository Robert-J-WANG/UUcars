import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import OrderRow, { OrderList } from "@/components/OrderRow";
import type { Order } from "@/types";

// My Purchases 和 My Sales 里的成交记录行：只展示已完成的交易
const mockOrder: Order = {
  id: 1,
  carId: 7,
  carTitle: "2015 Kia Cerato",
  carCoverImageUrl: "https://example.com/kia.jpg",
  carStatus: "Sold",
  buyerId: 2,
  buyerUsername: "buyer1",
  sellerId: 10,
  sellerUsername: "seller1",
  price: 9500,
  status: "Completed",
  createdAt: "2026-12-10T00:30:00Z",
  updatedAt: "2026-12-12T00:30:00Z",
  hasReview: false,
  lastMessage: "See you on Saturday",
  lastMessageAt: "2026-12-11T00:30:00Z",
  lastMessageSenderId: null,
  unreadCount: 0,
};

const renderRow = (props: Partial<Parameters<typeof OrderRow>[0]> = {}) =>
  render(
    <MemoryRouter>
      <OrderList>
        <OrderRow order={mockOrder} perspective="buyer" {...props} />
      </OrderList>
    </MemoryRouter>,
  );

describe("OrderRow", () => {
  it("显示封面图、成交价和成交日期", () => {
    renderRow();

    expect(screen.getByRole("img", { name: "2015 Kia Cerato" })).toHaveAttribute(
      "src",
      "https://example.com/kia.jpg",
    );
    expect(screen.getByText("$9,500")).toBeInTheDocument();
    // 成交日期取订单完成的时间，不是对话开始的时间
    expect(screen.getByText(/Completed 12 Dec 2026/)).toBeInTheDocument();
  });

  it("买家视角显示卖家和 Purchased，卖家视角显示买家和 Sold", () => {
    const { unmount } = renderRow({ perspective: "buyer" });
    expect(screen.getByText(/Seller: seller1/)).toBeInTheDocument();
    expect(screen.getByText("Purchased")).toBeInTheDocument();
    unmount();

    renderRow({ perspective: "seller" });
    expect(screen.getByText(/Buyer: buyer1/)).toBeInTheDocument();
    expect(screen.getByText("Sold")).toBeInTheDocument();
  });

  it("车辆已卖出，标题不是链接；可以通过 Conversation 链接回看聊天记录", () => {
    renderRow();

    // 已卖出的车详情页只对车主和 Admin 开放，所以标题没有链接
    expect(screen.queryByRole("link", { name: "2015 Kia Cerato" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Conversation" })).toHaveAttribute(
      "href",
      "/messages/1",
    );
  });

  it("显示页面传入的操作按钮", () => {
    renderRow({ actions: <button type="button">Review seller</button> });

    expect(screen.getByRole("button", { name: "Review seller" })).toBeInTheDocument();
  });
});
