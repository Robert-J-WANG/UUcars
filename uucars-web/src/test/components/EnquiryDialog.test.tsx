import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ordersApi } from "@/api";
import EnquiryDialog from "@/components/EnquiryDialog";
import type { Order } from "@/types";

// 测试时不发送真实请求，用 Mock 函数检查提交的数据
vi.mock("@/api", () => ({
  ordersApi: {
    create: vi.fn(),
  },
}));

const car = {
  id: 7,
  title: "2015 Kia Cerato",
  price: 9500,
  sellerUsername: "seller1",
};

const renderDialog = (onClose = vi.fn()) => {
  // 每个测试使用新的 QueryClient，缓存互不影响；
  // 发送成功后对话框会跳转到 My Enquiries，所以需要 Router
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <EnquiryDialog car={car} onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onClose;
};

describe("EnquiryDialog", () => {
  beforeEach(() => {
    vi.mocked(ordersApi.create).mockReset();
  });

  it("显示车辆、卖家和价格，并说明邮箱不会共享", () => {
    renderDialog();

    expect(screen.getByRole("heading", { name: "Contact seller" })).toBeInTheDocument();
    expect(screen.getByText(/Ask seller1 about the/)).toBeInTheDocument();
    expect(screen.getByText("2015 Kia Cerato")).toBeInTheDocument();
    expect(screen.getByText(/Your email address is not shared/)).toBeInTheDocument();
  });

  it("没有写消息时不提交，并提示写消息", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.click(screen.getByRole("button", { name: "Send enquiry" }));

    expect(
      await screen.findByText("Please write a message to the seller"),
    ).toBeInTheDocument();
    expect(ordersApi.create).not.toHaveBeenCalled();
  });

  it("只有空白字符也算没有写消息", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.type(screen.getByLabelText("Message"), "   ");
    await user.click(screen.getByRole("button", { name: "Send enquiry" }));

    expect(
      await screen.findByText("Please write a message to the seller"),
    ).toBeInTheDocument();
    expect(ordersApi.create).not.toHaveBeenCalled();
  });

  it("提交车辆 Id 和去掉首尾空白的消息，成功后关闭对话框", async () => {
    vi.mocked(ordersApi.create).mockResolvedValue({} as Order);
    const user = userEvent.setup();
    const onClose = renderDialog();

    await user.type(screen.getByLabelText("Message"), "  Is it still available?  ");
    await user.click(screen.getByRole("button", { name: "Send enquiry" }));

    await waitFor(() =>
      expect(ordersApi.create).toHaveBeenCalledWith({
        carId: 7,
        message: "Is it still available?",
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("发送失败时保留对话框，买家可以修改后重试", async () => {
    vi.mocked(ordersApi.create).mockRejectedValue(
      new Error("You already have an open enquiry for car '7'."),
    );
    const user = userEvent.setup();
    const onClose = renderDialog();

    await user.type(screen.getByLabelText("Message"), "Hello");
    await user.click(screen.getByRole("button", { name: "Send enquiry" }));

    await waitFor(() => expect(ordersApi.create).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Message")).toHaveValue("Hello");
  });
});
