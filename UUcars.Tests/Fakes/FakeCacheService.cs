using UUcars.API.Services.Cache;

namespace UUcars.Tests.Fakes;

// 测试用的 CacheService：直接执行 factory，不做任何缓存
// 保证单元测试不依赖 Redis，行为和真实 CacheService 一致（逻辑透明）
public class FakeCacheService : ICacheService
{
    public async Task<T> GetOrSetAsync<T>(
        string key,
        Func<Task<T>> factory,
        TimeSpan ttl,
        CancellationToken cancellationToken = default)
    {
        // 直接执行 factory，不缓存
        return await factory();
    }

    public Task RemoveAsync(string key, CancellationToken cancellationToken = default)
    {
        return Task.CompletedTask;
    }

    // 记录被清理过的缓存前缀，测试可以据此断言"缓存有没有被清理"
    public List<string> RemovedPrefixes { get; } = new();

    public Task RemoveByPrefixAsync(string prefix, CancellationToken cancellationToken = default)
    {
        RemovedPrefixes.Add(prefix);
        return Task.CompletedTask;
    }
}