import type { Env } from "../_shared/types";
import { requireAuth } from "../_shared/auth";
import { listRecentArchiveCommits } from "../_shared/github";
import { handleApiError, json } from "../_shared/http";

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  try {
    await requireAuth(env, request);
    const commits = await listRecentArchiveCommits(env, 25);
    return json({ ok: true, commits });
  } catch (err) {
    return handleApiError(err);
  }
};
