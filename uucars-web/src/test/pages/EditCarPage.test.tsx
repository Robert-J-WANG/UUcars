import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { carsApi } from "@/api";
import EditCarPage from "@/pages/EditCarPage";
import type { CarDetail, CarStatus } from "@/types";

vi.mock("@/api", () => ({
  carsApi: { getById: vi.fn(), update: vi.fn(), submit: vi.fn() },
}));
// 当前登录的用户：默认是车主，测试里可以换成别人
const authState = vi.hoisted(() => ({ userId: 10 }));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { user: { id: number } }) => unknown) =>
    selector({ user: { id: authState.userId } }),
}));
// 图片上传和表单各有自己的行为，这里只验证页面按车辆状态显示什么
vi.mock("@/components/ImageUploader", () => ({ default: () => <p>image uploader</p> }));
// 表单换成一个按钮：点击它相当于提交表单
vi.mock("@/components/CarForm", () => ({
  default: ({ onSubmit }: { onSubmit: (values: object) => void }) => (
    <button type="button" onClick={() => onSubmit({})}>
      save form
    </button>
  ),
}));

const car = (status: CarStatus): CarDetail => ({
  id: 3,
  title: "2015 Kia Cerato",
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
  images: [],
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/cars/3/edit"]}>
        <Routes>
          <Route path="/cars/:id/edit" element={<EditCarPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

// 从另一个页面通过链接进入编辑页，这样就有了站内的上一页
const renderFromAnotherPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/cars/3"]}>
        <Routes>
          <Route
            path="/cars/:id"
            element={
              <>
                <p>Car page</p>
                <Link to="/cars/3/edit">Open editor</Link>
              </>
            }
          />
          <Route path="/cars/:id/edit" element={<EditCarPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("EditCarPage", () => {
  beforeEach(() => {
    authState.userId = 10;
  });

  it("别人的已发布车辆不显示编辑表单", async () => {
    authState.userId = 99;
    vi.mocked(carsApi.getById).mockResolvedValue(car("Published"));
    renderPage();

    expect(await screen.findByText("You can only edit your own listings.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "save form" })).not.toBeInTheDocument();
    expect(screen.queryByText("image uploader")).not.toBeInTheDocument();
  });

  it("已发布的车可以编辑，提示改动立即生效，没有提交审核按钮", async () => {
    vi.mocked(carsApi.getById).mockResolvedValue(car("Published"));
    renderPage();

    expect(await screen.findByRole("button", { name: "save form" })).toBeInTheDocument();
    expect(screen.getByText(/this listing is live/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit for Review" })).not.toBeInTheDocument();
  });

  it("草稿保留提交审核按钮", async () => {
    vi.mocked(carsApi.getById).mockResolvedValue(car("Draft"));
    renderPage();

    expect(await screen.findByRole("button", { name: "Submit for Review" })).toBeInTheDocument();
    expect(screen.queryByText(/this listing is live/i)).not.toBeInTheDocument();
  });

  it("已售的车不能编辑", async () => {
    vi.mocked(carsApi.getById).mockResolvedValue(car("Sold"));
    renderPage();

    expect(await screen.findByText(/cannot be edited/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "save form" })).not.toBeInTheDocument();
  });

  it("已发布的车保存后回到进入编辑页之前的页面", async () => {
    vi.mocked(carsApi.getById).mockResolvedValue(car("Published"));
    vi.mocked(carsApi.update).mockResolvedValue(car("Published"));
    const user = userEvent.setup();
    renderFromAnotherPage();

    await user.click(screen.getByRole("link", { name: "Open editor" }));
    await user.click(await screen.findByRole("button", { name: "save form" }));

    expect(await screen.findByText("Car page")).toBeInTheDocument();
  });

  it("草稿保存后留在编辑页，继续传图片和提交审核", async () => {
    vi.mocked(carsApi.getById).mockResolvedValue(car("Draft"));
    vi.mocked(carsApi.update).mockReset().mockResolvedValue(car("Draft"));
    const user = userEvent.setup();
    renderFromAnotherPage();

    await user.click(screen.getByRole("link", { name: "Open editor" }));
    await user.click(await screen.findByRole("button", { name: "save form" }));

    await waitFor(() => expect(carsApi.update).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Submit for Review" })).toBeInTheDocument();
    expect(screen.queryByText("Car page")).not.toBeInTheDocument();
  });
});
