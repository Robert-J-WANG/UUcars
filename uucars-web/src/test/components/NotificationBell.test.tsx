import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import NotificationBell from "@/components/NotificationBell";
import { notificationApi } from "@/api";
import { useAuthStore } from "@/stores/authStore";

const hub = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), on: vi.fn() }));

vi.mock("@microsoft/signalr", () => ({
  HubConnectionBuilder: class {
    withUrl() {
      return this;
    }
    withAutomaticReconnect() {
      return this;
    }
    build() {
      return hub;
    }
  },
}));
vi.mock("@/api", () => ({
  notificationApi: { getAll: vi.fn(), read: vi.fn(), readAll: vi.fn() },
}));

const setHidden = (hidden: boolean) =>
  act(async () => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });

const renderBell = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } })
      }
    >
      <MemoryRouter>
        <NotificationBell />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("NotificationBell", () => {
  beforeEach(async () => {
    hub.start.mockReset().mockResolvedValue(undefined);
    hub.stop.mockReset().mockResolvedValue(undefined);
    vi.mocked(notificationApi.getAll).mockReset().mockResolvedValue([]);
    useAuthStore.setState({ user: { id: 1 } as never, accessToken: "token" });
    await setHidden(false);
  });

  it("标签页切到后台时断开连接，切回来时先拉取通知再重连", async () => {
    renderBell();
    await waitFor(() => expect(hub.start).toHaveBeenCalledTimes(1));
    // 首次打开只请求一次，没有因为建立连接而重复请求
    expect(notificationApi.getAll).toHaveBeenCalledTimes(1);
    expect(hub.stop).not.toHaveBeenCalled();

    await setHidden(true);
    expect(hub.stop).toHaveBeenCalledTimes(1);
    expect(hub.start).toHaveBeenCalledTimes(1);

    await setHidden(false);
    await waitFor(() => expect(hub.start).toHaveBeenCalledTimes(2));
    expect(notificationApi.getAll).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(notificationApi.getAll).mock.invocationCallOrder[1],
    ).toBeLessThan(hub.start.mock.invocationCallOrder[1]);
  });

  it("请求返回前又切到后台时不建立连接", async () => {
    let finish: (value: []) => void = () => {};
    vi.mocked(notificationApi.getAll).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderBell();
    await setHidden(true);
    await act(async () => finish([]));
    expect(hub.start).not.toHaveBeenCalled();
  });

  it("拉取通知失败时仍然建立连接", async () => {
    vi.mocked(notificationApi.getAll).mockRejectedValue(new Error("timeout"));
    renderBell();
    await waitFor(() => expect(hub.start).toHaveBeenCalledTimes(1));
  });
});
