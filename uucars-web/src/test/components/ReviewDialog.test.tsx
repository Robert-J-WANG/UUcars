import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { reviewsApi } from "@/api";
import ReviewDialog from "@/components/ReviewDialog";
import type { Order, Review } from "@/types";

// 测试时不发送真实请求，用 Mock 函数检查提交的数据
vi.mock("@/api", () => ({
  reviewsApi: {
    create: vi.fn(),
  },
}));

const mockOrder: Order = {
  id: 5,
  carId: 7,
  carTitle: "2015 Kia Cerato",
  carCoverImageUrl: null,
  carStatus: "Sold",
  buyerId: 2,
  buyerUsername: "buyer1",
  sellerId: 10,
  sellerUsername: "seller1",
  price: 9500,
  status: "Completed",
  createdAt: "2026-12-12T00:30:00Z",
  updatedAt: "2026-12-12T00:30:00Z",
  hasReview: false,
  lastMessage: null,
  lastMessageAt: null,
  lastMessageSenderId: null,
  unreadCount: 0,
};

const renderDialog = (onClose = vi.fn()) => {
  // 每个测试使用新的 QueryClient，缓存互不影响
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <ReviewDialog order={mockOrder} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
};

describe("ReviewDialog", () => {
  beforeEach(() => {
    vi.mocked(reviewsApi.create).mockReset();
  });

  it("没有选择评分时不提交，并提示选择评分", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.click(screen.getByRole("button", { name: "Submit review" }));

    expect(await screen.findByText("Please choose a rating")).toBeInTheDocument();
    expect(reviewsApi.create).not.toHaveBeenCalled();
  });

  it("选择评分并填写评论后，提交订单 Id、评分和评论，然后关闭弹窗", async () => {
    vi.mocked(reviewsApi.create).mockResolvedValue({} as Review);
    const user = userEvent.setup();
    const onClose = renderDialog();

    // 星级是一组 radio，按读屏软件读出的名字选择
    await user.click(screen.getByRole("radio", { name: "4 stars" }));
    await user.type(screen.getByLabelText("Comment (optional)"), "Smooth sale");
    await user.click(screen.getByRole("button", { name: "Submit review" }));

    await waitFor(() =>
      expect(reviewsApi.create).toHaveBeenCalledWith({
        orderId: 5,
        rating: 4,
        comment: "Smooth sale",
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
