import type { Env } from "../../_shared/types";
import { requireAdmin } from "../../_shared/auth";
import { revokeIssuedCode } from "../../_shared/access-codes";
import { errorJson, handleApiError, json, verifySameOriginCsrf } from "../../_shared/http";

/** 管理员：撤销投稿码，用它登录的会话随即失效 */
export const onRequestDelete: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);
    await requireAdmin(env, request);
    const ok = await revokeIssuedCode(env, String(params.id || ""));
    if (!ok) return errorJson("该投稿码不存在或已被撤销。", 404);
    return json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
};
