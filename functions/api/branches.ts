import type { Env } from "../_shared/types";
import { requireAdmin } from "../_shared/auth";
import { purgeTimelineCache } from "../_shared/cache";
import { BRANCHES_REPO_PATH, mutateMainTimeline } from "../_shared/github";
import { errorJson, handleApiError, json, readJsonBody, verifySameOriginCsrf } from "../_shared/http";
import { normalizeBranchesInput } from "../_shared/validate";

export const onRequestPut: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const csrfErr = verifySameOriginCsrf(request);
    if (csrfErr) return errorJson(csrfErr, 403);

    const user = await requireAdmin(env, request);
    const body = await readJsonBody<{ branches?: unknown }>(request);
    const branches = normalizeBranchesInput(body.branches);

    const { bundle, commit } = await mutateMainTimeline(env, {
      actorName: user.name,
      message: `feat(timeline): update branches topology (${branches.length} tracks, by ${user.name})`,
      apply: async (current) => ({
        nextBundle: { ...current, branches },
        upserts: [
          {
            path: BRANCHES_REPO_PATH,
            content: JSON.stringify(branches, null, 2) + "\n",
            encoding: "utf-8",
          },
        ],
      }),
    });

    await purgeTimelineCache(request.url);
    return json({ ok: true, commit, bundle });
  } catch (err) {
    return handleApiError(err);
  }
};
