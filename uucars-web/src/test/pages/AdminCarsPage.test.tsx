import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { adminApi } from "@/api";
import AdminCarsPage from "@/pages/AdminCarsPage";
import type { Car, PagedResponse } from "@/types";

vi.mock("@/api", () => ({
  adminApi: { getCars: vi.fn(), takeDown: vi.fn(), deleteCar: vi.fn() },
}));

const published: Car = {
  id: 5,
  title: "2014 Mazda Demio",
  brand: "mazda",
  model: "demio",
  year: 2014,
  price: 7500,
  mileage: 82000,
  status: "Published",
  sellerId: 10,
  sellerUsername: "seller1",
  createdAt: "2026-12-12T00:00:00Z",
  updatedAt: "2026-12-12T00:00:00Z",
};

const page = (items: Car[]): PagedResponse<Car> => ({
  items,
  totalCount: items.length,
  page: 1,
  pageSize: 10,
  totalPages: 1,
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/admin/cars"]}>
        <AdminCarsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("AdminCarsPage", () => {
  beforeEach(() => {
    vi.mocked(adminApi.getCars).mockReset().mockResolvedValue(page([published]));
    vi.mocked(adminApi.takeDown).mockReset().mockResolvedValue(published);
  });

  it("默认显示已发布的车辆；切换到草稿时没有下架按钮", async () => {
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("button", { name: "Take down" })).toBeInTheDocument();
    expect(adminApi.getCars).toHaveBeenCalledWith("Published", 1, 10);

    vi.mocked(adminApi.getCars).mockResolvedValue(page([{ ...published, status: "Draft" }]));
    await user.click(screen.getByRole("button", { name: "Draft" }));

    await waitFor(() => expect(adminApi.getCars).toHaveBeenLastCalledWith("Draft", 1, 10));
    await screen.findByRole("button", { name: "Remove" });
    expect(screen.queryByRole("button", { name: "Take down" })).not.toBeInTheDocument();
  });

  it("下架必须填写原因", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Take down" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Take down" }));

    expect(await within(dialog).findByText("Please give a reason")).toBeInTheDocument();
    expect(adminApi.takeDown).not.toHaveBeenCalled();

    await user.type(within(dialog).getByLabelText("Reason"), "Photos show a different car");
    await user.click(within(dialog).getByRole("button", { name: "Take down" }));

    await waitFor(() =>
      expect(adminApi.takeDown).toHaveBeenCalledWith(5, "Photos show a different car"),
    );
  });
});
