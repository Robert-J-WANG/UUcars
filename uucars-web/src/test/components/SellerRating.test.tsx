import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { reviewsApi } from "@/api";
import SellerRating from "@/components/SellerRating";

vi.mock("@/api", () => ({
  reviewsApi: {
    getSellerRating: vi.fn(),
  },
}));

const renderRating = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SellerRating sellerId={10} />
    </QueryClientProvider>,
  );

describe("SellerRating", () => {
  it("有评价时显示一位小数的平均分和评价数量", async () => {
    vi.mocked(reviewsApi.getSellerRating).mockResolvedValue({
      sellerId: 10,
      sellerUsername: "seller1",
      memberSince: "2026-08-01T00:00:00Z",
      averageRating: 4.5,
      totalReviews: 2,
      reviews: [],
    });
    renderRating();

    expect(await screen.findByText("4.5")).toBeInTheDocument();
    expect(screen.getByText(/2 reviews/)).toBeInTheDocument();
  });

  it("还没有评价时显示 No reviews yet", async () => {
    vi.mocked(reviewsApi.getSellerRating).mockResolvedValue({
      sellerId: 10,
      sellerUsername: "seller1",
      memberSince: "2026-08-01T00:00:00Z",
      averageRating: 0,
      totalReviews: 0,
      reviews: [],
    });
    renderRating();

    expect(await screen.findByText("No reviews yet")).toBeInTheDocument();
  });
});
