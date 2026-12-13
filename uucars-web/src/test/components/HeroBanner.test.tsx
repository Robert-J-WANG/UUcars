import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import HeroBanner from "@/components/HeroBanner";

// 显示当前地址（路径 + 查询参数），检查点击后跳到了哪里
function CurrentLocation() {
  const location = useLocation();
  return <p data-testid="location">{location.pathname + location.search}</p>;
}

const renderHero = () =>
  render(
    <MemoryRouter initialEntries={["/"]}>
      <HeroBanner />
      <CurrentLocation />
    </MemoryRouter>,
  );

describe("HeroBanner", () => {
  it("输入品牌后搜索，跳到按品牌筛选的车辆列表页", async () => {
    const user = userEvent.setup();
    renderHero();

    await user.type(screen.getByPlaceholderText("Search by brand..."), "Land Rover");
    await user.click(screen.getByRole("button", { name: "Search" }));

    // 空格由 URLSearchParams 编码成 "+"
    expect(screen.getByTestId("location")).toHaveTextContent("/cars?brand=Land+Rover");
  });

  it("没有输入时搜索，打开全部车辆", async () => {
    const user = userEvent.setup();
    renderHero();

    await user.click(screen.getByRole("button", { name: "Search" }));

    expect(screen.getByTestId("location")).toHaveTextContent("/cars");
  });
});
