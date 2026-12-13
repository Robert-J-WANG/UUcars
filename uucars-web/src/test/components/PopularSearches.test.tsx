import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import PopularSearches from "@/components/PopularSearches";

describe("PopularSearches", () => {
  it("品牌和预算入口链接到带筛选条件的车辆列表页", () => {
    render(
      <MemoryRouter>
        <PopularSearches />
      </MemoryRouter>,
    );

    expect(screen.getByRole("link", { name: "Toyota" })).toHaveAttribute(
      "href",
      "/cars?brand=Toyota",
    );
    expect(screen.getByRole("link", { name: "Under $10k" })).toHaveAttribute(
      "href",
      "/cars?maxPrice=10000",
    );
  });
});
