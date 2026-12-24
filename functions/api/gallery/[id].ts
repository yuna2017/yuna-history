import type { Env, GalleryItem } from "../../_shared/types";
import { requireAdmin } from "../../_shared/auth";
import { galleryFileUpserts, mutateDraft } from "../../_shared/github";
import { errorJson, handleApiError, HttpError, json, readJsonBody, verifySameOriginCsrf } from "../../_shared/http";
import { normalizeGalleryInput, sanitizeSlug } from "../../_shared/validate";

/** 管理员：修改照片墙照片的说明、时间、分支、关联节点（照片本身不可替换，换图请删除后重新上传） */
export const onRequestPut: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);
    const admin = await requireAdmin(env, request);
    const id = sanitizeSlug(String(params.id || ""), "照片 id");
    const body = await readJsonBody<{ item?: Partial<GalleryItem> }>(request, 16384);

    const { bundle, commit } = await mutateDraft(env, {
      actorName: admin.name,
      message: `fix(gallery): 修改照片 ${id} (by ${admin.name})`,
      apply: async (current) => {
        const existing = (current.gallery || []).find((g) => g.id === id);
        if (!existing) throw new HttpError(404, "未找到这张照片。");
        const next = normalizeGalleryInput({ ...existing, ...(body.item || {}) }, id, existing.src);
        return {
          nextBundle: { ...current, gallery: (current.gallery || []).map((g) => (g.id === id ? next : g)) },
          upserts: galleryFileUpserts([next]),
        };
      },
    });
    return json({ ok: true, mode: "draft", commit, bundle });
  } catch (err) {
    return handleApiError(err);
  }
};

/** 管理员：删除照片墙照片（照片文件在同一次提交里一并删除） */
export const onRequestDelete: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);
    const admin = await requireAdmin(env, request);
    const id = sanitizeSlug(String(params.id || ""), "照片 id");
    const { bundle, commit } = await mutateDraft(env, {
      actorName: admin.name,
      message: `chore(gallery): 删除照片 ${id} (by ${admin.name})`,
      apply: async (current) => {
        if (!(current.gallery || []).some((g) => g.id === id)) throw new HttpError(404, "未找到这张照片。");
        return {
          nextBundle: { ...current, gallery: (current.gallery || []).filter((g) => g.id !== id) },
          upserts: [],
          deletes: [`data/gallery/${id}.json`],
        };
      },
    });
    return json({ ok: true, mode: "draft", commit, bundle });
  } catch (err) {
    return handleApiError(err);
  }
};
