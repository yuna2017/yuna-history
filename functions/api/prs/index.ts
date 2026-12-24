import type { Env } from "../../_shared/types";
import { requireAdmin } from "../../_shared/auth";
import { listOpenSubmissions } from "../../_shared/github";
import { handleApiError, json } from "../../_shared/http";

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  try {
    await requireAdmin(env, request);
    const prs = await listOpenSubmissions(env);
    return json({ ok: true, prs });
  } catch (err) {
    return handleApiError(err);
  }
};
