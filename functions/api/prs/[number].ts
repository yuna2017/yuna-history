import type { Env } from "../../_shared/types";
import { requireAdmin } from "../../_shared/auth";
import { purgeTimelineCache } from "../../_shared/cache";
import { closeSubmissionPr, getSubmissionDetail, mergeSubmissionPr } from "../../_shared/github";
import {
  errorJson,
  handleApiError,
  json,
  readJsonBody,
  verifySameOriginCsrf,
} from "../../_shared/http";

/** 管理员：审核详情（投稿内容、主线现有版本、合并预检、预览用 bundle） */
export const onRequestGet: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    await requireAdmin(env, request);
    const prNumber = Number(params.number);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return errorJson("非法 PR 编号。", 400);
    }
    return json({ ok: true, submission: await getSubmissionDetail(env, prNumber) });
  } catch (err) {
    return handleApiError(err);
  }
};

export const onRequestPost: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);

    const admin = await requireAdmin(env, request);
    const prNumber = Number(params.number);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return errorJson("非法 PR 编号。", 400);
    }

    const body = await readJsonBody<{ action?: "merge" | "close"; reason?: string }>(request, 8192);
    if (body.action === "merge") {
      const { commit, bundle } = await mergeSubmissionPr(env, prNumber, admin.name);
      await purgeTimelineCache(request.url);
      return json({ ok: true, action: "merge", commit, bundle });
    }

    if (body.action === "close") {
      await closeSubmissionPr(env, prNumber, admin.name, body.reason);
      return json({ ok: true, action: "close" });
    }

    return errorJson("action 必须为 merge 或 close。", 400);
  } catch (err) {
    return handleApiError(err);
  }
};
