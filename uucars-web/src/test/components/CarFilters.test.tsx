import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import CarFilters from "@/components/CarFilters";

// 显示当前 URL 的查询字符串，检查筛选有没有正确写入 URL
function LocationSearch() {
  return <p data-testid="search">{useLocation().search}</p>;
}

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <CarFilters />
      <LocationSearch />
    </MemoryRouter>,
  );

describe("CarFilters", () => {
  it("手机端的 Filters 按钮显示生效的筛选数量，并控制筛选项的展开", async () => {
    const user = userEvent.setup();
    renderAt("/?brand=Toyota&maxPrice=10000");

    const toggle = screen.getByRole("button", { name: /Filters \(2\)/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("清除筛选条件时保留排序方式", async () => {
    const user = userEvent.setup();
    renderAt("/?brand=Toyota&sort=price-asc&page=2");

    await user.click(screen.getByRole("button", { name: /Clear/ }));

    expect(screen.getByTestId("search")).toHaveTextContent("?sort=price-asc");
  });
});
