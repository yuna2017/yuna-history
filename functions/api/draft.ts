import type { Env } from "../_shared/types";
import { requireAdmin } from "../_shared/auth";
import { purgeTimelineCache } from "../_shared/cache";
import { discardDraft, getDraftSummary, publishDraft, revertDraftChange } from "../_shared/draft";
import { loadDraftBundle } from "../_shared/github";
import { errorJson, handleApiError, json, readJsonBody, verifySameOriginCsrf } from "../_shared/http";

/** 管理员：草稿里待发布的改动 */
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  try {
    await requireAdmin(env, request);
    return json({ ok: true, ...(await getDraftSummary(env)) });
  } catch (err) {
    return handleApiError(err);
  }
};

/**
 * 管理员：
 *   { action: "publish", note? }  草稿全部改动合成一个提交发布到主线
 *   { action: "revert", key }     撤销草稿里的一项改动
 *   { action: "discard" }         放弃全部草稿
 */
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);
    const admin = await requireAdmin(env, request);
    const body = await readJsonBody<{ action?: string; key?: string; note?: string }>(request, 8192);

    if (body.action === "publish") {
      const result = await publishDraft(env, { actorName: admin.name, note: body.note });
      await purgeTimelineCache(request.url);
      return json({ ok: true, action: "publish", ...result });
    }
    if (body.action === "revert") {
      const key = String(body.key || "");
      if (!/^(event:|gallery:)[a-z0-9][a-z0-9_-]{1,63}$|^(branches|meta)$/.test(key)) {
        return errorJson("非法的改动标识。", 400);
      }
      const { bundle, commit } = await revertDraftChange(env, key, admin.name);
      return json({ ok: true, action: "revert", bundle, commit, ...(await getDraftSummary(env)) });
    }
    if (body.action === "discard") {
      await discardDraft(env);
      const { bundle } = await loadDraftBundle(env);
      return json({ ok: true, action: "discard", bundle, changes: [] });
    }
    return errorJson("action 必须为 publish、revert 或 discard。", 400);
  } catch (err) {
    return handleApiError(err);
  }
};
