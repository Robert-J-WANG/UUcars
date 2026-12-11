import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import OrderRow, { OrderList } from "@/components/OrderRow";
import type { Order } from "@/types";

const mockOrder: Order = {
  id: 1,
  carId: 7,
  carTitle: "2015 Kia Cerato",
  carCoverImageUrl: "https://example.com/kia.jpg",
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
  it("显示封面图、价格、状态和下单日期", () => {
    renderRow();

    expect(screen.getByRole("img", { name: "2015 Kia Cerato" })).toHaveAttribute(
      "src",
      "https://example.com/kia.jpg",
    );
    expect(screen.getByText("$9,500")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByText(/Ordered 12 Dec 2026/)).toBeInTheDocument();
  });

  it("买家视角显示卖家，卖家视角显示买家", () => {
    const { unmount } = renderRow({ perspective: "buyer" });
    expect(screen.getByText(/Seller: seller1/)).toBeInTheDocument();
    unmount();

    renderRow({ perspective: "seller" });
    expect(screen.getByText(/Buyer: buyer1/)).toBeInTheDocument();
  });

  it("订单行不链接到车辆详情页，操作按钮正常显示", () => {
    renderRow({ actions: <button type="button">Cancel</button> });

    // 下单后车辆变为 Sold，买家打开详情页会得到 404，所以订单行没有链接
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });
});
