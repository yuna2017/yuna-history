/** Workers 的 caches.default；在非 Cloudflare 运行时（本地开发、测试）返回 null */
export function getEdgeCache(): Cache | null {
  if (typeof caches === "undefined") return null;
  return (caches as unknown as { default?: Cache }).default || null;
}

export function getTimelineCacheKey(requestUrl: string): Request {
  const origin = new URL(requestUrl).origin;
  return new Request(`${origin}/api/timeline?v=cache`, { method: "GET" });
}

/**
 * 清除当前机房的时间线缓存。Cache API 按机房隔离，其他机房在 TIMELINE_CACHE_TTL 秒内过期；
 * 写接口会把最新 bundle 直接返回给操作者，所以操作者本人总能立刻看到结果。
 */
export async function purgeTimelineCache(requestUrl: string): Promise<void> {
  try {
    await getEdgeCache()?.delete(getTimelineCacheKey(requestUrl));
  } catch {
    // ignore
  }
}
