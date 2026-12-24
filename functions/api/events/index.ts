import type { Env, EventItem, PendingPhotoUpload } from "../../_shared/types";
import { requireAuth } from "../../_shared/auth";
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
import { normalizeEventInput } from "../../_shared/validate";

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);

    const user = await requireAuth(env, request);
    const body = await readJsonBody<{
      event?: Partial<EventItem>;
      pendingPhotos?: PendingPhotoUpload[];
    }>(request, MAX_EVENT_BODY_BYTES);

    const rawEvent = body.event || (body as unknown as Partial<EventItem>);
    const event = normalizeEventInput(rawEvent);

    if (user.role === "admin") {
      const { bundle, commit } = await mutateMainTimeline(env, {
        actorName: user.name,
        message: `feat(timeline): add ${event.date} ${event.title} (by ${user.name})`,
        apply: async (current) => {
          if (current.events.some((e) => e.id === event.id)) {
            throw new HttpError(409, `事件 id "${event.id}" 已存在，请更换 id 或编辑原节点。`);
          }
          const { event: withPhotos, photoUpserts } = await preparePhotoUpserts(
            event,
            body.pendingPhotos,
          );
          return {
            nextBundle: { ...current, events: [...current.events, withPhotos] },
            upserts: [
              {
                path: `data/events/${withPhotos.id}.json`,
                content: JSON.stringify(withPhotos, null, 2) + "\n",
                encoding: "utf-8",
              },
              ...photoUpserts,
            ],
          };
        },
      });

      await purgeTimelineCache(request.url);
      return json({ ok: true, mode: "commit", commit, bundle }, { status: 201 });
    }

    // contributor 角色：自动切分支并创建 GitHub PR 待审核
    const pr = await submitEventAsPullRequest(env, {
      actorName: user.name,
      action: "create",
      event,
      pendingPhotos: body.pendingPhotos,
    });
    return json({ ok: true, mode: "pr", pr }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
};
