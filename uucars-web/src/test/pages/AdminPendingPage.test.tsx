import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { adminApi } from "@/api";
import AdminPendingPage from "@/pages/AdminPendingPage";
import type { Car } from "@/types";

vi.mock("@/api", () => ({
  adminApi: { getPendingCars: vi.fn(), approve: vi.fn(), reject: vi.fn(), deleteCar: vi.fn() },
}));

const pending: Car = {
  id: 8,
  title: "2012 Honda Fit",
  brand: "honda",
  model: "fit",
  year: 2012,
  price: 5300,
  mileage: 35000,
  status: "PendingReview",
  sellerId: 10,
  sellerUsername: "seller1",
  createdAt: "2026-12-12T00:00:00Z",
  updatedAt: "2026-12-12T00:00:00Z",
};

describe("AdminPendingPage", () => {
  it("Reject 先要求填写原因，再把原因发给接口", async () => {
    vi.mocked(adminApi.getPendingCars).mockResolvedValue({
      items: [pending],
      totalCount: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    });
    vi.mocked(adminApi.reject).mockResolvedValue(pending);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <AdminPendingPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await user.click(await screen.findByRole("button", { name: "Reject" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("Reason"), "Photos are blurry");
    await user.click(within(dialog).getByRole("button", { name: "Reject listing" }));

    await waitFor(() => expect(adminApi.reject).toHaveBeenCalledWith(8, "Photos are blurry"));
  });
});
