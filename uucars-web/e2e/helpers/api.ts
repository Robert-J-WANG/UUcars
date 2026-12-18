import { type APIRequestContext } from "@playwright/test";

const BASE_URL = "http://localhost:5065";

// 注册用户并验证邮箱
// 为什么通过 API 而不是走 UI？
// 节省时间：E2E 测试本身已经够慢了，准备数据尽量走 API
// UI 注册流程在测试1里专门测，其他测试不需要重复这个步骤
export async function createAndVerifyUser(
  request: APIRequestContext,
  email: string,
  password = "Test@123456",
) {
  // 从邮箱前缀截取 username，截短到合理长度避免超过字段长度限制
  const username = email.split("@")[0].slice(0, 20);

  // 1. 注册
  await request.post(`${BASE_URL}/auth/register`, {
    data: { email, username, password },
  });

  // 2. 取出验证 Token（走测试辅助接口，不走邮件）
  const tokenRes = await request.get(
    `${BASE_URL}/auth/test-verification-token?email=${encodeURIComponent(email)}`,
  );
  const { token } = await tokenRes.json();

  // 3. 验证邮箱
  await request.get(`${BASE_URL}/auth/verify-email?token=${token}`);

  return { email, password, username };
}

// 登录并拿到 JWT Token（供需要认证的 API 调用使用）
export async function loginAndGetToken(
  request: APIRequestContext,
  email: string,
  password = "Test@123456",
): Promise<string> {
  const res = await request.post(`${BASE_URL}/auth/login`, {
    data: { email, password },
  });
  const body = await res.json();
  return body.data.token;
}

// 准备一辆已上架的车辆：卖家创建并提交审核，Admin 审核通过。全部走 API，返回车辆 Id。
// 车辆本身不是这类测试要验证的内容，所以字段固定，只有标题由调用方决定
export async function createPublishedCar(
  request: APIRequestContext,
  sellerToken: string,
  adminToken: string,
  title: string,
): Promise<number> {
  const carRes = await request.post(`${BASE_URL}/cars`, {
    headers: { Authorization: `Bearer ${sellerToken}` },
    data: {
      title,
      brand: "Honda",
      model: "Fit",
      year: 2018,
      price: 15000,
      mileage: 60000,
    },
  });
  const carId: number = (await carRes.json()).data.id;

  await request.post(`${BASE_URL}/cars/${carId}/submit`, {
    headers: { Authorization: `Bearer ${sellerToken}` },
  });
  await request.post(`${BASE_URL}/admin/cars/${carId}/approve`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });

  return carId;
}

// 买家对一辆车发起对话（带第一条消息），走 API，返回对话 Id 和卖家 Id
export async function startConversation(
  request: APIRequestContext,
  buyerToken: string,
  carId: number,
  message: string,
): Promise<{ id: number; sellerId: number }> {
  const res = await request.post(`${BASE_URL}/orders`, {
    headers: { Authorization: `Bearer ${buyerToken}` },
    data: { carId, message },
  });
  const { id, sellerId } = (await res.json()).data;
  return { id, sellerId };
}
