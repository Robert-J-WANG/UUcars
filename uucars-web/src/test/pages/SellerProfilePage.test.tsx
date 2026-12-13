import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { reviewsApi } from "@/api";
import SellerProfilePage from "@/pages/SellerProfilePage";

vi.mock("@/api", () => ({
  reviewsApi: {
    getSellerRating: vi.fn(),
  },
}));

// 通过真实的路由参数 /sellers/10 渲染页面
const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/sellers/10"]}>
        <Routes>
          <Route path="/sellers/:id" element={<SellerProfilePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("SellerProfilePage", () => {
  it("显示卖家信息、评分和每一条评价", async () => {
    vi.mocked(reviewsApi.getSellerRating).mockResolvedValue({
      sellerId: 10,
      sellerUsername: "seller1",
      memberSince: "2026-08-01T00:00:00Z",
      averageRating: 4.5,
      totalReviews: 2,
      reviews: [
        {
          id: 2,
          orderId: 2,
          reviewerId: 2,
          reviewerUsername: "buyer1",
          carTitle: "2015 Kia Cerato",
          rating: 4,
          comment: "Smooth sale",
          createdAt: "2026-12-12T00:30:00Z",
        },
        {
          id: 1,
          orderId: 1,
          reviewerId: 3,
          reviewerUsername: "buyer2",
          carTitle: "2013 Mazda 6",
          rating: 5,
          comment: null,
          createdAt: "2026-11-01T00:30:00Z",
        },
      ],
    });
    renderPage();

    expect(
      await screen.findByRole("heading", { name: "seller1" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Member since August 2026/)).toBeInTheDocument();
    expect(screen.getByText("4.5")).toBeInTheDocument();

    // 每条评价：评价人、星级、评论和对应的车
    expect(screen.getByText("buyer1")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "4 out of 5 stars" })).toBeInTheDocument();
    expect(screen.getByText("Smooth sale")).toBeInTheDocument();
    expect(screen.getByText("Bought 2013 Mazda 6")).toBeInTheDocument();
  });

  it("还没有评价时显示空状态", async () => {
    vi.mocked(reviewsApi.getSellerRating).mockResolvedValue({
      sellerId: 10,
      sellerUsername: "seller1",
      memberSince: "2026-08-01T00:00:00Z",
      averageRating: 0,
      totalReviews: 0,
      reviews: [],
    });
    renderPage();

    expect(
      await screen.findByRole("heading", { name: "No reviews yet" }),
    ).toBeInTheDocument();
  });
});
