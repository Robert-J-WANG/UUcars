import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { carsApi } from "@/api";
import SimilarCars from "@/components/SimilarCars";
import type { Car, PagedResponse } from "@/types";

vi.mock("@/api", () => ({
  carsApi: {
    getPaged: vi.fn(),
  },
}));

const makeCar = (id: number): Car => ({
  id,
  title: `Toyota Car ${id}`,
  brand: "Toyota",
  model: "Corolla",
  year: 2018,
  price: 10000,
  mileage: 80000,
  status: "Published",
  sellerId: 10,
  sellerUsername: "seller1",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
});

const pageOf = (cars: Car[]): PagedResponse<Car> => ({
  items: cars,
  totalCount: cars.length,
  page: 1,
  pageSize: 5,
  totalPages: 1,
});

const renderSimilar = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <SimilarCars brand="Toyota" excludeCarId={1} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("SimilarCars", () => {
  it("排除当前车辆，最多显示 4 辆同品牌车", async () => {
    vi.mocked(carsApi.getPaged).mockResolvedValue(
      pageOf([makeCar(1), makeCar(2), makeCar(3), makeCar(4), makeCar(5)]),
    );
    renderSimilar();

    expect(await screen.findByRole("heading", { name: "Other listings you might like" })).toBeInTheDocument();
    expect(screen.queryByText("Toyota Car 1")).not.toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(4);
  });

  it("没有其他同品牌车辆时不显示", async () => {
    vi.mocked(carsApi.getPaged).mockResolvedValue(pageOf([makeCar(1)]));
    const { container } = renderSimilar();

    // 等请求完成后再检查：区块始终没有出现
    await vi.waitFor(() => expect(carsApi.getPaged).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
