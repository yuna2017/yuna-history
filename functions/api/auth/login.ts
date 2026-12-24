import type { Env } from "../../_shared/types";
import {
  authenticateByCode,
  checkLoginRateLimit,
  clearLoginFailure,
  createSessionCookie,
  recordLoginFailure,
  toPublicUser,
} from "../../_shared/auth";
import { errorJson, handleApiError, json, readJsonBody, verifySameOriginCsrf } from "../../_shared/http";

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);

    await checkLoginRateLimit(env, request);

    const body = await readJsonBody<{ code?: string; displayName?: string }>(request, 8192);
    const code = String(body.code || "").trim();
    if (!code) {
      return errorJson("请输入安全码。", 400);
    }

    const user = await authenticateByCode(env, code, body.displayName);
    if (!user) {
      await recordLoginFailure(env, request);
      return errorJson("安全码不正确，请检查后重试。", 401);
    }

    await clearLoginFailure(env, request);
    const cookie = await createSessionCookie(env, request, user);

    return json(
      { ok: true, user: toPublicUser(user) },
      {
        status: 200,
        headers: {
          "Set-Cookie": cookie,
        },
      },
    );
  } catch (err) {
    return handleApiError(err);
  }
};
