import type { Env, EventItem, PendingPhotoUpload } from "../../_shared/types";
import { requireAdmin, requireAuth } from "../../_shared/auth";
import { purgeTimelineCache } from "../../_shared/cache";
import {
  mutateMainTimeline,
  preparePhotoUpserts,
  submitEventAsPullRequest,
} from "../../_shared/github";
import {
  errorJson,
  handleApiError,
  HttpError,
  json,
  MAX_EVENT_BODY_BYTES,
  readJsonBody,
  verifySameOriginCsrf,
} from "../../_shared/http";
import { canonicalJson, normalizeEventInput, sanitizeSlug } from "../../_shared/validate";

export const onRequestPut: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);

    const user = await requireAuth(env, request);
    const id = sanitizeSlug(String(params.id || ""), "事件 id");
    const body = await readJsonBody<{
      event?: Partial<EventItem>;
      pendingPhotos?: PendingPhotoUpload[];
      /** 打开编辑器时看到的节点内容；与当前存档不一致说明期间有人改过 */
      baseEvent?: EventItem;
    }>(request, MAX_EVENT_BODY_BYTES);

    const rawEvent = body.event || (body as unknown as Partial<EventItem>);
    const event = normalizeEventInput(rawEvent, id);

    if (user.role === "admin") {
      const { bundle, commit } = await mutateMainTimeline(env, {
        actorName: user.name,
        message: `fix(timeline): update ${event.date} ${event.title} (by ${user.name})`,
        apply: async (current) => {
          const existing = current.events.find((e) => e.id === id);
          if (!existing) {
            throw new HttpError(404, `未找到事件节点 "${id}"。`);
          }
          if (body.baseEvent && canonicalJson(body.baseEvent) !== canonicalJson(existing)) {
            throw new HttpError(409, "这个节点在你编辑期间已被其他人修改。请复制好你的改动，刷新页面后重新编辑。", {
              code: "edit-conflict",
            });
          }
          const { event: withPhotos, photoUpserts } = await preparePhotoUpserts(
            event,
            body.pendingPhotos,
          );
          return {
            nextBundle: {
              ...current,
              events: current.events.map((e) => (e.id === id ? withPhotos : e)),
            },
            upserts: [
              {
                path: `data/events/${id}.json`,
                content: JSON.stringify(withPhotos, null, 2) + "\n",
                encoding: "utf-8",
              },
              ...photoUpserts,
            ],
          };
        },
      });

      await purgeTimelineCache(request.url);
      return json({ ok: true, mode: "commit", commit, bundle });
    }

    const pr = await submitEventAsPullRequest(env, {
      actorName: user.name,
      action: "update",
      event,
      pendingPhotos: body.pendingPhotos,
    });
    return json({ ok: true, mode: "pr", pr });
  } catch (err) {
    return handleApiError(err);
  }
};

export const onRequestDelete: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);

    const user = await requireAdmin(env, request);
    const id = sanitizeSlug(String(params.id || ""), "事件 id");

    const { bundle, commit } = await mutateMainTimeline(env, {
      actorName: user.name,
      message: `chore(timeline): remove event ${id} (by ${user.name})`,
      apply: async (current) => {
        const target = current.events.find((e) => e.id === id);
        if (!target) {
          throw new HttpError(404, `未找到事件节点 "${id}"。`);
        }
        return {
          nextBundle: {
            ...current,
            events: current.events.filter((e) => e.id !== id),
          },
          upserts: [],
          deletes: [`data/events/${id}.json`],
        };
      },
    });

    await purgeTimelineCache(request.url);
    return json({ ok: true, mode: "commit", commit, bundle });
  } catch (err) {
    return handleApiError(err);
  }
};
