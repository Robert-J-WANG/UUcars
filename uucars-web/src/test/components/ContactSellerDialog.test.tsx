import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ordersApi } from "@/api";
import ContactSellerDialog from "@/components/ContactSellerDialog";
import { useChatStore } from "@/stores/chatStore";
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

// 窄屏上发送成功后会跳转到刚开始的对话页，所以用一个简单的路由来观察跳转的结果；
// jsdom 没有 matchMedia，hook 按窄屏处理。宽屏的情况在测试里用 setWideScreen 模拟
const renderDialog = (onClose = vi.fn()) => {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/cars/7"]}>
        <Routes>
          <Route
            path="/cars/7"
            element={<ContactSellerDialog car={car} onClose={onClose} />}
          />
          <Route path="/messages/:id" element={<p>Conversation page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onClose;
};

function setWideScreen(isWide: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: isWide ? () => ({ matches: true }) : undefined,
  });
}

describe("ContactSellerDialog", () => {
  beforeEach(() => {
    vi.mocked(ordersApi.create).mockReset();
    useChatStore.setState({ openConversationId: null });
    setWideScreen(false);
  });

  afterEach(() => setWideScreen(false));

  it("显示车辆、卖家和价格，并说明邮箱不会共享", () => {
    renderDialog();

    expect(screen.getByRole("heading", { name: "Contact seller" })).toBeInTheDocument();
    expect(screen.getByText(/Message seller1 about the/)).toBeInTheDocument();
    expect(screen.getByText("2015 Kia Cerato")).toBeInTheDocument();
    expect(screen.getByText(/Your email address is not shared/)).toBeInTheDocument();
  });

  it("没有写消息时不提交，并提示写消息", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(
      await screen.findByText("Please write a message to the seller"),
    ).toBeInTheDocument();
    expect(ordersApi.create).not.toHaveBeenCalled();
  });

  it("只有空白字符也算没有写消息", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.type(screen.getByLabelText("Message"), "   ");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(
      await screen.findByText("Please write a message to the seller"),
    ).toBeInTheDocument();
    expect(ordersApi.create).not.toHaveBeenCalled();
  });

  it("提交车辆 Id 和去掉首尾空白的消息，成功后关闭对话框；窄屏进入这个对话的页面", async () => {
    vi.mocked(ordersApi.create).mockResolvedValue({ id: 55 } as Order);
    const user = userEvent.setup();
    const onClose = renderDialog();

    await user.type(screen.getByLabelText("Message"), "  Is it still available?  ");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() =>
      expect(ordersApi.create).toHaveBeenCalledWith({
        carId: 7,
        message: "Is it still available?",
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // 窄屏：跳转到刚开始的对话
    expect(await screen.findByText("Conversation page")).toBeInTheDocument();
    expect(useChatStore.getState().openConversationId).toBeNull();
  });

  it("宽屏上发送成功后，在右下角小窗里打开这个对话，不离开当前页面", async () => {
    setWideScreen(true);
    vi.mocked(ordersApi.create).mockResolvedValue({ id: 55 } as Order);
    const user = userEvent.setup();
    const onClose = renderDialog();

    await user.type(screen.getByLabelText("Message"), "Is it still available?");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(useChatStore.getState().openConversationId).toBe(55);
    expect(screen.queryByText("Conversation page")).not.toBeInTheDocument();
  });

  it("发送失败时保留对话框，买家可以修改后重试", async () => {
    vi.mocked(ordersApi.create).mockRejectedValue(
      new Error("You already have an open conversation about car '7'."),
    );
    const user = userEvent.setup();
    const onClose = renderDialog();

    await user.type(screen.getByLabelText("Message"), "Hello");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(ordersApi.create).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Message")).toHaveValue("Hello");
  });
});
