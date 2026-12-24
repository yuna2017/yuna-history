import type { Env } from "../../_shared/types";
import { getEdgeCache } from "../../_shared/cache";
import { getGitHubConfig, MEDIA_REL_PATH_RE, readMediaFromGitHub } from "../../_shared/github";
import { readSession } from "../../_shared/auth";

const IMMUTABLE = "public, max-age=31536000, immutable";

export const onRequestGet: PagesFunction<Env> = async ({ request, env, params, waitUntil }) => {
  const segs = Array.isArray(params.path) ? params.path : [String(params.path || "")];
  let relPath: string;
  try {
    relPath = segs.map((s) => decodeURIComponent(s)).join("/");
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  // 文件名带内容哈希（<事件 id>-<8 位哈希>.<ext>），路径白名单同时挡掉目录穿越
  if (!MEDIA_REL_PATH_RE.test(relPath)) {
    return new Response("Not Found", { status: 404 });
  }

  // 优先走 Pages 静态资产（已随部署构建落盘的文件极快）
  if (env.ASSETS) {
    const origin = new URL(request.url).origin;
    const staticRes = await env.ASSETS.fetch(new Request(`${origin}/assets/photos/${relPath}`));
    if (staticRes.ok) {
      const headers = new Headers(staticRes.headers);
      headers.set("Cache-Control", IMMUTABLE);
      return new Response(staticRes.body, { status: 200, headers });
    }
  }

  // 新上传但尚未完成 Pages 重新部署的图片：从 GitHub 主线读取，并写入边缘缓存避免重复回源
  const cache = getEdgeCache();
  const cacheKey = new Request(new URL(request.url).toString(), { method: "GET" });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const remote = await readMediaFromGitHub(env, relPath);
  if (!remote) {
    // 草稿里新上传、尚未发布的照片：只给管理员看，不进共享缓存
    const user = await readSession(env, request);
    const cfg = getGitHubConfig(env);
    if (user?.role === "admin" && cfg) {
      const draft = await readMediaFromGitHub(env, relPath, cfg.draftBranch);
      if (draft) {
        return new Response(draft.body, {
          status: 200,
          headers: {
            "Content-Type": draft.contentType,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
    }
    return new Response("Not Found", { status: 404 });
  }

  const res = new Response(remote.body, {
    status: 200,
    headers: {
      "Content-Type": remote.contentType,
      "Cache-Control": IMMUTABLE,
      "X-Content-Type-Options": "nosniff",
    },
  });
  if (cache) waitUntil(cache.put(cacheKey, res.clone()));
  return res;
};
