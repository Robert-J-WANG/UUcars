import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import OrderRow, { OrderList } from "@/components/OrderRow";
import type { Order } from "@/types";

const mockOrder: Order = {
  id: 1,
  carId: 7,
  carTitle: "2015 Kia Cerato",
  carCoverImageUrl: "https://example.com/kia.jpg",
  carStatus: "Sold",
  firstMessage: "Is it still available?",
  buyerId: 2,
  buyerUsername: "buyer1",
  sellerId: 10,
  sellerUsername: "seller1",
  price: 9500,
  status: "Completed",
  createdAt: "2026-12-12T00:30:00Z",
  updatedAt: "2026-12-12T00:30:00Z",
  hasReview: false,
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
  it("显示封面图、挂牌价、状态和询盘日期", () => {
    renderRow();

    expect(screen.getByRole("img", { name: "2015 Kia Cerato" })).toHaveAttribute(
      "src",
      "https://example.com/kia.jpg",
    );
    expect(screen.getByText("$9,500")).toBeInTheDocument();
    expect(screen.getByText(/Enquired 12 Dec 2026/)).toBeInTheDocument();
  });

  it("买家视角显示卖家，卖家视角显示买家", () => {
    const { unmount } = renderRow({ perspective: "buyer" });
    expect(screen.getByText(/Seller: seller1/)).toBeInTheDocument();
    unmount();

    renderRow({ perspective: "seller" });
    expect(screen.getByText(/Buyer: buyer1/)).toBeInTheDocument();
  });

  it("显示买家发起询盘时写的第一条消息；没有消息时不显示", () => {
    const { unmount } = renderRow();
    expect(screen.getByText(/Is it still available\?/)).toBeInTheDocument();
    unmount();

    renderRow({ order: { ...mockOrder, firstMessage: null } });
    expect(screen.queryByText(/Is it still available\?/)).not.toBeInTheDocument();
  });

  it("车辆仍在售时标题链接到车辆详情页，其余状态不是链接，操作按钮正常显示", () => {
    const { unmount } = renderRow({
      order: { ...mockOrder, status: "Pending", carStatus: "Published" },
    });
    expect(screen.getByRole("link", { name: "2015 Kia Cerato" })).toHaveAttribute(
      "href",
      "/cars/7",
    );
    unmount();

    // 车辆已卖出，详情页只对车主和 Admin 开放，买家点进去会得到 404，所以没有链接
    renderRow({ actions: <button type="button">Withdraw</button> });
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Withdraw" })).toBeInTheDocument();
  });

  it("询盘状态显示为 Open、Closed；成交的询盘买家看到 Purchased，卖家看到 Sold", () => {
    const { unmount } = renderRow({ order: { ...mockOrder, status: "Pending" } });
    expect(screen.getByText("Open")).toBeInTheDocument();
    unmount();

    const closed = renderRow({ order: { ...mockOrder, status: "Cancelled" } });
    expect(screen.getByText("Closed")).toBeInTheDocument();
    closed.unmount();

    const buyerView = renderRow({ perspective: "buyer" });
    expect(screen.getByText("Purchased")).toBeInTheDocument();
    buyerView.unmount();

    renderRow({ perspective: "seller" });
    expect(screen.getByText("Sold")).toBeInTheDocument();
  });
});
