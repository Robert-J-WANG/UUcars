import { test, expect } from "@playwright/test";
import { LoginPage } from "./pages/LoginPage";
import {
  createAndVerifyUser,
  createPublishedCar,
  loginAndGetToken,
  startConversation,
} from "./helpers/api";

const ADMIN_EMAIL = "admin@uucars.com";
const ADMIN_PASSWORD = "Admin@123456";
const API = "http://localhost:5065";

test.describe("核心用户流程", () => {
  // Admin 的 Token 整个套件只登录一次。
  // 登录接口限流：同一 IP 每分钟最多 20 次；整个套件在一分钟内跑完，所有登录共用这个额度。
  // 每个测试各自登录 Admin 会让总次数超过 20，后面的登录被拒绝（429）
  let adminToken: string;

  test.beforeAll(async ({ playwright }) => {
    const api = await playwright.request.newContext();
    adminToken = await loginAndGetToken(api, ADMIN_EMAIL, ADMIN_PASSWORD);
    await api.dispose();
  });

  // ── 测试1：注册流程 ────────────
  test("测试1：用户注册并收到验证提示", async ({ page }) => {
    const uid = Date.now().toString().slice(-6);
    const email = `test-reg-${uid}@example.com`;

    await page.goto("/register");

    await page.getByLabel("Username").fill(`user${uid}`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("Test@123456");
    await page.getByRole("button", { name: /create account/i }).click();

    // 注册成功后应该显示"请检查邮箱"的提示
    await expect(page.getByText(/check your email/i)).toBeVisible({
      timeout: 10000,
    });
  });

  test("测试2：卖家发布车辆并提交审核", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);
    const email = `test-seller-${uid}@example.com`;
    await createAndVerifyUser(request, email);

    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(email, "Test@123456");

    await page.goto("/cars/new");

    // 标题拼上 uid，避免多次运行产生标题完全相同的重复数据
    await page.getByLabel("Title").fill(`2020 Toyota Corolla Test Car ${uid}`);
    await page.getByLabel("Brand").fill("Toyota");
    await page.getByLabel("Model").fill("Corolla");
    await page.getByLabel("Year").fill("2020");
    await page.getByLabel("Price ($)").fill("18000");
    await page.getByLabel("Mileage (km)").fill("35000");

    await page.getByRole("button", { name: /create draft/i }).click();

    // 草稿创建成功后跳转到编辑页，顺手从 URL 里取出真实的 carId
    await page.waitForURL(/\/cars\/(\d+)\/edit/);
    const carId = page.url().match(/\/cars\/(\d+)\/edit/)?.[1];

    await page.getByRole("button", { name: /submit for review/i }).click();

    // 提交后会真正跳转到列表页
    await page.waitForURL(/\/profile\/listings/);

    // 用 carId 精确定位到这张卡片，确认状态徽标显示的真实文字 "Pending"
    const listingCard = page.getByTestId(`listing-card-${carId}`);
    await expect(listingCard).toBeVisible({ timeout: 10000 });
    await expect(listingCard.getByText("Pending")).toBeVisible();
  });

  test("测试3：Admin 审核车辆通过", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);
    const sellerEmail = `test-seller2-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);

    // 通过 API 创建并提交车辆（这不是这个测试的测试点，走 UI 浪费时间）
    const carRes = await request.post(`${API}/cars`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: {
        title: `Admin Test Car ${uid}`,
        brand: "Honda",
        model: "Civic",
        year: 2019,
        price: 15000,
        mileage: 60000,
      },
    });
    const carId = (await carRes.json()).data.id;

    await request.post(`${API}/cars/${carId}/submit`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });

    // Admin 登录后进入 Dashboard，再通过真实导航进入待审核页。
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(
      ADMIN_EMAIL,
      ADMIN_PASSWORD,
      "/admin/dashboard",
    );

    await page.getByRole("link", { name: /pending review/i }).click();
    await page.waitForURL("/admin/pending");

    // 用 carId 拼出的 data-testid 精确定位到这张卡片，再在里面找 Approve 按钮
    const carCard = page.getByTestId(`pending-car-${carId}`);

    await expect(carCard).toBeVisible({ timeout: 10000 });

    await carCard.getByRole("button", { name: /approve/i }).click();

    // 审核通过后车辆从待审核列表消失
    await expect(carCard).not.toBeVisible({ timeout: 10000 });
  });

  // ── 测试4：买家联系卖家（发起对话） ──────────────────────────
  // 车辆的准备（创建、提交、审核）全部走 API
  // 买家发起对话是这个测试真正要验证的行为，走 UI
  test("测试4：买家浏览车辆并联系卖家", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);

    // 准备一辆 Published 状态的车辆
    const sellerEmail = `test-seller3-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);

    const carRes = await request.post(`${API}/cars`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: {
        title: `Published Car ${uid}`,
        brand: "Mazda",
        model: "CX-5",
        year: 2021,
        price: 30000,
        mileage: 20000,
      },
    });
    const carId = (await carRes.json()).data.id;

    await request.post(`${API}/cars/${carId}/submit`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });

    // Admin 审核通过（走 API，不走 UI）
    await request.post(`${API}/admin/cars/${carId}/approve`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });

    // 买家登录
    const buyerEmail = `test-buyer-${uid}@example.com`;
    await createAndVerifyUser(request, buyerEmail);
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(buyerEmail, "Test@123456");

    // 进入车辆详情页
    await page.goto(`/cars/${carId}`);

    await page.getByRole("button", { name: /contact seller/i }).click();

    // 联系卖家的对话框出现：在对话框里用输入框的标签定位，写下第一条消息。
    // 不在整个页面里找：顶栏的 Messages 图标的标签也包含 "Message"
    const messageBox = page.getByRole("dialog").getByLabel("Message");
    await expect(messageBox).toBeVisible({ timeout: 10000 });
    await messageBox.fill("Is it still available? Could I see it this weekend?");

    await page.getByRole("button", { name: /send message/i }).click();

    // 发送成功：出现提示，并在右下角的小窗里打开刚开始的对话，当前的车辆页保留
    await expect(page.getByText(/message sent/i)).toBeVisible({
      timeout: 10000,
    });
    await expect(page).toHaveURL(new RegExp(`/cars/${carId}`));
    const chat = page.getByRole("region", { name: "Conversation" });
    await expect(chat).toBeVisible({ timeout: 10000 });
    await expect(chat.getByText(/is it still available/i)).toBeVisible();
    await expect(chat.getByRole("link", { name: `Published Car ${uid}` })).toBeVisible();

    // 已经有了对话：车辆页上的 Contact seller 换成 View conversation；
    // 关闭小窗后点它可以重新打开
    await expect(
      page.getByRole("button", { name: "View conversation" }),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole("button", { name: /contact seller/i })).toHaveCount(0);

    await chat.getByRole("button", { name: "Close chat window" }).click();
    await expect(chat).toHaveCount(0);
    await page.getByRole("button", { name: "View conversation" }).click();
    await expect(chat).toBeVisible({ timeout: 10000 });
  });

  // ── 测试5：卖家查看收到的对话并确认成交 ────────────────────────
  // 车辆和对话的准备全部走 API
  // 卖家查看对话并把车卖给买家是这个测试真正要验证的行为，走 UI
  test("测试5：卖家查看收到的对话并确认成交", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);

    // 准备车辆
    const sellerEmail = `test-seller4-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);

    const carRes = await request.post(`${API}/cars`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: {
        title: `Seller Sales Car ${uid}`,
        brand: "Nissan",
        model: "Leaf",
        year: 2022,
        price: 25000,
        mileage: 10000,
      },
    });
    const carId = (await carRes.json()).data.id;

    await request.post(`${API}/cars/${carId}/submit`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });

    await request.post(`${API}/admin/cars/${carId}/approve`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });

    // 买家发起对话（带第一条消息）
    const buyerEmail = `test-buyer2-${uid}@example.com`;
    await createAndVerifyUser(request, buyerEmail);
    const buyerToken = await loginAndGetToken(request, buyerEmail);
    await request.post(`${API}/orders`, {
      headers: { Authorization: `Bearer ${buyerToken}` },
      data: { carId, message: "Hello, is the Leaf still for sale?" },
    });

    // 卖家登录：在 Messages 收件箱里看到这个对话，打开它
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(sellerEmail, "Test@123456");

    await page.goto("/messages");

    const conversationLink = page.getByRole("link", {
      name: new RegExp(`Seller Sales Car ${uid}`),
    });
    await expect(conversationLink).toBeVisible({ timeout: 10000 });
    await expect(conversationLink).toContainText("Open");
    await conversationLink.click();

    await expect(page).toHaveURL(/\/messages\/\d+/);
    await expect(page.getByText(/is the leaf still for sale/i)).toBeVisible({
      timeout: 10000,
    });

    // 卖家把车卖给这位买家：先出现确认对话框，确认后对话变为已成交
    await page.getByRole("button", { name: /sell to this buyer/i }).click();
    await page.getByRole("button", { name: /confirm sale/i }).click();

    await expect(page.getByText(/sale confirmed/i)).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText("Sold", { exact: true })).toBeVisible({
      timeout: 10000,
    });

    // 成交记录：My Sales 里有这辆车
    await page.goto("/profile/sales");
    await expect(page.getByText(`Seller Sales Car ${uid}`)).toBeVisible({
      timeout: 10000,
    });
  });

  // ── 测试6：卖家在对话里回复买家 ──────────────────────────────
  // 车辆和对话的准备全部走 API；卖家看到未读、打开对话并回复是真正要验证的行为，走 UI；
  // 买家那一侧用 API 确认回复已经送达
  test("测试6：卖家在对话里回复买家", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);

    // 准备车辆
    const sellerEmail = `test-seller5-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);

    const carRes = await request.post(`${API}/cars`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: {
        title: `Conversation Car ${uid}`,
        brand: "Toyota",
        model: "Prius",
        year: 2019,
        price: 22000,
        mileage: 40000,
      },
    });
    const carId = (await carRes.json()).data.id;

    await request.post(`${API}/cars/${carId}/submit`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });

    await request.post(`${API}/admin/cars/${carId}/approve`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });

    // 买家发起对话（带第一条消息）
    const buyerEmail = `test-buyer5-${uid}@example.com`;
    await createAndVerifyUser(request, buyerEmail);
    const buyerToken = await loginAndGetToken(request, buyerEmail);
    const conversationRes = await request.post(`${API}/orders`, {
      headers: { Authorization: `Bearer ${buyerToken}` },
      data: { carId, message: "Hello, is the Prius still available?" },
    });
    const orderId = (await conversationRes.json()).data.id;

    // 卖家登录：顶栏的 Messages 图标上有 1 条未读，点开能看到这个对话
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(sellerEmail, "Test@123456");

    const messagesButton = page.getByRole("button", { name: "Messages (1 unread)" });
    await expect(messagesButton).toBeVisible({ timeout: 10000 });
    await messagesButton.click();
    await page
      .getByRole("link", { name: new RegExp(`Conversation Car ${uid}.*1 unread`) })
      .click();

    // 点开的对话在右下角的小窗里显示，当前页面没有跳转
    const chat = page.getByRole("region", { name: "Conversation" });
    await expect(chat.getByText("Hello, is the Prius still available?")).toBeVisible({
      timeout: 10000,
    });
    await expect(page).not.toHaveURL(/\/messages/);

    // 打开对话就标记为已读：顶栏图标上的红标消失
    await expect(
      page.getByRole("button", { name: "Messages", exact: true }),
    ).toBeVisible({ timeout: 10000 });

    // 卖家在小窗里回复：消息出现在对话里
    await chat.getByLabel("Write a message").fill("Yes it is, come and see it.");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await expect(chat.getByText("Yes it is, come and see it.")).toBeVisible({
      timeout: 10000,
    });

    // 小窗里的"展开"进入完整的对话页，小窗随之关闭，对话内容还在
    await chat.getByRole("link", { name: "Open full conversation" }).click();
    await expect(page).toHaveURL(new RegExp(`/messages/${orderId}`));
    await expect(chat).toHaveCount(0);
    await expect(page.getByText("Yes it is, come and see it.")).toBeVisible({
      timeout: 10000,
    });

    // Minimise 收回小窗，回到展开之前的页面
    await page.getByRole("button", { name: "Minimise" }).click();
    await expect(page).not.toHaveURL(/\/messages/);
    await expect(chat.getByText("Yes it is, come and see it.")).toBeVisible({
      timeout: 10000,
    });

    // Messages 收件箱里这个对话的预览是自己发的最新消息，前面加 You:
    await page.goto("/messages");
    await expect(
      page.getByRole("link", { name: new RegExp(`Conversation Car ${uid}.*You: Yes it is`) }),
    ).toBeVisible({ timeout: 10000 });

    // 买家那一侧：对话里有两条消息，按发送顺序排列
    const messagesRes = await request.get(`${API}/orders/${orderId}/messages`, {
      headers: { Authorization: `Bearer ${buyerToken}` },
    });
    const messages = (await messagesRes.json()).data;
    expect(messages).toHaveLength(2);
    expect(messages[0].body).toBe("Hello, is the Prius still available?");
    expect(messages[1].body).toBe("Yes it is, come and see it.");
  });

  // ── 测试7：买家关闭对话 ──────────────────────────────────────
  // 车辆和对话的准备全部走 API；买家关闭对话是真正要验证的行为，走 UI；
  // 卖家那一侧和车辆的状态用 API 确认：对话变成只读，车辆不受影响
  test("测试7：买家关闭对话，卖家撤回车辆", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);

    const sellerEmail = `test-seller6-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);
    const carId = await createPublishedCar(
      request,
      sellerToken,
      adminToken,
      `Close Car ${uid}`,
    );

    const buyerEmail = `test-buyer6-${uid}@example.com`;
    await createAndVerifyUser(request, buyerEmail);
    const buyerToken = await loginAndGetToken(request, buyerEmail);
    const { id: orderId } = await startConversation(
      request,
      buyerToken,
      carId,
      "Is the Fit still for sale?",
    );

    // 买家登录，在 Messages 收件箱里打开这个对话
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(buyerEmail, "Test@123456");
    await page.goto("/messages");
    await page.getByRole("link", { name: new RegExp(`Close Car ${uid}`) }).click();
    await expect(page).toHaveURL(new RegExp(`/messages/${orderId}`));
    await expect(page.getByText("Open", { exact: true })).toBeVisible({
      timeout: 10000,
    });

    // 关闭对话：先出现确认对话框，确认后对话变为已关闭、输入框被只读提示替换
    await page.getByRole("button", { name: "Close conversation" }).click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Close this conversation?" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Close conversation" }).click();

    await expect(page.getByText("Conversation closed.")).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText("Closed", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText(/this conversation is closed/i)).toBeVisible();
    await expect(page.getByLabel("Write a message")).toHaveCount(0);

    // 卖家那一侧：不能再发消息（409），仍然可以阅读已有的消息
    const sendRes = await request.post(`${API}/orders/${orderId}/messages`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
      data: { body: "Anyone there?" },
    });
    expect(sendRes.status()).toBe(409);

    const readRes = await request.get(`${API}/orders/${orderId}/messages`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });
    expect(readRes.status()).toBe(200);
    expect((await readRes.json()).data).toHaveLength(1);

    // 关闭对话不改变车辆：仍是 Published，车辆页上的按钮变回 Contact seller
    const carRes = await request.get(`${API}/cars/${carId}`);
    expect((await carRes.json()).data.status).toBe("Published");

    await page.goto(`/cars/${carId}`);
    await expect(
      page.getByRole("button", { name: "Contact seller" }),
    ).toBeVisible({ timeout: 10000 });

    // 卖家撤回车辆时，未结束的对话随之关闭：买家再发起一个对话，然后卖家在页面上撤回。
    // 放在这个测试里复用已经准备好的卖家和买家，避免增加登录次数（登录接口限流）
    const { id: secondOrderId } = await startConversation(
      request,
      buyerToken,
      carId,
      "I am back. Is it still for sale?",
    );

    // 换成卖家登录：清掉买家的 Cookie 和本地保存的登录状态
    await page.context().clearCookies();
    await page.evaluate(() => localStorage.clear());
    await loginPage.loginAndWait(sellerEmail, "Test@123456");

    await page.goto("/profile/listings");
    const card = page.getByTestId(`listing-card-${carId}`);
    await card.getByRole("button", { name: "Withdraw" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Withdraw listing" })
      .click();
    await expect(page.getByText("Listing withdrawn.")).toBeVisible({
      timeout: 10000,
    });
    await expect(card.getByText("Draft", { exact: true })).toBeVisible();

    const closedRes = await request.get(`${API}/orders/${secondOrderId}`, {
      headers: { Authorization: `Bearer ${buyerToken}` },
    });
    expect((await closedRes.json()).data.status).toBe("Cancelled");
  });

  // ── 测试8：买家评价卖家 ──────────────────────────────────────
  // 车辆、对话和卖家确认成交的准备全部走 API；
  // 买家在 My Purchases 里评价卖家是真正要验证的行为，走 UI；卖家的评分用 API 确认
  test("测试8：买家评价卖家", async ({ page, request }) => {
    const uid = Date.now().toString().slice(-6);

    const sellerEmail = `test-seller7-${uid}@example.com`;
    await createAndVerifyUser(request, sellerEmail);
    const sellerToken = await loginAndGetToken(request, sellerEmail);
    const carId = await createPublishedCar(
      request,
      sellerToken,
      adminToken,
      `Review Car ${uid}`,
    );

    const buyerEmail = `test-buyer7-${uid}@example.com`;
    await createAndVerifyUser(request, buyerEmail);
    const buyerToken = await loginAndGetToken(request, buyerEmail);
    const { id: orderId, sellerId } = await startConversation(
      request,
      buyerToken,
      carId,
      "I would like to buy the Fit.",
    );

    // 卖家确认把车卖给这位买家，只有成交后的买家才能评价
    const saleRes = await request.post(`${API}/orders/${orderId}/complete`, {
      headers: { Authorization: `Bearer ${sellerToken}` },
    });
    expect(saleRes.ok()).toBeTruthy();

    // 买家登录，在 My Purchases 里看到这笔已完成的购买
    const loginPage = new LoginPage(page);
    await loginPage.loginAndWait(buyerEmail, "Test@123456");
    await page.goto("/profile/purchases");
    await expect(page.getByText(`Review Car ${uid}`)).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText("Purchased", { exact: true })).toBeVisible();

    // 打开评价对话框：不选星级直接提交，提示先选择评分
    await page.getByRole("button", { name: "Review seller" }).click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: /Review seller/ }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Submit review" }).click();
    await expect(dialog.getByText("Please choose a rating")).toBeVisible();

    // 选 5 星、写评论并提交：星星是用 sr-only 的 radio 实现的，点击包着它的 label
    await dialog.locator("label", { hasText: "5 stars" }).click();
    await dialog.getByLabel("Comment (optional)").fill("Smooth sale, thanks!");
    await dialog.getByRole("button", { name: "Submit review" }).click();

    await expect(page.getByText("Thanks for your review!")).toBeVisible({
      timeout: 10000,
    });
    // 已评价的订单不再显示评价按钮
    await expect(page.getByRole("button", { name: "Review seller" })).toHaveCount(0);

    // 卖家的评分已更新：1 条评价，平均 5 分
    const ratingRes = await request.get(`${API}/reviews/seller/${sellerId}`);
    const rating = (await ratingRes.json()).data;
    expect(rating.totalReviews).toBe(1);
    expect(rating.averageRating).toBe(5);
  });
});
