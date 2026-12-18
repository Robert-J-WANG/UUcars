import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { carsApi } from "@/api";
import ListingActions from "@/components/ListingActions";
import type { Car } from "@/types";

const openConversation = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useOpenConversation", () => ({ useOpenConversation: () => openConversation }));

vi.mock("@/api", () => ({
  carsApi: { submit: vi.fn(), delete: vi.fn(), withdraw: vi.fn(), markSoldElsewhere: vi.fn() },
}));

const renderActions = (status: "Draft" | "Published" = "Published", onDeleted?: () => void) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ListingActions carId={3} status={status} onDeleted={onDeleted} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("ListingActions", () => {
  beforeEach(() => {
    vi.mocked(carsApi.submit).mockReset().mockResolvedValue({} as Car);
    vi.mocked(carsApi.delete).mockReset().mockResolvedValue(undefined);
    vi.mocked(carsApi.withdraw).mockReset().mockResolvedValue({} as Car);
    vi.mocked(carsApi.markSoldElsewhere).mockReset().mockResolvedValue({} as Car);
  });

  it("Edit 进入这辆车的编辑页", () => {
    renderActions();

    expect(screen.getByRole("link", { name: "Edit" })).toHaveAttribute("href", "/cars/3/edit");
  });

  it("撤回要先确认，取消时不调用接口", async () => {
    const user = userEvent.setup();
    renderActions();

    await user.click(screen.getByRole("button", { name: "Withdraw" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Withdraw this listing?" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(carsApi.withdraw).not.toHaveBeenCalled();
  });

  it("确认撤回后调用撤回接口", async () => {
    const user = userEvent.setup();
    renderActions();

    await user.click(screen.getByRole("button", { name: "Withdraw" }));
    await user.click(screen.getByRole("button", { name: "Withdraw listing" }));

    await waitFor(() => expect(carsApi.withdraw).toHaveBeenCalledWith(3));
    expect(carsApi.markSoldElsewhere).not.toHaveBeenCalled();
  });

  it("确认 Mark sold 后调用场外售出接口", async () => {
    const user = userEvent.setup();
    renderActions();

    await user.click(screen.getByRole("button", { name: "Mark sold" }));
    await user.click(screen.getByRole("button", { name: "Mark as sold" }));

    await waitFor(() => expect(carsApi.markSoldElsewhere).toHaveBeenCalledWith(3));
    expect(carsApi.withdraw).not.toHaveBeenCalled();
  });

  it("草稿的 Submit 直接提交审核，没有撤回和售出", async () => {
    const user = userEvent.setup();
    renderActions("Draft");

    expect(screen.queryByRole("button", { name: "Withdraw" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark sold" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Submit for Review" }));

    await waitFor(() => expect(carsApi.submit).toHaveBeenCalledWith(3));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("删除草稿要先确认，成功后通知父页面", async () => {
    const user = userEvent.setup();
    const onDeleted = vi.fn();
    renderActions("Draft", onDeleted);

    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(carsApi.delete).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete draft" }));

    await waitFor(() => expect(carsApi.delete).toHaveBeenCalledWith(3));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  });

  it("已售车辆只能查看成交的对话", async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ListingActions carId={3} status="Sold" saleConversationId={12} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("link", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "View conversation" }));

    expect(openConversation).toHaveBeenCalledWith(12);
  });
});
