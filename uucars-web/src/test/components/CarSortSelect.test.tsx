import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import CarSortSelect from "@/components/CarSortSelect";
import { readCarSort } from "@/lib/carSort";

// 把当前 URL 的查询字符串显示出来，用来检查控件有没有正确更新 URL
function LocationSearch() {
  return <p data-testid="search">{useLocation().search}</p>;
}

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <CarSortSelect />
      <LocationSearch />
    </MemoryRouter>,
  );

describe("CarSortSelect", () => {
  it("显示 URL 里的排序方式", () => {
    renderAt("/?sort=price-asc");

    expect(screen.getByLabelText("Sort by")).toHaveValue("price-asc");
  });

  it("切换排序时写入 URL，并回到第 1 页，其他筛选条件保留", async () => {
    const user = userEvent.setup();
    renderAt("/?brand=Toyota&page=3");

    await user.selectOptions(screen.getByLabelText("Sort by"), "year-desc");

    expect(screen.getByTestId("search")).toHaveTextContent("?brand=Toyota&sort=year-desc");
  });

  it("选回默认排序时从 URL 中去掉 sort", async () => {
    const user = userEvent.setup();
    renderAt("/?sort=price-desc");

    await user.selectOptions(screen.getByLabelText("Sort by"), "newest");

    expect(screen.getByTestId("search")).toBeEmptyDOMElement();
  });
});

describe("readCarSort", () => {
  it("白名单以外的值按默认排序处理", () => {
    expect(readCarSort("price-asc")).toBe("price-asc");
    expect(readCarSort("title")).toBe("newest");
    expect(readCarSort(null)).toBe("newest");
  });
});
