import apiClient from "./client";
import type {
  Car,
  CarStatus,
  PagedResponse,
  ApiResponse,
  AdminStats,
  AuditLog,
} from "@/types";

export const adminApi = {
  getPendingCars: async (
    page = 1,
    pageSize = 20,
  ): Promise<PagedResponse<Car>> => {
    const response = await apiClient.get<ApiResponse<PagedResponse<Car>>>(
      "/admin/cars/pending",
      { params: { page, pageSize } },
    );
    return response.data.data!;
  },

  // 按状态查看车辆（已发布、草稿、待审核、已售）
  getCars: async (
    status: CarStatus,
    page = 1,
    pageSize = 20,
  ): Promise<PagedResponse<Car>> => {
    const response = await apiClient.get<ApiResponse<PagedResponse<Car>>>(
      "/admin/cars",
      { params: { status, page, pageSize } },
    );
    return response.data.data!;
  },

  approve: async (carId: number): Promise<Car> => {
    const response = await apiClient.post<ApiResponse<Car>>(
      `/admin/cars/${carId}/approve`,
    );
    return response.data.data!;
  },

  // 拒绝审核和下架都必须给出原因，卖家会在通知里看到
  reject: async (carId: number, reason: string): Promise<Car> => {
    const response = await apiClient.post<ApiResponse<Car>>(
      `/admin/cars/${carId}/reject`,
      { reason },
    );
    return response.data.data!;
  },

  takeDown: async (carId: number, reason: string): Promise<Car> => {
    const response = await apiClient.post<ApiResponse<Car>>(
      `/admin/cars/${carId}/take-down`,
      { reason },
    );
    return response.data.data!;
  },

  deleteCar: async (carId: number): Promise<void> => {
    await apiClient.delete(`/admin/cars/${carId}`);
  },

  getStats: async (): Promise<AdminStats> => {
    const response =
      await apiClient.get<ApiResponse<AdminStats>>("/admin/stats");

    return response.data.data!;
  },

  getAuditLogs: async (
    page = 1,
    pageSize = 10,
  ): Promise<PagedResponse<AuditLog>> => {
    const response = await apiClient.get<ApiResponse<PagedResponse<AuditLog>>>(
      "/admin/audit-logs",
      { params: { page, pageSize } },
    );

    return response.data.data!;
  },
};
