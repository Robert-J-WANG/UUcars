import { render, screen } from "@testing-library/react";
import StatusBadge from "@/components/StatusBadge";

describe("StatusBadge", () => {
  it("车辆的 PendingReview 状态显示为更短的 Pending", () => {
    render(<StatusBadge status="PendingReview" />);

    expect(screen.getByText("Pending")).toBeInTheDocument();
  });

  it("订单状态和车辆状态使用同一个组件", () => {
    render(<StatusBadge status="Completed" />);

    expect(screen.getByText("Completed")).toBeInTheDocument();
  });
});
