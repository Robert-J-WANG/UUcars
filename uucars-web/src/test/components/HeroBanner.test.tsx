import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import HeroBanner from "@/components/HeroBanner";

function LocationSearch() {
  return <p data-testid="search">{useLocation().search}</p>;
}

describe("HeroBanner", () => {
  it("价格快捷入口写入 maxPrice 筛选", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <HeroBanner />
        <LocationSearch />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole("button", { name: "Under $10k" }));

    expect(screen.getByTestId("search")).toHaveTextContent("?maxPrice=10000");
  });
});
