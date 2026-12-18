import { render, screen } from "@testing-library/react";
import StatusBadge from "@/components/StatusBadge";

describe("StatusBadge", () => {
  it("车辆的 PendingReview 状态显示为更短的 Pending", () => {
    render(<StatusBadge status="PendingReview" />);

    expect(screen.getByText("Pending")).toBeInTheDocument();
  });

  it("订单状态和车辆状态使用同一个组件，询盘状态显示为 Open、Sold、Closed", () => {
    const { rerender } = render(<StatusBadge status="Pending" />);
    expect(screen.getByText("Open")).toBeInTheDocument();

    rerender(<StatusBadge status="Completed" />);
    expect(screen.getByText("Sold")).toBeInTheDocument();

    rerender(<StatusBadge status="Cancelled" />);
    expect(screen.getByText("Closed")).toBeInTheDocument();
  });

  it("label 可以替换显示文字", () => {
    render(<StatusBadge status="Completed" label="Purchased" />);

    expect(screen.getByText("Purchased")).toBeInTheDocument();
    expect(screen.queryByText("Sold")).not.toBeInTheDocument();
  });
});
