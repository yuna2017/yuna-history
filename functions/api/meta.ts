import type { Env, MetaDocument } from "../_shared/types";
import { requireAdmin } from "../_shared/auth";
import { purgeTimelineCache } from "../_shared/cache";
import { META_REPO_PATH, mutateMainTimeline } from "../_shared/github";
import { errorJson, handleApiError, json, readJsonBody, verifySameOriginCsrf } from "../_shared/http";
import { normalizeMetaInput } from "../_shared/validate";

export const onRequestPut: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);

    const user = await requireAdmin(env, request);
    const body = await readJsonBody<Partial<MetaDocument>>(request);
    const doc = normalizeMetaInput(body);

    const { bundle, commit } = await mutateMainTimeline(env, {
      actorName: user.name,
      message: `chore(timeline): update meta and eras (by ${user.name})`,
      apply: async (current) => {
        // 文件与 bundle 写入同一份合并结果，避免 meta.json 只剩本次提交的字段
        const merged = { version: doc.version, meta: { ...current.meta, ...doc.meta }, eras: doc.eras };
        return {
          nextBundle: { ...current, ...merged },
          upserts: [
            {
              path: META_REPO_PATH,
              content: JSON.stringify(merged, null, 2) + "\n",
              encoding: "utf-8",
            },
          ],
        };
      },
    });

    await purgeTimelineCache(request.url);
    return json({ ok: true, commit, bundle });
  } catch (err) {
    return handleApiError(err);
  }
};
