import type { Env } from "../../../../_shared/types";
import { requireAdmin } from "../../../../_shared/auth";
import { readSubmissionMedia } from "../../../../_shared/github";
import { handleApiError } from "../../../../_shared/http";

/** 管理员审核时预览投稿分支上的新照片（尚未进入主线，/api/media/ 读不到） */
export const onRequestGet: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    await requireAdmin(env, request);
    const prNumber = Number(params.number);
    const segs = Array.isArray(params.path) ? params.path : [String(params.path || "")];
    let rel: string;
    try {
      rel = segs.map((x) => decodeURIComponent(x)).join("/");
    } catch {
      return new Response("Not Found", { status: 404 });
    }
    if (!Number.isInteger(prNumber) || prNumber <= 0) return new Response("Not Found", { status: 404 });
    const media = await readSubmissionMedia(env, prNumber, rel);
    if (!media) return new Response("Not Found", { status: 404 });
    return new Response(media.body, {
      status: 200,
      headers: {
        "Content-Type": media.contentType,
        // 只给登录的管理员看，不进共享缓存
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
};
