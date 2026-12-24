import type { Env, GalleryItem, PendingPhotoUpload } from "../../_shared/types";
import { requireAuth } from "../../_shared/auth";
import {
  galleryFileUpserts,
  mutateDraft,
  prepareGalleryItems,
  submitGalleryAsPullRequest,
} from "../../_shared/github";
import { errorJson, handleApiError, json, MAX_EVENT_BODY_BYTES, readJsonBody, verifySameOriginCsrf } from "../../_shared/http";

/**
 * 向照片墙上传照片：管理员写入草稿，投稿者生成 PR。
 * body: { date, branch?, eventId?, credit?, photos: [{ dataUrl, caption, credit? }] }
 */
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);
    const user = await requireAuth(env, request);
    const body = await readJsonBody<{
      date?: string;
      branch?: string;
      eventId?: string;
      credit?: string;
      photos?: Array<PendingPhotoUpload & { caption?: string; credit?: string }>;
    }>(request, MAX_EVENT_BODY_BYTES);

    const { items, photoUpserts } = await prepareGalleryItems({
      date: String(body.date || ""),
      branch: body.branch || undefined,
      eventId: body.eventId || undefined,
      credit: body.credit || user.name,
      photos: body.photos || [],
    });

    if (user.role === "admin") {
      const { bundle, commit } = await mutateDraft(env, {
        actorName: user.name,
        message: `feat(gallery): 照片墙新增 ${items.length} 张照片 (by ${user.name})`,
        apply: async (current) => ({
          nextBundle: { ...current, gallery: [...(current.gallery || []), ...items] },
          upserts: [...galleryFileUpserts(items), ...photoUpserts],
        }),
      });
      return json({ ok: true, mode: "draft", commit, bundle, items: items as GalleryItem[] }, { status: 201 });
    }

    const pr = await submitGalleryAsPullRequest(env, { actorName: user.name, items, photoUpserts });
    return json({ ok: true, mode: "pr", pr }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
};
