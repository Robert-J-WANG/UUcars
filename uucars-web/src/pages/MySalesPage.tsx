import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ordersApi } from "@/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import EmptyState from "@/components/EmptyState";
import OrderRow, { OrderList, OrderRowSkeleton } from "@/components/OrderRow";
import Pagination from "@/components/Pagination";
import type { Order } from "@/types";
import { TrendingUp } from "lucide-react";

const PAGE_SIZE = 10;

// 卖家视角：买家对我的车发起的询盘（路径仍是 /profile/sales）。
// 卖家可以关闭一条询盘，或者把车卖给其中一位买家
export default function MySalesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("page") ?? "1");
  // 正在确认成交的询盘：有值时显示确认弹窗，关闭时设回 null
  const [sellOrder, setSellOrder] = useState<Order | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["my-sales", { page, pageSize: PAGE_SIZE }],
    queryFn: () => ordersApi.getMySales(page, PAGE_SIZE),
  });

  // 确认成交会同时改变车辆（变为已售）和同一辆车的其他询盘（全部关闭），
  // 所以除了销售列表，我的车辆和公开车辆列表也要刷新
  const sellMutation = useMutation({
    mutationFn: (orderId: number) => ordersApi.complete(orderId),
    onSuccess: () => {
      toast.success("Sale confirmed. The car is now marked as sold.");
      setSellOrder(null);
      queryClient.invalidateQueries({ queryKey: ["my-sales"] });
      queryClient.invalidateQueries({ queryKey: ["my-listings"] });
      queryClient.invalidateQueries({ queryKey: ["cars"] });
    },
    onError: (error) => {
      setSellOrder(null);
      toast.error(error.message);
    },
  });

  // 关闭一条询盘只改这一条，车辆继续在售
  const closeMutation = useMutation({
    mutationFn: (orderId: number) => ordersApi.close(orderId),
    onSuccess: () => {
      toast.success("Enquiry closed.");
      queryClient.invalidateQueries({ queryKey: ["my-sales"] });
    },
    onError: (error) => toast.error(error.message),
  });

  if (isLoading) {
    return (
      <OrderList>
        {Array.from({ length: 4 }).map((_, i) => (
          <OrderRowSkeleton key={i} />
        ))}
      </OrderList>
    );
  }

  if (!data?.items.length) {
    return (
      <EmptyState
        icon={<TrendingUp className="h-8 w-8" />}
        title="No enquiries yet"
        description="When buyers contact you about your cars, their enquiries will appear here."
        actionLabel="My listings"
        onAction={() => navigate("/profile/listings")}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-text-secondary">
        {data.totalCount} enquir{data.totalCount !== 1 ? "ies" : "y"}
      </p>

      <OrderList>
        {data.items.map((order) => (
          <OrderRow
            key={order.id}
            order={order}
            perspective="seller"
            // 只有未关闭的询盘有操作：卖给这位买家，或者关闭这条询盘
            actions={
              order.status === "Pending" && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => closeMutation.mutate(order.id)}
                    disabled={closeMutation.isPending || sellMutation.isPending}
                  >
                    Close
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => setSellOrder(order)}
                    disabled={closeMutation.isPending || sellMutation.isPending}
                  >
                    Sell to this buyer
                  </Button>
                </>
              )
            }
          />
        ))}
      </OrderList>

      <Pagination totalPages={data.totalPages} />

      {/* ── 确认成交：这一步不能撤销，所以先让卖家确认 ── */}
      {sellOrder && (
        <Dialog open onOpenChange={(open) => !open && setSellOrder(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Sell to {sellOrder.buyerUsername}?</DialogTitle>
              <DialogDescription>
                <span className="font-semibold">{sellOrder.carTitle}</span> will be
                marked as sold and removed from the listings, and every other open
                enquiry for this car will be closed. This cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setSellOrder(null)}
                disabled={sellMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="accent"
                onClick={() => sellMutation.mutate(sellOrder.id)}
                disabled={sellMutation.isPending}
              >
                {sellMutation.isPending ? "Confirming..." : "Confirm sale"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
