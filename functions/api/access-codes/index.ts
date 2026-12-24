import type { Env } from "../../_shared/types";
import { requireAdmin } from "../../_shared/auth";
import { issueCode, listIssuedCodes } from "../../_shared/access-codes";
import { errorJson, handleApiError, json, readJsonBody, verifySameOriginCsrf } from "../../_shared/http";

const EXPIRY_CHOICES = new Set([7, 30, 90, 180, 365]);

/** 管理员：列出有效的投稿码（不含明文） */
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  try {
    await requireAdmin(env, request);
    return json({ ok: true, codes: await listIssuedCodes(env) });
  } catch (err) {
    return handleApiError(err);
  }
};

/** 管理员：签发投稿码。明文只在这次响应里返回一次 */
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);
    const admin = await requireAdmin(env, request);

    const body = await readJsonBody<{
      label?: string;
      name?: string;
      allowCustomName?: boolean;
      expiresInDays?: number | null;
    }>(request, 8192);

    const label = String(body.label || "").trim().slice(0, 40);
    if (!label) return errorJson("请填写用途备注，方便日后识别和撤销。", 400);
    const name = String(body.name || "").trim().slice(0, 32) || "协会成员";
    const days = body.expiresInDays == null ? null : Number(body.expiresInDays);
    if (days !== null && !EXPIRY_CHOICES.has(days)) {
      return errorJson("有效期只能选择 7 / 30 / 90 / 180 / 365 天或长期有效。", 400);
    }

    const { code, record } = await issueCode(env, {
      label,
      name,
      allowCustomName: body.allowCustomName !== false,
      expiresInDays: days,
      createdBy: admin.name,
    });
    return json({ ok: true, code, record }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
};
