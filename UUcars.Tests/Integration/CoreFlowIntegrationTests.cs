using System.Net;
using Microsoft.EntityFrameworkCore;
using UUcars.API.DTOs.Responses;
using UUcars.API.Entities;
using UUcars.API.Entities.Audit;
using UUcars.API.Entities.Enums;

namespace UUcars.Tests.Integration;

// 只保留通过 HTTP 验证 API 核心流程的测试步骤和断言。
[Collection("Integration")]
public class CoreFlowIntegrationTests : IntegrationTestBase
{
    public CoreFlowIntegrationTests(ApiIntegrationTestFactory factory)
        : base(factory)
    {
    }

    // =========================================================
    // 本地认证：注册、邮箱验证和密码登录
    // =========================================================

    [Fact]
    public async Task Register_WithValidData_ShouldReturn201()
    {
        var response = await Client.PostAsync("/auth/register", JsonContent(new
        {
            username = "testuser",
            email = "test@example.com",
            password = "Test@123456"
        }));

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);

        var result = await DeserializeAsync<ApiResponse<UserData>>(response);
        Assert.NotNull(result);
        Assert.True(result.Success);
        Assert.Equal("test@example.com", result.Data?.Email);
        Assert.Equal("User", result.Data?.Role);
    }

    [Fact]
    public async Task Register_WithDuplicateEmail_ShouldReturn409()
    {
        // 先注册一次
        await Client.PostAsync("/auth/register", JsonContent(new
        {
            username = "user1",
            email = "duplicate@example.com",
            password = "Test@123456"
        }));

        // 用同一个邮箱再注册
        var response = await Client.PostAsync("/auth/register", JsonContent(new
        {
            username = "user2",
            email = "duplicate@example.com",
            password = "Test@123456"
        }));

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
    }

    [Fact]
    public async Task Login_WithValidCredentials_ShouldReturnToken()
    {
        await Client.PostAsync("/auth/register", JsonContent(new
        {
            username = "testuser",
            email = "test@example.com",
            password = "Test@123456"
        }));

        // V3 更新：直接从数据库取 Token
        await using var db = CreateDbContext();
        var user = await db.Users
            .FirstOrDefaultAsync(u => u.Email == "test@example.com");
        var verifyToken = user!.EmailConfirmationToken;

        await Client.GetAsync($"/auth/verify-email?token={verifyToken}");

        var response = await Client.PostAsync("/auth/login", JsonContent(new
        {
            email = "test@example.com",
            password = "Test@123456"
        }));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        var result = await DeserializeAsync<ApiResponse<LoginData>>(response);
        Assert.NotNull(result?.Data?.Token);
        Assert.NotEmpty(result!.Data!.Token);
    }

    // =========================================================
    // Google 认证：Google 身份映射为 UUcars 会话
    // =========================================================

    [Fact]
    public async Task GoogleLogin_WithValidToken_ShouldCreateSession()
    {
        // FakeGoogleIdTokenService 为普通测试 Token 返回固定、已验证的 Google Payload。
        var response = await Client.PostAsync(
            "/auth/google",
            JsonContent(new
            {
                idToken = "valid-google-token"
            }));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        // 响应 Body 返回 UUcars Access Token。
        var result =
            await DeserializeAsync<ApiResponse<LoginData>>(response);

        Assert.NotNull(result?.Data);
        Assert.NotEmpty(result!.Data!.Token);

        // Refresh Token 只通过 HttpOnly Cookie 返回，不出现在响应 Body。
        Assert.Contains(
            response.Headers.GetValues("Set-Cookie"),
            value => value.StartsWith(
                "refreshToken=",
                StringComparison.OrdinalIgnoreCase));

        await using var db = CreateDbContext();

        // 首次 Google 登录应保存一个没有本地密码的 User 和关联记录。
        var user = await db.Users
            .Include(item => item.ExternalLogins)
            .SingleAsync(item =>
                item.Email == "google-user@gmail.com");

        Assert.Null(user.PasswordHash);
        Assert.True(user.EmailConfirmed);

        var externalLogin = Assert.Single(user.ExternalLogins);
        Assert.Equal("Google", externalLogin.Provider);
        Assert.Equal("fake-google-subject", externalLogin.ProviderSubject);

        // 返回的 Access Token 可以访问现有的受保护接口。
        SetBearerToken(result.Data.Token);

        var currentUserResponse =
            await Client.GetAsync("/users/me");

        Assert.Equal(HttpStatusCode.OK, currentUserResponse.StatusCode);
    }

    [Fact]
    public async Task GoogleLogin_WithInvalidToken_ShouldReturn401()
    {
        // FakeGoogleIdTokenService 对该固定值模拟 Google 验证失败。
        var response = await Client.PostAsync(
            "/auth/google",
            JsonContent(new
            {
                idToken = "invalid-google-token"
            }));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);

        await using var db = CreateDbContext();

        // 验证失败时，不应创建 User、ExternalLogin 或登录会话。
        Assert.False(await db.Users.AnyAsync(item =>
            item.Email == "google-user@gmail.com"));
        Assert.False(await db.ExternalLogins.AnyAsync());
    }

    // =========================================================
    // 认证保护：受保护接口必须要求有效 UUcars Access Token
    // =========================================================

    [Fact]
    public async Task GetMe_WithoutToken_ShouldReturn401()
    {
        // 验证 JWT 中间件确实在保护这个接口
        var response = await Client.GetAsync("/users/me");
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task GetMe_WithValidToken_ShouldReturnUserInfo()
    {
        var token = await RegisterAndLoginAsync();
        SetBearerToken(token);

        var response = await Client.GetAsync("/users/me");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var result = await DeserializeAsync<ApiResponse<UserData>>(response);
        Assert.True(result?.Success);
        Assert.Equal("test@example.com", result?.Data?.Email);
    }

    // =========================================================
    // 核心业务链路：发布车辆、审核、下单和取消订单
    // =========================================================

    [Fact]
    public async Task FullFlow_RegisterLoginCreateCarSubmit_ShouldWork()
    {
        // 这个测试验证完整的卖家操作链路：
        // 注册 → 登录 → 创建草稿 → 查看我的车辆 → 提交审核 → 验证公开列表

        // Step 1：注册并登录
        var token = await RegisterAndLoginAsync(
            "seller@example.com",
            "seller");
        SetBearerToken(token);

        // Step 2：创建车辆草稿
        var createResponse = await Client.PostAsync("/cars", JsonContent(new
        {
            title = "2020款宝马3系",
            brand = "BMW",
            model = "3 Series",
            year = 2020,
            price = 260000,
            mileage = 15000
        }));

        Assert.Equal(HttpStatusCode.Created, createResponse.StatusCode);
        var car = (await DeserializeAsync<ApiResponse<CarData>>(createResponse))?.Data;
        Assert.Equal("Draft", car?.Status);

        // Step 3：卖家能在"我的车辆"列表看到草稿
        var myListResponse = await Client.GetAsync("/cars/my-listings");
        Assert.Equal(HttpStatusCode.OK, myListResponse.StatusCode);
        var myList = (await DeserializeAsync<ApiResponse<PagedData<CarData>>>(myListResponse))?.Data;
        Assert.Equal(1, myList?.TotalCount);

        // Step 4：提交审核
        var submitResponse = await Client.PostAsync($"/cars/{car!.Id}/submit", null);
        Assert.Equal(HttpStatusCode.OK, submitResponse.StatusCode);
        var submitted = (await DeserializeAsync<ApiResponse<CarData>>(submitResponse))?.Data;
        Assert.Equal("PendingReview", submitted?.Status);

        // Step 5：公开列表里不应该出现这辆车（还未 Published）
        ClearBearerToken();
        var publicListResponse = await Client.GetAsync("/cars");
        var publicList = (await DeserializeAsync<ApiResponse<PagedData<CarData>>>(publicListResponse))?.Data;
        Assert.Equal(0, publicList?.TotalCount);
    }

    [Fact]
    public async Task AdminFlow_ApproveCarConversationAndSale_ShouldWork()
    {
        // 验证完整的平台业务闭环：
        // 卖家发车 → Admin 审核通过 → 买家发对话（车辆保持 Published）→ 重复对话被拒绝
        // → 买家关闭对话后可重新发起对话 → 卖家确认成交 → 车辆变 Sold

        // Step 1：卖家创建并提交车辆
        var sellerToken = await RegisterAndLoginAsync(
            "seller@example.com",
            "seller");
        SetBearerToken(sellerToken);

        var createResponse = await Client.PostAsync("/cars", JsonContent(new
        {
            title = "2020款宝马3系", brand = "BMW", model = "3 Series",
            year = 2020, price = 260000, mileage = 15000
        }));
        var car = (await DeserializeAsync<ApiResponse<CarData>>(createResponse))?.Data;
        await Client.PostAsync($"/cars/{car!.Id}/submit", null);

        // Step 2：Admin 登录并审核通过
        // Admin 测试账号由 IntegrationTestBase 在测试开始前准备。
        var adminLoginResponse = await Client.PostAsync("/auth/login", JsonContent(new
        {
            email = "admin@uucars.com",
            password = "Admin@123456"
        }));
        var adminToken = (await DeserializeAsync<ApiResponse<LoginData>>(adminLoginResponse))?.Data?.Token;
        SetBearerToken(adminToken!);

        var approveResponse = await Client.PostAsync($"/admin/cars/{car.Id}/approve", null);
        Assert.Equal(HttpStatusCode.OK, approveResponse.StatusCode);

        // Step 3：验证车辆出现在公开列表
        ClearBearerToken();
        var publicListResponse = await Client.GetAsync("/cars");
        var publicList = (await DeserializeAsync<ApiResponse<PagedData<CarData>>>(publicListResponse))?.Data;
        Assert.Equal(1, publicList?.TotalCount);
        Assert.Equal("Published", publicList?.Items?.First().Status);

        // Step 4：买家注册登录并发起对话
        var buyerToken = await RegisterAndLoginAsync(
            "buyer@example.com",
            "buyer");
        SetBearerToken(buyerToken);

        var conversationResponse = await Client.PostAsync("/orders", JsonContent(new
        {
            carId = car.Id,
            message = "Is it still available?"
        }));
        Assert.Equal(HttpStatusCode.Created, conversationResponse.StatusCode);
        var conversation = (await DeserializeAsync<ApiResponse<OrderData>>(conversationResponse))?.Data;
        Assert.Equal("Pending", conversation?.Status);
        Assert.Equal(260000, conversation?.Price); // 挂牌价
        Assert.Equal("Published", conversation?.CarStatus);
        Assert.Equal("Is it still available?", conversation?.LastMessage);

        // Step 5：对话不会改变车辆，车辆仍在公开列表里
        ClearBearerToken();
        var publicListAfterConversation = await Client.GetAsync("/cars");
        var afterConversationData = (await DeserializeAsync<ApiResponse<PagedData<CarData>>>(publicListAfterConversation))?.Data;
        Assert.Equal(1, afterConversationData?.TotalCount);

        // Step 6：同一个买家不能对同一辆车重复发起未关闭的对话
        SetBearerToken(buyerToken);
        var duplicateResponse = await Client.PostAsync("/orders", JsonContent(new
        {
            carId = car.Id,
            message = "Asking again"
        }));
        Assert.Equal(HttpStatusCode.Conflict, duplicateResponse.StatusCode);

        // Step 7：买家关闭对话，车辆仍是 Published，买家可以重新发起对话
        var withdrawResponse = await Client.PostAsync($"/orders/{conversation!.Id}/cancel", null);
        Assert.Equal(HttpStatusCode.OK, withdrawResponse.StatusCode);

        var secondConversationResponse = await Client.PostAsync("/orders", JsonContent(new
        {
            carId = car.Id,
            message = "Is it still available now?"
        }));
        Assert.Equal(HttpStatusCode.Created, secondConversationResponse.StatusCode);
        var secondConversation = (await DeserializeAsync<ApiResponse<OrderData>>(secondConversationResponse))?.Data;

        // Step 8：只有这辆车的卖家可以确认成交，买家自己不行
        var buyerCompleteResponse = await Client.PostAsync($"/orders/{secondConversation!.Id}/complete", null);
        Assert.Equal(HttpStatusCode.Forbidden, buyerCompleteResponse.StatusCode);

        SetBearerToken(sellerToken);
        var completeResponse = await Client.PostAsync($"/orders/{secondConversation.Id}/complete", null);
        Assert.Equal(HttpStatusCode.OK, completeResponse.StatusCode);
        var completed = (await DeserializeAsync<ApiResponse<OrderData>>(completeResponse))?.Data;
        Assert.Equal("Completed", completed?.Status);

        // Step 9：车辆已售出，从公开列表消失
        ClearBearerToken();
        var publicListAfterSale = await Client.GetAsync("/cars");
        var afterSaleData = (await DeserializeAsync<ApiResponse<PagedData<CarData>>>(publicListAfterSale))?.Data;
        Assert.Equal(0, afterSaleData?.TotalCount);

        // Step 10：成交记录和对话收件箱
        // 买家的"我的购买"传 status=Completed 只有这一笔成交；不传状态时包含被关闭的第一个对话（和以前一致）
        SetBearerToken(buyerToken);
        var completedPurchases = await GetOrderListAsync("/orders/my-purchases?status=Completed");
        Assert.Equal(secondConversation.Id, Assert.Single(completedPurchases).Id);
        Assert.Equal(2, (await GetOrderListAsync("/orders/my-purchases")).Count);

        // 卖家的"我的销售"同理
        SetBearerToken(sellerToken);
        var completedSales = await GetOrderListAsync("/orders/my-sales?status=Completed");
        Assert.Equal(secondConversation.Id, Assert.Single(completedSales).Id);

        // 车主的车辆列表和详情都带上成交对话的 Id，不是被关闭的第一个对话
        var listingsResponse = await Client.GetAsync("/cars/my-listings");
        var listings = (await DeserializeAsync<ApiResponse<PagedData<CarData>>>(listingsResponse))!.Data!;
        Assert.Equal(secondConversation.Id, Assert.Single(listings.Items).SaleConversationId);
        var soldCarResponse = await Client.GetAsync($"/cars/{car.Id}");
        var soldCar = (await DeserializeAsync<ApiResponse<CarData>>(soldCarResponse))!.Data!;
        Assert.Equal(secondConversation.Id, soldCar.SaleConversationId);

        // 对话收件箱：买家和卖家各看到这两个对话；按角色筛选后，卖家只有 selling，没有 buying
        var sellerInbox = await GetOrderListAsync("/orders/my-conversations");
        Assert.Equal(2, sellerInbox.Count);
        Assert.Equal(2, (await GetOrderListAsync("/orders/my-conversations?role=selling")).Count);
        Assert.Empty(await GetOrderListAsync("/orders/my-conversations?role=buying"));

        // 角色不在白名单里时返回 400
        var badRoleResponse = await Client.GetAsync("/orders/my-conversations?role=admin");
        Assert.Equal(HttpStatusCode.BadRequest, badRoleResponse.StatusCode);
    }

    // 读取当前登录用户在某辆车上未关闭的对话 Id，没有则为 null
    private async Task<int?> GetOpenConversationIdAsync(int carId)
    {
        var response = await Client.GetAsync($"/orders/open-conversation?carId={carId}");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var data = (await DeserializeAsync<ApiResponse<OpenConversationData>>(response))?.Data;
        return data!.ConversationId;
    }

    // 读取当前登录用户还没读的消息总数
    private async Task<int> GetUnreadTotalAsync()
    {
        var response = await Client.GetAsync("/orders/unread-count");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var data = (await DeserializeAsync<ApiResponse<UnreadCountData>>(response))?.Data;
        return data!.Count;
    }

    // 读取当前登录用户的订单列表（我的购买、我的销售、对话收件箱共用同一种返回结构）
    private async Task<List<OrderData>> GetOrderListAsync(string url)
    {
        var response = await Client.GetAsync(url);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var data = (await DeserializeAsync<ApiResponse<PagedData<OrderData>>>(response))?.Data;
        return data!.Items;
    }

    [Fact]
    public async Task Conversation_BuyerAndSeller_ShouldExchangeMessagesAndRespectParticipantsAndClosedConversation()
    {
        // 验证对话里的对话：
        // 买家发对话（第一条消息）→ 卖家看到未读并标记已读 → 卖家回复 → 买家看到未读和两条消息
        // → 无关用户和 Admin 都不能读写 → 买家关闭对话后对话变只读

        // Step 1：卖家发布一辆车（创建、提交、Admin 审核通过）
        var sellerToken = await RegisterAndLoginAsync("conv-seller@example.com", "conv-seller");
        SetBearerToken(sellerToken);

        var createResponse = await Client.PostAsync("/cars", JsonContent(new
        {
            title = "Conversation test car", brand = "Toyota", model = "Corolla",
            year = 2020, price = 20000, mileage = 30000
        }));
        var car = (await DeserializeAsync<ApiResponse<CarData>>(createResponse))?.Data;
        await Client.PostAsync($"/cars/{car!.Id}/submit", null);

        var adminLoginResponse = await Client.PostAsync("/auth/login", JsonContent(new
        {
            email = "admin@uucars.com",
            password = "Admin@123456"
        }));
        var adminToken = (await DeserializeAsync<ApiResponse<LoginData>>(adminLoginResponse))?.Data?.Token;
        SetBearerToken(adminToken!);
        var approveResponse = await Client.PostAsync($"/admin/cars/{car.Id}/approve", null);
        Assert.Equal(HttpStatusCode.OK, approveResponse.StatusCode);

        // Step 2：买家发起对话，第一条消息是买家写的
        var buyerToken = await RegisterAndLoginAsync("conv-buyer@example.com", "conv-buyer");
        var strangerToken = await RegisterAndLoginAsync("conv-stranger@example.com", "conv-stranger");

        SetBearerToken(buyerToken);
        var conversationResponse = await Client.PostAsync("/orders", JsonContent(new
        {
            carId = car.Id,
            message = "Is it still available?"
        }));
        Assert.Equal(HttpStatusCode.Created, conversationResponse.StatusCode);
        var conversation = (await DeserializeAsync<ApiResponse<OrderData>>(conversationResponse))?.Data;
        var messagesUrl = $"/orders/{conversation!.Id}/messages";

        // 买家在这辆车上有一个未关闭的对话；车辆详情页据此把 Contact seller 换成 View conversation。
        // 别的用户在这辆车上没有
        Assert.Equal(conversation.Id, await GetOpenConversationIdAsync(car.Id));
        SetBearerToken(strangerToken);
        Assert.Null(await GetOpenConversationIdAsync(car.Id));
        SetBearerToken(buyerToken);

        // Step 3：买家读取对话，只有自己写的第一条消息
        var buyerMessagesResponse = await Client.GetAsync(messagesUrl);
        Assert.Equal(HttpStatusCode.OK, buyerMessagesResponse.StatusCode);
        var buyerMessages = (await DeserializeAsync<ApiResponse<List<MessageData>>>(buyerMessagesResponse))?.Data;
        var firstMessage = Assert.Single(buyerMessages!);
        Assert.Equal("Is it still available?", firstMessage.Body);
        Assert.Equal("conv-buyer", firstMessage.SenderUsername);

        // Step 4：卖家的销售列表里这个对话有 1 条未读；标记已读后变为 0
        SetBearerToken(sellerToken);
        var salesBefore = await GetOrderListAsync("/orders/my-sales");
        Assert.Equal(1, salesBefore.Single(o => o.Id == conversation.Id).UnreadCount);
        // 顶栏红标用的未读总数同样是 1
        Assert.Equal(1, await GetUnreadTotalAsync());

        var markReadResponse = await Client.PostAsync($"{messagesUrl}/read", null);
        Assert.Equal(HttpStatusCode.OK, markReadResponse.StatusCode);
        var salesAfter = await GetOrderListAsync("/orders/my-sales");
        Assert.Equal(0, salesAfter.Single(o => o.Id == conversation.Id).UnreadCount);
        Assert.Equal(0, await GetUnreadTotalAsync());

        // Step 5：卖家回复；买家的对话列表里出现 1 条未读，对话里有两条消息
        var replyResponse = await Client.PostAsync(messagesUrl, JsonContent(new { body = "Yes it is. Come and see it." }));
        Assert.Equal(HttpStatusCode.Created, replyResponse.StatusCode);

        SetBearerToken(buyerToken);
        var purchasesResponse = await Client.GetAsync("/orders/my-purchases");
        var purchases = (await DeserializeAsync<ApiResponse<PagedData<OrderData>>>(purchasesResponse))?.Data;
        var purchase = purchases!.Items.Single(o => o.Id == conversation.Id);
        Assert.Equal(1, purchase.UnreadCount);
        // 最新一条消息是卖家发的：预览里不是 "You:"
        Assert.Equal("Yes it is. Come and see it.", purchase.LastMessage);
        Assert.NotEqual(conversation.BuyerId, purchase.LastMessageSenderId);
        Assert.Equal(1, await GetUnreadTotalAsync());

        var bothMessagesResponse = await Client.GetAsync(messagesUrl);
        var bothMessages = (await DeserializeAsync<ApiResponse<List<MessageData>>>(bothMessagesResponse))?.Data;
        Assert.Equal(2, bothMessages!.Count);
        Assert.Equal("conv-seller", bothMessages[1].SenderUsername);

        // Step 6：无关用户和 Admin 不能读写，也不能查看对话详情
        foreach (var token in new[] { strangerToken, adminToken! })
        {
            SetBearerToken(token);
            Assert.Equal(HttpStatusCode.Forbidden, (await Client.GetAsync(messagesUrl)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden,
                (await Client.PostAsync(messagesUrl, JsonContent(new { body = "Hi" }))).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await Client.PostAsync($"{messagesUrl}/read", null)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await Client.GetAsync($"/orders/{conversation.Id}")).StatusCode);
        }

        // Step 7：空消息被拒绝
        SetBearerToken(buyerToken);
        var emptyResponse = await Client.PostAsync(messagesUrl, JsonContent(new { body = "   " }));
        Assert.Equal(HttpStatusCode.BadRequest, emptyResponse.StatusCode);

        // Step 8：买家关闭对话后，对话变只读：不能再发送，仍可阅读
        var withdrawResponse = await Client.PostAsync($"/orders/{conversation.Id}/cancel", null);
        Assert.Equal(HttpStatusCode.OK, withdrawResponse.StatusCode);

        var closedSendResponse = await Client.PostAsync(messagesUrl, JsonContent(new { body = "One more thing" }));
        Assert.Equal(HttpStatusCode.Conflict, closedSendResponse.StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await Client.GetAsync(messagesUrl)).StatusCode);
    }

    [Fact]
    public async Task SellerLifecycle_EditThenWithdrawPublishedCar_ShouldCloseOpenConversation()
    {
        // 在真实的 SQL Server 上验证：已上架车辆可以改价，对话列表显示新价格；
        // 撤回时车辆和对话在同一次保存里一起改变
        var sellerToken = await RegisterAndLoginAsync("seller@example.com", "seller");
        SetBearerToken(sellerToken);
        var createResponse = await Client.PostAsync("/cars", JsonContent(new
        {
            title = "2018 Toyota Prius", brand = "Toyota", model = "Prius",
            year = 2018, price = 15000, mileage = 90000
        }));
        var car = (await DeserializeAsync<ApiResponse<CarData>>(createResponse))!.Data!;
        await Client.PostAsync($"/cars/{car.Id}/submit", null);

        var adminLoginResponse = await Client.PostAsync("/auth/login", JsonContent(new
        {
            email = "admin@uucars.com",
            password = "Admin@123456"
        }));
        var adminToken = (await DeserializeAsync<ApiResponse<LoginData>>(adminLoginResponse))!.Data!.Token;
        SetBearerToken(adminToken);
        await Client.PostAsync($"/admin/cars/{car.Id}/approve", null);

        var buyerToken = await RegisterAndLoginAsync("buyer@example.com", "buyer");
        SetBearerToken(buyerToken);
        var conversationResponse = await Client.PostAsync("/orders", JsonContent(new
        {
            carId = car.Id,
            message = "Is it still available?"
        }));
        var conversation = (await DeserializeAsync<ApiResponse<OrderData>>(conversationResponse))!.Data!;

        // 卖家直接修改已上架车辆的价格
        SetBearerToken(sellerToken);
        var updateResponse = await Client.PutAsync($"/cars/{car.Id}", JsonContent(new
        {
            title = "2018 Toyota Prius", brand = "Toyota", model = "Prius",
            year = 2018, price = 14000, mileage = 90000
        }));
        Assert.Equal(HttpStatusCode.OK, updateResponse.StatusCode);

        // 买家的对话列表显示当前价格
        SetBearerToken(buyerToken);
        var listResponse = await Client.GetAsync("/orders/my-conversations");
        var list = (await DeserializeAsync<ApiResponse<PagedData<OrderData>>>(listResponse))!.Data!;
        Assert.Equal(14000, Assert.Single(list.Items).Price);

        // 卖家撤回车辆
        SetBearerToken(sellerToken);
        var withdrawResponse = await Client.PostAsync($"/cars/{car.Id}/withdraw", null);
        Assert.Equal(HttpStatusCode.OK, withdrawResponse.StatusCode);

        // 对话已关闭：可以阅读，不能再发送
        SetBearerToken(buyerToken);
        var closedResponse = await Client.GetAsync($"/orders/{conversation.Id}");
        var closed = (await DeserializeAsync<ApiResponse<OrderData>>(closedResponse))!.Data!;
        Assert.Equal("Cancelled", closed.Status);
        Assert.Equal("Draft", closed.CarStatus);
        var sendResponse = await Client.PostAsync(
            $"/orders/{conversation.Id}/messages", JsonContent(new { body = "Hello?" }));
        Assert.Equal(HttpStatusCode.Conflict, sendResponse.StatusCode);

        // 撤回后的车辆对公众不可见
        ClearBearerToken();
        Assert.Equal(HttpStatusCode.NotFound, (await Client.GetAsync($"/cars/{car.Id}")).StatusCode);
    }

    [Fact]
    public async Task AdminLifecycle_RejectThenTakeDown_ShouldRequireReasonAndCloseConversation()
    {
        // 标题和原因都取最长值：通知内容列最长 300，超过时 SQL Server 会让保存失败
        var title = new string('T', 100);
        var reason = new string('r', 150);

        var sellerToken = await RegisterAndLoginAsync("seller@example.com", "seller");
        SetBearerToken(sellerToken);
        var createResponse = await Client.PostAsync("/cars", JsonContent(new
        {
            title, brand = "Mazda", model = "Demio", year = 2016, price = 9000, mileage = 80000
        }));
        var car = (await DeserializeAsync<ApiResponse<CarData>>(createResponse))!.Data!;
        await Client.PostAsync($"/cars/{car.Id}/submit", null);

        var adminLoginResponse = await Client.PostAsync("/auth/login", JsonContent(new
        {
            email = "admin@uucars.com",
            password = "Admin@123456"
        }));
        var adminToken = (await DeserializeAsync<ApiResponse<LoginData>>(adminLoginResponse))!.Data!.Token;
        SetBearerToken(adminToken);

        // 拒绝必须给出原因
        var blankResponse = await Client.PostAsync(
            $"/admin/cars/{car.Id}/reject", JsonContent(new { reason = "   " }));
        Assert.Equal(HttpStatusCode.BadRequest, blankResponse.StatusCode);
        var rejectResponse = await Client.PostAsync(
            $"/admin/cars/{car.Id}/reject", JsonContent(new { reason }));
        Assert.Equal(HttpStatusCode.OK, rejectResponse.StatusCode);

        // 卖家重新提交，Admin 审核通过，买家发起对话
        SetBearerToken(sellerToken);
        await Client.PostAsync($"/cars/{car.Id}/submit", null);
        SetBearerToken(adminToken);
        await Client.PostAsync($"/admin/cars/{car.Id}/approve", null);

        var buyerToken = await RegisterAndLoginAsync("buyer@example.com", "buyer");
        SetBearerToken(buyerToken);
        var conversationResponse = await Client.PostAsync("/orders", JsonContent(new
        {
            carId = car.Id,
            message = "Is it still available?"
        }));
        var conversation = (await DeserializeAsync<ApiResponse<OrderData>>(conversationResponse))!.Data!;

        // 普通用户不能下架
        var forbiddenResponse = await Client.PostAsync(
            $"/admin/cars/{car.Id}/take-down", JsonContent(new { reason }));
        Assert.Equal(HttpStatusCode.Forbidden, forbiddenResponse.StatusCode);

        // Admin 按状态查看车辆，然后下架
        SetBearerToken(adminToken);
        var listResponse = await Client.GetAsync("/admin/cars?status=Published");
        var list = (await DeserializeAsync<ApiResponse<PagedData<CarData>>>(listResponse))!.Data!;
        Assert.Equal(car.Id, Assert.Single(list.Items).Id);

        var takeDownResponse = await Client.PostAsync(
            $"/admin/cars/{car.Id}/take-down", JsonContent(new { reason }));
        Assert.Equal(HttpStatusCode.OK, takeDownResponse.StatusCode);

        await using var db = CreateDbContext();
        Assert.Equal(CarStatus.Draft, (await db.Cars.SingleAsync(c => c.Id == car.Id)).Status);
        Assert.Equal(OrderStatus.Cancelled, (await db.Orders.SingleAsync(o => o.Id == conversation.Id)).Status);
        Assert.True(await db.Notifications.AnyAsync(n =>
            n.Type == NotificationTypes.ListingTakenDown && n.Message.Contains(reason)));
        Assert.True(await db.AuditLogs.AnyAsync(a =>
            a.Action == AuditActions.CarTakenDown && a.EntityId == car.Id && a.Detail == "Reason: " + reason));
    }

    [Fact]
    public async Task Database_ShouldRejectSecondPendingConversationFromSameBuyerForSameCar()
    {
        // 筛选唯一索引由数据库执行：服务层的检查在两次请求同时到达时拦不住，
        // 所以直接写数据库验证索引本身。InMemory 提供者不执行唯一索引，只能在 SQL Server 上验证
        var nowUtc = DateTime.UtcNow;

        await using var db = CreateDbContext();

        var seller = new User
        {
            Username = "index-seller",
            Email = "index-seller@example.com",
            PasswordHash = "test-hash",
            Role = UserRole.User,
            EmailConfirmed = true,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };
        var buyer = new User
        {
            Username = "index-buyer",
            Email = "index-buyer@example.com",
            PasswordHash = "test-hash",
            Role = UserRole.User,
            EmailConfirmed = true,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };
        db.Users.AddRange(seller, buyer);
        await db.SaveChangesAsync();

        var car = new Car
        {
            Title = "Index test car",
            Brand = "Toyota",
            Model = "Corolla",
            Year = 2020,
            Price = 10000m,
            Mileage = 50000,
            SellerId = seller.Id,
            Status = CarStatus.Published,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };
        db.Cars.Add(car);
        await db.SaveChangesAsync();

        Order NewConversation(OrderStatus status)
        {
            return new Order
            {
                CarId = car.Id,
                BuyerId = buyer.Id,
                SellerId = seller.Id,
                Price = car.Price,
                Status = status,
                CreatedAt = nowUtc,
                UpdatedAt = nowUtc
            };
        }

        // 第一个 Pending 对话可以保存
        var first = NewConversation(OrderStatus.Pending);
        db.Orders.Add(first);
        await db.SaveChangesAsync();

        // 同一个买家、同一辆车的第二个 Pending 对话被索引拒绝
        db.Orders.Add(NewConversation(OrderStatus.Pending));
        await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        db.ChangeTracker.Clear();

        // 第一个对话被关闭后，同一个买家可以再保存一个 Pending 对话
        var tracked = await db.Orders.SingleAsync(o => o.Id == first.Id);
        tracked.Status = OrderStatus.Cancelled;
        await db.SaveChangesAsync();

        db.Orders.Add(NewConversation(OrderStatus.Pending));
        await db.SaveChangesAsync();

        Assert.Equal(2, await db.Orders.CountAsync());
    }

    [Fact]
    public async Task AdminEndpoint_WithNonAdminToken_ShouldReturn403()
    {
        // 验证 Admin 接口的权限保护
        var userToken = await RegisterAndLoginAsync();
        SetBearerToken(userToken);

        var response = await Client.GetAsync("/admin/cars/pending");

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    // =========================================================
    // Admin Dashboard：平台统计和角色授权
    // =========================================================

    [Fact]
    public async Task GetAdminStats_AsAdmin_ShouldReturnCorrectStatistics()
    {
        // Arrange
        var nowUtc = DateTime.UtcNow;
        var todayUtc = nowUtc.Date;

        var startOfMonth = new DateTime(
            nowUtc.Year,
            nowUtc.Month,
            1,
            0, 0, 0,
            DateTimeKind.Utc);

        var startOfNextMonth = startOfMonth.AddMonths(1);

        await using var db = CreateDbContext();

        var seller = new User
        {
            Username = "stats-seller",
            Email = "stats-seller@example.com",
            PasswordHash = "test-hash",
            Role = UserRole.User,
            EmailConfirmed = true,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };

        var buyer = new User
        {
            Username = "stats-buyer",
            Email = "stats-buyer@example.com",
            PasswordHash = "test-hash",
            Role = UserRole.User,
            EmailConfirmed = true,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };

        db.Users.AddRange(seller, buyer);
        await db.SaveChangesAsync();

        // Published + Sold 共 11 个品牌。
        // Toyota 有 3 辆，其余品牌各 1 辆。
        // Top 10 排序后，ZzzTestBrand 应被排除。
        var marketCarDefinitions = new (string Brand, CarStatus Status)[]
        {
            ("Toyota", CarStatus.Published),
            ("Toyota", CarStatus.Published),
            ("Toyota", CarStatus.Sold),
            ("Mazda", CarStatus.Published),
            ("Honda", CarStatus.Published),
            ("Ford", CarStatus.Published),
            ("BMW", CarStatus.Published),
            ("Audi", CarStatus.Published),
            ("Nissan", CarStatus.Published),
            ("Hyundai", CarStatus.Published),
            ("Kia", CarStatus.Published),
            ("Suzuki", CarStatus.Published),
            ("ZzzTestBrand", CarStatus.Published)
        };

        var marketCars = marketCarDefinitions
            .Select((item, index) => new Car
            {
                Title = $"{item.Brand} test car {index + 1}",
                Brand = item.Brand,
                Model = "Test Model",
                Year = 2020,
                Price = 10000m,
                Mileage = 50000,
                SellerId = seller.Id,
                Status = item.Status,
                CreatedAt = nowUtc,
                UpdatedAt = nowUtc
            })
            .ToList();

        var pendingCar = new Car
        {
            Title = "Pending test car",
            Brand = "PendingBrand",
            Model = "Test Model",
            Year = 2020,
            Price = 10000m,
            Mileage = 50000,
            SellerId = seller.Id,
            Status = CarStatus.PendingReview,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };

        var draftCar = new Car
        {
            Title = "Draft test car",
            Brand = "DraftBrand",
            Model = "Test Model",
            Year = 2020,
            Price = 10000m,
            Mileage = 50000,
            SellerId = seller.Id,
            Status = CarStatus.Draft,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };

        var deletedCar = new Car
        {
            Title = "Deleted test car",
            Brand = "DeletedBrand",
            Model = "Test Model",
            Year = 2020,
            Price = 10000m,
            Mileage = 50000,
            SellerId = seller.Id,
            Status = CarStatus.Deleted,
            CreatedAt = nowUtc,
            UpdatedAt = nowUtc
        };

        db.Cars.AddRange(marketCars);
        db.Cars.AddRange(pendingCar, draftCar, deletedCar);
        await db.SaveChangesAsync();

        var soldCar = marketCars.Single(car => car.Status == CarStatus.Sold);

        db.Orders.AddRange(
            // 本月完成：计入 monthlyOrders（成交数）和 monthlyRevenue。
            new Order
            {
                CarId = soldCar.Id,
                BuyerId = buyer.Id,
                SellerId = seller.Id,
                Price = 10000m,
                Status = OrderStatus.Completed,
                CreatedAt = startOfMonth,
                UpdatedAt = nowUtc
            },

            // Pending 的对话还不是成交：
            // 既不计入 monthlyOrders，也不计入 monthlyRevenue。
            new Order
            {
                CarId = soldCar.Id,
                BuyerId = buyer.Id,
                SellerId = seller.Id,
                Price = 5000m,
                Status = OrderStatus.Pending,
                CreatedAt = startOfMonth,
                UpdatedAt = nowUtc
            },

            // 上月创建、本月完成：成交时间在本月，
            // 所以同时计入 monthlyOrders 和 monthlyRevenue。
            new Order
            {
                CarId = soldCar.Id,
                BuyerId = buyer.Id,
                SellerId = seller.Id,
                Price = 20000m,
                Status = OrderStatus.Completed,
                CreatedAt = startOfMonth.AddTicks(-1),
                UpdatedAt = nowUtc
            },

            // 下月第一刻创建并完成，
            // 不进入当前月份的成交数和成交额。
            new Order
            {
                CarId = soldCar.Id,
                BuyerId = buyer.Id,
                SellerId = seller.Id,
                Price = 40000m,
                Status = OrderStatus.Completed,
                CreatedAt = startOfNextMonth,
                UpdatedAt = startOfNextMonth
            },

            // 本月创建、已经关闭的对话：不是成交，不计入 monthlyOrders，
            // 也不计入 monthlyRevenue。如果成交数按创建的订单数统计，这一笔会被多算
            new Order
            {
                CarId = soldCar.Id,
                BuyerId = buyer.Id,
                SellerId = seller.Id,
                Price = 7000m,
                Status = OrderStatus.Cancelled,
                CreatedAt = startOfMonth,
                UpdatedAt = nowUtc
            });

        await db.SaveChangesAsync();

        // 使用测试数据库中已经存在的 Admin 登录
        var loginResponse = await Client.PostAsync(
            "/auth/login",
            JsonContent(new
            {
                email = "admin@uucars.com",
                password = "Admin@123456"
            }));

        var adminToken =
            (await DeserializeAsync<ApiResponse<LoginData>>(loginResponse))
            ?.Data?.Token;

        SetBearerToken(adminToken!);

        // Act
        var response = await Client.GetAsync("/admin/stats");

        // Assert
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        var result =
            await DeserializeAsync<ApiResponse<AdminStatsResponse>>(response);

        Assert.NotNull(result);
        Assert.True(result.Success);
        Assert.NotNull(result.Data);

        var stats = result.Data;

        // 13 辆 Published/Sold + Pending + Draft；
        // Deleted 不计入 totalCars。
        Assert.Equal(15, stats.TotalCars);
        Assert.Equal(1, stats.PendingCars);
        Assert.Equal(12, stats.PublishedCars);

        // 测试数据库保留 1 个 Admin，再加入 seller 和 buyer。
        Assert.Equal(3, stats.TotalUsers);

        // 当前月成交了 2 笔（Pending 和已关闭的对话不计入）；
        // 当前月成交金额为 10000 + 20000。
        Assert.Equal(2, stats.MonthlyOrders);
        Assert.Equal(30000m, stats.MonthlyRevenue);

        // Service 应返回连续的最近 30 个 UTC 日期。
        Assert.Equal(30, stats.DailyNewCars.Count);
        Assert.Equal(30, stats.DailyRevenue.Count);
        Assert.Equal(
            DateOnly.FromDateTime(todayUtc.AddDays(-29)),
            stats.DailyNewCars[0].Date);
        Assert.Equal(
            DateOnly.FromDateTime(todayUtc),
            stats.DailyNewCars[^1].Date);

        // 所有 16 辆车都在今天创建。
        // dailyNewCars 记录创建事件，因此 Deleted 也包含在内。
        Assert.Equal(
            16,
            stats.DailyNewCars.Single(item => item.Date == DateOnly.FromDateTime(todayUtc)).Count);

        // 两个 Completed 订单在今天完成。
        Assert.Equal(
            30000m,
            stats.DailyRevenue.Single(item => item.Date == DateOnly.FromDateTime(todayUtc)).Revenue);

        // 品牌只返回前 10。
        Assert.Equal(10, stats.BrandDistribution.Count);
        Assert.Equal("Toyota", stats.BrandDistribution[0].Brand);
        Assert.Equal(3, stats.BrandDistribution[0].Count);
        Assert.DoesNotContain(
            stats.BrandDistribution,
            item => item.Brand == "ZzzTestBrand");
    }

    [Fact]
    public async Task GetAdminStats_WithNonAdminToken_ShouldReturn403()
    {
        // Arrange
        var userToken = await RegisterAndLoginAsync(
            "stats-user@example.com",
            "stats-user");

        SetBearerToken(userToken);

        // Act
        var response = await Client.GetAsync("/admin/stats");

        // Assert
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }
}