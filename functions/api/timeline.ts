import type { Env } from "../_shared/types";
import { getEdgeCache, getTimelineCacheKey } from "../_shared/cache";
import { getGitHubConfig, loadBundleFromGitHub, loadDraftBundle } from "../_shared/github";
import { requireAdmin } from "../_shared/auth";
import { handleApiError, json } from "../_shared/http";

export const onRequestGet: PagesFunction<Env> = async ({ request, env, waitUntil }) => {
  try {
    const url = new URL(request.url);

    // 管理员编辑时看草稿（不缓存）
    if (url.searchParams.get("draft") === "1") {
      await requireAdmin(env, request);
      const { bundle, headSha } = await loadDraftBundle(env);
      return json({ ok: true, source: "draft", headSha, bundle });
    }

    const bypassCache = url.searchParams.get("fresh") === "1";
    const cache = getEdgeCache();
    const cacheKey = getTimelineCacheKey(request.url);

    if (!bypassCache && cache) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }

    const gh = getGitHubConfig(env);
    if (gh) {
      try {
        const { bundle, headSha } = await loadBundleFromGitHub(env);
        const ttl = Math.max(10, Math.min(3600, Number(env.TIMELINE_CACHE_TTL) || 60));
        const res = json(
          {
            ok: true,
            source: "github",
            repo: `${gh.owner}/${gh.repo}`,
            branch: gh.branch,
            headSha,
            bundle,
          },
          {
            headers: {
              "Cache-Control": `public, max-age=10, s-maxage=${ttl}`,
            },
          },
        );
        if (cache) {
          waitUntil(cache.put(cacheKey, res.clone()));
        }
        return res;
      } catch (ghErr) {
        // GitHub 临时抖动时降级读取 Pages 静态打包的兜底快照，确保前台永不白屏
        console.error("GitHub live fetch failed, falling back to static bundle:", ghErr);
      }
    }

    if (env.ASSETS) {
      const staticRes = await env.ASSETS.fetch(new Request(`${url.origin}/data/timeline.bundle.json`));
      if (staticRes.ok) {
        const bundle = await staticRes.json();
        return json({
          ok: true,
          source: "static-fallback",
          headSha: null,
          bundle,
        });
      }
    }

    return json({ ok: false, error: "未找到时间线快照文件。" }, { status: 404 });
  } catch (err) {
    return handleApiError(err);
  }
};
