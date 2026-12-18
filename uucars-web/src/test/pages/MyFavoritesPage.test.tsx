import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { favoritesApi, ordersApi } from "@/api";
import MyFavoritesPage from "@/pages/MyFavoritesPage";
import type { Car, CarStatus, Favorite, PagedResponse } from "@/types";

vi.mock("@/api", () => ({
  favoritesApi: { getMyFavorites: vi.fn(), remove: vi.fn() },
  ordersApi: { getOpenConversationId: vi.fn(), create: vi.fn() },
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { user: { id: number; role: string } }) => unknown) =>
    selector({ user: { id: 2, role: "User" } }),
}));

const car = (id: number, status: CarStatus): Car => ({
  id,
  title: `Saved car ${id}`,
  brand: "kia",
  model: "cerato",
  year: 2015,
  price: 9500,
  mileage: 70000,
  status,
  sellerId: 10,
  sellerUsername: "seller1",
  createdAt: "2026-12-12T00:00:00Z",
  updatedAt: "2026-12-12T00:00:00Z",
});

const page = (cars: Car[]): PagedResponse<Favorite> => ({
  items: cars.map((item) => ({
    carId: item.id,
    userId: 2,
    createdAt: "2026-12-12T00:00:00Z",
    car: item,
  })),
  totalCount: cars.length,
  page: 1,
  pageSize: 10,
  totalPages: 1,
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <MyFavoritesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("MyFavoritesPage", () => {
  beforeEach(() => {
    vi.mocked(favoritesApi.getMyFavorites).mockReset();
    vi.mocked(ordersApi.getOpenConversationId).mockReset().mockResolvedValue(null);
  });

  it("在售的车可以联系卖家；下架的车只能移除", async () => {
    vi.mocked(favoritesApi.getMyFavorites).mockResolvedValue(
      page([car(1, "Published"), car(2, "Draft")]),
    );
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText("Unavailable")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Remove from saved" })).toHaveLength(2);
    // 只有在售的那一辆有联系卖家的按钮
    const contact = await screen.findByRole("button", { name: "Contact seller" });
    // 查到"没有未关闭的对话"之后按钮才可以点
    await waitFor(() => expect(contact).toBeEnabled());
    expect(ordersApi.getOpenConversationId).toHaveBeenCalledTimes(1);

    await user.click(contact);
    expect(
      within(screen.getByRole("dialog")).getByRole("heading", { name: "Contact seller" }),
    ).toBeInTheDocument();
  });

  it("已经有对话的车显示 View conversation", async () => {
    vi.mocked(favoritesApi.getMyFavorites).mockResolvedValue(page([car(1, "Published")]));
    vi.mocked(ordersApi.getOpenConversationId).mockResolvedValue(7);
    renderPage();

    expect(
      await screen.findByRole("button", { name: "View conversation" }),
    ).toBeInTheDocument();
  });
});
